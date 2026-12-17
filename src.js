import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import ffmpeg from 'fluent-ffmpeg';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { nanoid } from 'nanoid';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const app = express();
const PORT = Number(process.env.PORT || 10000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(os.tmpdir(), 'bongkok-khmer-dub'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUT_DIR = path.join(DATA_DIR, 'outputs');
const JOB_DIR = path.join(DATA_DIR, 'jobs');
for (const dir of [DATA_DIR, UPLOAD_DIR, OUTPUT_DIR, JOB_DIR]) fs.mkdirSync(dir, { recursive: true });

const MAX_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 3 * 1024 * 1024 * 1024);
const CHUNK_SECONDS = Math.max(60, Math.min(600, Number(process.env.AUDIO_CHUNK_SECONDS || 180)));
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 1));
const jobs = new Map();
const queue = [];
let activeJobs = 0;

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map(x => x.trim()) : true }));
app.use(express.json({ limit: '1mb' }));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /^video\/|application\/octet-stream$/.test(file.mimetype) ||
      /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file.originalname || '');
    cb(ok ? null : new Error('សូមជ្រើសរើសឯកសារវីដេអូ MP4, MOV, MKV ឬ WEBM'), ok);
  }
});

function safeJob(job) {
  const { videoPath, outputPath, srtPath, workDir, ...rest } = job;
  return {
    ...rest,
    hasSubtitles: Boolean(srtPath && fs.existsSync(srtPath)),
    hasDownload: Boolean(outputPath && fs.existsSync(outputPath))
  };
}
function saveJob(job) {
  fs.writeFileSync(path.join(JOB_DIR, `${job.id}.json`), JSON.stringify(job, null, 2));
}
function patchJob(id, patch) {
  const old = jobs.get(id);
  if (!old) return;
  const next = { ...old, ...patch, updatedAt: new Date().toISOString() };
  jobs.set(id, next);
  saveJob(next);
}
function loadJobs() {
  for (const name of fs.readdirSync(JOB_DIR).filter(x => x.endsWith('.json'))) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(JOB_DIR, name), 'utf8'));
      if (['queued', 'processing'].includes(job.status)) {
        job.status = 'interrupted';
        job.stage = 'Server បាន Restart; សូមបញ្ជូនវីដេអូម្តងទៀត';
        job.error = 'Processing cannot resume automatically after a server restart.';
        saveJob(job);
      }
      jobs.set(job.id, job);
    } catch (err) {
      console.error('Cannot load job metadata:', name, err.message);
    }
  }
}
loadJobs();

function getApiKeys() {
  const raw = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
  return raw.split(/[,\n;]+/).map(x => x.trim()).filter(Boolean);
}
function isRetryableKeyError(err) {
  return /429|quota|rate.?limit|403|API_KEY_INVALID|invalid api key|resource.?exhausted/i.test(String(err?.message || err));
}
function secondsToSrt(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, '0');
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const z = String(ms % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${z}`;
}
function ffprobe(file) {
  return new Promise((resolve, reject) => ffmpeg.ffprobe(file, (err, data) => err ? reject(err) : resolve(data)));
}
function extractChunks(videoPath, workDir) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .noVideo()
      .audioCodec('libmp3lame')
      .audioBitrate('64k')
      .outputOptions([
        '-f', 'segment',
        '-segment_time', String(CHUNK_SECONDS),
        '-reset_timestamps', '1'
      ])
      .output(path.join(workDir, 'audio-%04d.mp3'))
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}
function burnSubtitles(videoPath, srtPath, outputPath) {
  const escaped = srtPath
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .videoFilters(`subtitles='${escaped}':force_style='FontName=Noto Sans Khmer,FontSize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=70'`)
      .videoCodec('libx264')
      .audioCodec('copy')
      .outputOptions(['-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart'])
      .output(outputPath)
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}
async function translateChunk(audioPath, language, offsetSeconds) {
  const apiKeys = getApiKeys();
  if (!apiKeys.length) throw new Error('សូមកំណត់ GEMINI_API_KEYS នៅក្នុង Render Environment ជាមុនសិន');
  const audioBase64 = fs.readFileSync(audioPath).toString('base64');
  const prompt = [
    'Listen to the audio carefully.',
    'Transcribe all audible dialogue and translate it naturally into Khmer.',
    'Return ONLY a valid JSON array. No markdown fences and no explanation.',
    'Each item must be {"start": number, "end": number, "text": "Khmer subtitle"}.',
    'Timestamps must be seconds relative to the beginning of this audio chunk.',
    'Do not invent speech. Keep subtitles concise and preserve dialogue order.',
    `Source language: ${language || 'auto-detect'}.`
  ].join(' ');

  let lastError;
  for (const key of apiKeys) {
    try {
      const genAI = new GoogleGenerativeAI(key);
      const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' });
      const result = await model.generateContent([
        { inlineData: { mimeType: 'audio/mpeg', data: audioBase64 } },
        prompt
      ]);
      const raw = result.response.text().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('Gemini មិនបានផ្ញើ JSON subtitles ត្រឹមត្រូវទេ');
      return parsed.map(row => ({
        start: Math.max(0, Number(row.start) + offsetSeconds),
        end: Math.max(0, Number(row.end) + offsetSeconds),
        text: String(row.text || '').replace(/\s+/g, ' ').trim()
      })).filter(row => row.text && Number.isFinite(row.start) && Number.isFinite(row.end) && row.end > row.start);
    } catch (err) {
      lastError = err;
      if (!isRetryableKeyError(err)) throw err;
    }
  }
  throw new Error(`Gemini API Keys ទាំងអស់បានបរាជ័យ ឬអស់កូតា៖ ${lastError?.message || 'unknown error'}`);
}
async function processJob(id) {
  const job = jobs.get(id);
  const workDir = path.join(DATA_DIR, 'work', id);
  fs.mkdirSync(workDir, { recursive: true });
  patchJob(id, { status: 'processing', progress: 2, stage: 'កំពុងពិនិត្យវីដេអូ', startedAt: new Date().toISOString() });

  const metadata = await ffprobe(job.videoPath);
  const duration = Number(metadata.format?.duration || 0);
  if (!duration) throw new Error('មិនអាចអានប្រវែងវីដេអូបានទេ');
  patchJob(id, { durationSeconds: duration, progress: 5, stage: 'កំពុងបំបែកសំឡេងជាផ្នែកៗ' });

  await extractChunks(job.videoPath, workDir);
  const chunks = fs.readdirSync(workDir).filter(x => /^audio-\d+\.mp3$/.test(x)).sort();
  if (!chunks.length) throw new Error('មិនអាចដកសំឡេងពីវីដេអូបានទេ');

  const subtitles = [];
  for (let i = 0; i < chunks.length; i++) {
    patchJob(id, {
      progress: 8 + Math.round((i / chunks.length) * 67),
      stage: `កំពុងស្តាប់ និងបកប្រែសំឡេង ${i + 1}/${chunks.length}`
    });
    const rows = await translateChunk(path.join(workDir, chunks[i]), job.sourceLanguage, i * CHUNK_SECONDS);
    subtitles.push(...rows);
  }
  subtitles.sort((a, b) => a.start - b.start);
  const srtContent = subtitles.map((row, i) =>
    `${i + 1}\n${secondsToSrt(row.start)} --> ${secondsToSrt(row.end)}\n${row.text}`
  ).join('\n\n') + '\n';

  const srtPath = path.join(OUTPUT_DIR, `${id}.srt`);
  const outputPath = path.join(OUTPUT_DIR, `${id}.mp4`);
  fs.writeFileSync(srtPath, srtContent, 'utf8');
  patchJob(id, { srtPath, subtitleCount: subtitles.length, progress: 78, stage: 'កំពុងដាក់អក្សរខ្មែរលើវីដេអូ' });

  await burnSubtitles(job.videoPath, srtPath, outputPath);
  patchJob(id, {
    status: 'completed',
    progress: 100,
    stage: 'រួចរាល់',
    outputPath,
    completedAt: new Date().toISOString(),
    message: 'វីដេអូ MP4 និងឯកសារ SRT រួចរាល់'
  });
}
function pumpQueue() {
  while (activeJobs < MAX_CONCURRENT && queue.length) {
    const id = queue.shift();
    activeJobs++;
    processJob(id)
      .catch(err => {
        console.error(`Job ${id} failed:`, err);
        patchJob(id, { status: 'error', stage: 'មានបញ្ហា', error: err.message || 'Unknown processing error' });
      })
      .finally(() => {
        activeJobs--;
        pumpQueue();
      });
  }
}

app.get('/', (_req, res) => res.type('text').send('BongKok Khmer AI Dub Server is running.'));
app.get('/api/health', (_req, res) => res.json({
  ok: true,
  service: 'BongKok Khmer AI Dub Server',
  version: '2.0.0',
  ffmpeg: true,
  geminiConfigured: getApiKeys().length > 0,
  geminiKeyCount: getApiKeys().length,
  maxUploadBytes: MAX_BYTES,
  chunkSeconds: CHUNK_SECONDS,
  maxConcurrentJobs: MAX_CONCURRENT,
  time: new Date().toISOString()
}));

app.post('/api/jobs', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន' });
  const id = nanoid(14);
  const ext = path.extname(req.file.originalname || '').toLowerCase().slice(0, 8) || '.mp4';
  const videoPath = path.join(UPLOAD_DIR, `${id}${ext}`);
  fs.renameSync(req.file.path, videoPath);
  const job = {
    id,
    status: 'queued',
    progress: 0,
    stage: 'បានទទួលវីដេអូ',
    originalName: req.file.originalname,
    sizeBytes: req.file.size,
    sourceLanguage: String(req.body.sourceLanguage || 'auto').slice(0, 40),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    videoPath
  };
  jobs.set(id, job);
  saveJob(job);
  queue.push(id);
  pumpQueue();
  res.status(202).json({ jobId: id, status: 'queued', message: 'បានទទួលវីដេអូហើយ' });
});

app.get('/api/jobs', (_req, res) => {
  const items = [...jobs.values()]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 100)
    .map(safeJob);
  res.json({ jobs: items });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ' });
  res.json(safeJob(job));
});
app.get('/api/jobs/:id/subtitles', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job?.srtPath || !fs.existsSync(job.srtPath)) return res.status(404).json({ error: 'មិនទាន់មាន SRT ទេ' });
  res.type('text/plain; charset=utf-8').send(fs.readFileSync(job.srtPath, 'utf8'));
});
app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job?.outputPath || !fs.existsSync(job.outputPath)) return res.status(404).json({ error: 'វីដេអូមិនទាន់រួចរាល់ទេ' });
  res.download(job.outputPath, 'BongKok-Khmer-Translated.mp4');
});

app.use((err, _req, res, _next) => {
  console.error(err);
  const message = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
    ? 'វីដេអូធំពេក៖ លើសកំណត់ upload របស់ Server'
    : (err.message || 'Server error');
  res.status(400).json({ error: message });
});

app.listen(PORT, () => console.log(`BongKok Khmer AI Dub Server v2 listening on ${PORT}`));
