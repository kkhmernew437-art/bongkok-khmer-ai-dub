import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import ffmpegPath from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { nanoid } from 'nanoid';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

ffmpeg.setFfmpegPath(ffmpegPath);
const app = express();
const PORT = Number(process.env.PORT || 10000);
const ROOT = process.env.DATA_DIR || path.join(os.tmpdir(), 'bongkok-khmer-dub');
const UPLOADS = path.join(ROOT, 'uploads');
const OUTPUTS = path.join(ROOT, 'outputs');
for (const dir of [ROOT, UPLOADS, OUTPUTS]) fs.mkdirSync(dir, { recursive: true });
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN?.split(',') || true }));
app.use(express.json({ limit: '2mb' }));
app.use('/outputs', express.static(OUTPUTS));

const jobs = new Map();
const MAX_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 3 * 1024 * 1024 * 1024);
const upload = multer({ dest: UPLOADS, limits: { fileSize: MAX_BYTES, files: 1 } });

function update(id, patch) {
  const old = jobs.get(id);
  if (old) jobs.set(id, { ...old, ...patch, updatedAt: new Date().toISOString() });
}
function runFfmpeg(input, args) {
  return new Promise((resolve, reject) => {
    const proc = (awaitlessFfmpeg(input));
    proc.outputOptions(args).output(path.join(os.tmpdir(), `probe-${nanoid()}.null`)).on('end', resolve).on('error', reject).run();
  });
}
function awaitlessFfmpeg(input) { return ffmpeg(input); }
function probe(file) {
  return new Promise((resolve, reject) => ffmpeg.ffprobe(file, (err, data) => err ? reject(err) : resolve(data)));
}

app.get('/api/health', (_req, res) => res.json({
  ok: true, service: 'BongKok Khmer AI Dub Server', version: '1.0.0',
  ffmpeg: Boolean(ffmpegPath), geminiConfigured: Boolean((process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').trim()),
  maxUploadBytes: MAX_BYTES, time: new Date().toISOString()
}));

app.post('/api/jobs', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន' });
  const id = nanoid(14);
  const ext = path.extname(req.file.originalname || '').slice(0, 10) || '.mp4';
  const videoPath = path.join(UPLOADS, `${id}${ext}`);
  fs.renameSync(req.file.path, videoPath);
  const job = {
    id, status: 'queued', progress: 0, stage: 'ទទួលបានវីដេអូ',
    originalName: req.file.originalname, size: req.file.size,
    sourceLanguage: req.body.sourceLanguage || 'auto', voice: req.body.voice || 'female',
    videoPath, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  jobs.set(id, job);
  processVideoJob(id).catch(err => update(id, { status: 'error', stage: 'មានបញ្ហា', error: err.message }));
  res.status(202).json({ jobId: id, status: 'queued', message: 'បានទទួលវីដេអូហើយ' });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ' });
  const { videoPath, ...safe } = job;
  res.json(safe);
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

function secondsToSrt(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, '0');
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const z = String(ms % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${z}`;
}
function keys() {
  const raw = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
  return raw.split(/[\n,;]+/).map(x => x.trim()).filter(Boolean);
}
async function translateAudioChunk(audioPath, language, offset) {
  const apiKeys = keys();
  if (!apiKeys.length) throw new Error('សូមកំណត់ GEMINI_API_KEYS នៅក្នុង Server Environment');
  const audio = fs.readFileSync(audioPath).toString('base64');
  const prompt = `Listen to this audio. Transcribe the speech and translate it naturally into Khmer. Return ONLY JSON array of objects: [{"start": number, "end": number, "text": "Khmer translation"}]. Times are seconds relative to this audio chunk. Source language: ${language}. Keep each subtitle concise and preserve speaker turns where possible.`;
  let lastError;
  for (const key of apiKeys) {
    try {
      const genAI = new GoogleGenerativeAI(key);
      const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' });
      const result = await model.generateContent([
        { inlineData: { mimeType: 'audio/mpeg', data: audio } }, prompt
      ]);
      const text = result.response.text().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('Gemini returned invalid subtitle JSON');
      return parsed.map(x => ({ start: Number(x.start) + offset, end: Number(x.end) + offset, text: String(x.text || '').trim() })).filter(x => x.text && x.end > x.start);
    } catch (e) {
      lastError = e;
      const msg = String(e.message || e);
      if (!/429|quota|rate.?limit|403|API_KEY_INVALID/i.test(msg)) throw e;
    }
  }
  throw new Error(`Gemini API keys ទាំងអស់មិនអាចប្រើបាន៖ ${lastError?.message || 'quota/error'}`);
}

async function processVideoJob(id) {
  const job = jobs.get(id);
  update(id, { status: 'processing', progress: 3, stage: 'កំពុងពិនិត្យវីដេអូ' });
  const meta = await probe(job.videoPath);
  const duration = Number(meta.format.duration || 0);
  if (!duration) throw new Error('មិនអាចអានប្រវែងវីដេអូបានទេ');
  update(id, { duration, progress: 8, stage: 'កំពុងបំបែកសំឡេងជាផ្នែកៗ' });
  const work = path.join(ROOT, id);
  fs.mkdirSync(work, { recursive: true });
  const audioPattern = path.join(work, 'audio-%03d.mp3');
  await new Promise((resolve, reject) => ffmpeg(job.videoPath)
    .noVideo().audioCodec('libmp3lame').audioBitrate('64k')
    .outputOptions(['-f', 'segment', '-segment_time', String(Number(process.env.AUDIO_CHUNK_SECONDS || 300)), '-reset_timestamps', '1'])
    .output(audioPattern).on('end', resolve).on('error', reject).run());
  const chunks = fs.readdirSync(work).filter(x => /^audio-\d+\.mp3$/.test(x)).sort();
  const subtitles = [];
  const chunkSeconds = Number(process.env.AUDIO_CHUNK_SECONDS || 300);
  for (let i = 0; i < chunks.length; i++) {
    update(id, { progress: 10 + Math.round((i / Math.max(1, chunks.length)) * 65), stage: `បកប្រែសំឡេងផ្នែក ${i + 1}/${chunks.length}` });
    const rows = await translateAudioChunk(path.join(work, chunks[i]), job.sourceLanguage, i * chunkSeconds);
    subtitles.push(...rows);
  }
  subtitles.sort((a, b) => a.start - b.start);
  const srt = subtitles.map((x, i) => `${i + 1}\n${secondsToSrt(x.start)} --> ${secondsToSrt(x.end)}\n${x.text}`).join('\n\n');
  const srtPath = path.join(OUTPUTS, `${id}.srt`);
  fs.writeFileSync(srtPath, srt, 'utf8');
  update(id, { progress: 82, stage: 'កំពុងបង្កើត MP4 ជាមួយអក្សរខ្មែរ', srtPath });
  const outputPath = path.join(OUTPUTS, `${id}.mp4`);
  const escaped = srtPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
  await new Promise((resolve, reject) => ffmpeg(job.videoPath)
    .videoFilters(`subtitles='${escaped}':force_style='FontName=Noto Sans Khmer,FontSize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=70'`)
    .videoCodec('libx264').audioCodec('copy').outputOptions(['-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart'])
    .output(outputPath).on('end', resolve).on('error', reject).run());
  update(id, { status: 'completed', progress: 100, stage: 'រួចរាល់', srtPath, outputPath, downloadPath: `/api/jobs/${id}/download`, subtitleCount: subtitles.length });
}

app.use((err, _req, res, _next) => {
  console.error(err);
  const message = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? 'វីដេអូធំពេកសម្រាប់កំណត់ Server' : (err.message || 'Server error');
  res.status(400).json({ error: message });
});
app.listen(PORT, () => console.log(`BongKok Khmer AI Dub Server listening on ${PORT}`));
