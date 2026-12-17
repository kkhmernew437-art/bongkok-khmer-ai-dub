
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import ffmpeg from 'fluent-ffmpeg';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'node-edge-tts';
import { nanoid } from 'nanoid';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const app = express();
const PORT = Number(process.env.PORT || 10000);
const DATA = path.resolve(
  process.env.DATA_DIR || path.join(os.tmpdir(), 'bongkok-khmer-dub')
);

const UP = path.join(DATA, 'uploads');
const OUT = path.join(DATA, 'outputs');
const WORK = path.join(DATA, 'work');

for (const dir of [DATA, UP, OUT, WORK]) {
  fs.mkdirSync(dir, { recursive: true });
}

const MAX_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 3 * 1024 ** 3);
const CHUNK_SECONDS = Math.max(
  60,
  Math.min(300, Number(process.env.AUDIO_CHUNK_SECONDS || 180))
);

const jobs = new Map();
const queue = [];
let busy = false;

app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN
    ? process.env.ALLOWED_ORIGIN.split(',').map(x => x.trim())
    : true
}));
app.use(express.json({ limit: '1mb' }));

const upload = multer({
  dest: UP,
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const valid =
      /^video\//.test(file.mimetype) ||
      /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file.originalname || '');

    cb(valid ? null : new Error('សូមជ្រើសរើសវីដេអូ'), valid);
  }
});

function getKeys() {
  return (
    process.env.GEMINI_API_KEYS ||
    process.env.GEMINI_API_KEY ||
    ''
  ).split(/[,\n;]+/).map(x => x.trim()).filter(Boolean);
}

function updateJob(id, patch) {
  const job = jobs.get(id);
  if (!job) return;

  Object.assign(job, patch, {
    updatedAt: new Date().toISOString()
  });

  const { videoPath, outputPath, srtPath, ...safe } = job;
  fs.writeFileSync(
    path.join(DATA, `${id}.json`),
    JSON.stringify(safe, null, 2)
  );
}

function probe(file) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

function extractAudio(video, dir) {
  return new Promise((resolve, reject) => {
    ffmpeg(video)
      .noVideo()
      .audioCodec('libmp3lame')
      .audioBitrate('64k')
      .outputOptions([
        '-f', 'segment',
        '-segment_time', String(CHUNK_SECONDS),
        '-reset_timestamps', '1'
      ])
      .output(path.join(dir, 'audio-%04d.mp3'))
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}

function toSrtTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, '0');
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const z = String(ms % 1000).padStart(3, '0');

  return `${h}:${m}:${s},${z}`;
}

async function translateChunk(file, language, offset) {
  const apiKeys = getKeys();

  if (!apiKeys.length) {
    throw new Error('សូមដាក់ GEMINI_API_KEYS នៅ Render Environment');
  }

  const audio = fs.readFileSync(file).toString('base64');
  let lastError;

  for (const key of apiKeys) {
    try {
      const ai = new GoogleGenerativeAI(key);

      const model = ai.getGenerativeModel({
        model: process.env.GEMINI_MODEL || 'gemini-2.5-flash'
      });

      const result = await model.generateContent([
        {
          inlineData: {
            mimeType: 'audio/mpeg',
            data: audio
          }
        },
        `Listen to the audio and translate spoken dialogue into natural Khmer.
Return ONLY JSON array:
[{"start":0,"end":3,"text":"Khmer dialogue","gender":"female"}]
Timestamps are seconds relative to the audio chunk.
Gender must be male or female based on audible voice.
Do not invent dialogue.
Source language: ${language || 'auto-detect'}.`
      ]);

      const raw = result.response.text()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const rows = JSON.parse(raw);

      if (!Array.isArray(rows)) {
        throw new Error('Gemini JSON មិនត្រឹមត្រូវ');
      }

      return rows.map(row => ({
        start: Math.max(0, Number(row.start) + offset),
        end: Math.max(0, Number(row.end) + offset),
        text: String(row.text || '').trim(),
        gender: row.gender === 'female' ? 'female' : 'male'
      })).filter(row =>
        row.text &&
        Number.isFinite(row.start) &&
        Number.isFinite(row.end) &&
        row.end > row.start
      );

    } catch (err) {
      lastError = err;

      if (!/429|quota|rate.?limit|403|API_KEY_INVALID|resource.?exhausted/i.test(
        String(err.message)
      )) {
        throw err;
      }
    }
  }

  throw new Error(
    `Gemini API បរាជ័យ៖ ${lastError?.message || 'Unknown error'}`
  );
}

async function createKhmerVoice(text, gender, output) {
  const tts = new MsEdgeTTS();

  const voice = gender === 'female'
    ? 'km-KH-SreymomNeural'
    : 'km-KH-PisethNeural';

  await tts.setMetadata(
    voice,
    OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
  );

  await tts.toFile(output, text);
}

function renderDub(video, segments, dir, output) {
  return new Promise(async (resolve, reject) => {
    try {
      const voices = [];

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const voice = path.join(dir, `voice-${i}.mp3`);

        await createKhmerVoice(
          segment.text,
          segment.gender,
          voice
        );

        voices.push({
          file: voice,
          start: segment.start
        });
      }

      if (!voices.length) {
        throw new Error('មិនមានសំឡេងខ្មែរសម្រាប់បង្កើតទេ');
      }

      const command = ffmpeg(video);
      const filters = [];

      voices.forEach((voice, i) => {
        command.input(voice.file);

        const delay = Math.max(0, Math.round(voice.start * 1000));

        filters.push(
          `[${i + 1}:a]adelay=${delay}|${delay},volume=1.5[v${i}]`
        );
      });

      const labels = voices.map((_, i) => `[v${i}]`).join('');

      filters.push(
        `${labels}amix=inputs=${voices.length}:duration=longest:normalize=0[voices]`
      );

      filters.push(
        '[0:a][voices]amix=inputs=2:duration=first:weights=0.18 1:normalize=0[aout]'
      );

      command
        .complexFilter(filters)
        .outputOptions([
          '-map 0:v:0',
          '-map [aout]',
          '-c:v libx264',
          '-preset veryfast',
          '-crf 23',
          '-c:a aac',
          '-b:a 192k',
          '-movflags +faststart'
        ])
        .output(output)
        .on('end', resolve)
        .on('error', reject)
        .run();

    } catch (err) {
      reject(err);
    }
  });
}

function burnSubtitles(video, srt, output) {
  const safe = srt
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");

  return new Promise((resolve, reject) => {
    ffmpeg(video)
      .videoFilters(
        `subtitles='${safe}':force_style='FontName=Noto Sans Khmer,FontSize=22,Outline=2,Shadow=1,Alignment=2,MarginV=70'`
      )
      .videoCodec('libx264')
      .audioCodec('copy')
      .outputOptions([
        '-preset veryfast',
        '-crf 23',
        '-movflags +faststart'
      ])
      .output(output)
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}

async function processJob(id) {
  const job = jobs.get(id);
  const dir = path.join(WORK, id);

  fs.mkdirSync(dir, { recursive: true });

  try {
    updateJob(id, {
      status: 'processing',
      progress: 2,
      stage: 'កំពុងពិនិត្យវីដេអូ'
    });

    const metadata = await probe(job.videoPath);
    const duration = Number(metadata.format.duration || 0);

    if (!duration) {
      throw new Error('មិនអាចអានប្រវែងវីដេអូបានទេ');
    }

    updateJob(id, {
      durationSeconds: duration,
      progress: 5,
      stage: 'កំពុងបំបែកសំឡេង'
    });

    await extractAudio(job.videoPath, dir);

    const chunks = fs.readdirSync(dir)
      .filter(x => /^audio-\d+\.mp3$/.test(x))
      .sort();

    if (!chunks.length) {
      throw new Error('មិនអាចដកសំឡេងចេញពីវីដេអូបានទេ');
    }

    const subtitles = [];

    for (let i = 0; i < chunks.length; i++) {
      updateJob(id, {
        progress: 5 + Math.round(i / chunks.length * 45),
        stage: `បកប្រែសំឡេង ${i + 1}/${chunks.length}`
      });

      const rows = await translateChunk(
        path.join(dir, chunks[i]),
        job.sourceLanguage,
        i * CHUNK_SECONDS
      );

      subtitles.push(...rows);
    }

    subtitles.sort((a, b) => a.start - b.start);

    if (!subtitles.length) {
      throw new Error('មិនរកឃើញសំឡេងនិយាយទេ');
    }

    const srtContent = subtitles.map((row, i) =>
      `${i + 1}\n${toSrtTime(row.start)} --> ${toSrtTime(row.end)}\n${row.text}`
    ).join('\n\n') + '\n';

    const srtPath = path.join(OUT, `${id}.srt`);
    fs.writeFileSync(srtPath, srtContent, 'utf8');

    updateJob(id, {
      progress: 55,
      subtitleCount: subtitles.length,
      stage: 'កំពុងបង្កើតសំឡេងខ្មែរ'
    });

    const dubbedPath = path.join(dir, 'dubbed.mp4');
    await renderDub(job.videoPath, subtitles, dir, dubbedPath);

    updateJob(id, {
      progress: 85,
      stage: 'កំពុងដាក់អក្សរខ្មែរ'
    });

    const outputPath = path.join(OUT, `${id}.mp4`);

    await burnSubtitles(dubbedPath, srtPath, outputPath);

    updateJob(id, {
      status: 'completed',
      progress: 100,
      stage: 'រួចរាល់',
      srtPath,
      outputPath,
      completedAt: new Date().toISOString(),
      message: 'MP4 និងសំឡេងខ្មែររួចរាល់'
    });

  } catch (err) {
    console.error(`Job ${id}:`, err);

    updateJob(id, {
      status: 'error',
      stage: 'មានបញ្ហា',
      error: err.message || 'Server error'
    });
  }
}

function pumpQueue() {
  if (busy || !queue.length) return;

  busy = true;
  const id = queue.shift();

  processJob(id).finally(() => {
    busy = false;
    pumpQueue();
  });
}

app.get('/', (_req, res) => {
  res.type('text').send('BongKok Khmer AI Dub Pro v3.0 is running');
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'BongKok Khmer AI Dub Pro',
    version: '3.0.0',
    geminiConfigured: getKeys().length > 0,
    geminiKeyCount: getKeys().length,
    khmerMaleVoice: 'km-KH-PisethNeural',
    khmerFemaleVoice: 'km-KH-SreymomNeural',
    maxUploadBytes: MAX_BYTES,
    chunkSeconds: CHUNK_SECONDS
  });
});

app.post('/api/jobs', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន'
    });
  }

  const id = nanoid(14);
  const ext = path.extname(req.file.originalname || '') || '.mp4';
  const videoPath = path.join(UP, `${id}${ext}`);

  fs.renameSync(req.file.path, videoPath);

  const job = {
    id,
    status: 'queued',
    progress: 0,
    stage: 'បានទទួលវីដេអូ',
    originalName: req.file.originalname,
    sizeBytes: req.file.size,
    sourceLanguage: String(req.body.sourceLanguage || 'auto'),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    videoPath
  };

  jobs.set(id, job);
  queue.push(id);
  pumpQueue();

  res.status(202).json({
    jobId: id,
    status: 'queued',
    message: 'បានទទួលវីដេអូហើយ'
  });
});

app.get('/api/jobs', (_req, res) => {
  const list = [...jobs.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 100)
    .map(job => {
      const { videoPath, outputPath, srtPath, ...safe } = job;

      return {
        ...safe,
        hasDownload: Boolean(outputPath && fs.existsSync(outputPath)),
        hasSubtitles: Boolean(srtPath && fs.existsSync(srtPath))
      };
    });

  res.json({ jobs: list });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ' });
  }

  const { videoPath, outputPath, srtPath, ...safe } = job;

  res.json({
    ...safe,
    hasDownload: Boolean(outputPath && fs.existsSync(outputPath)),
    hasSubtitles: Boolean(srtPath && fs.existsSync(srtPath))
  });
});

app.get('/api/jobs/:id/subtitles', (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job?.srtPath || !fs.existsSync(job.srtPath)) {
    return res.status(404).json({ error: 'មិនទាន់មាន SRT ទេ' });
  }

  res.type('text/plain; charset=utf-8')
    .send(fs.readFileSync(job.srtPath, 'utf8'));
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job?.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: 'វីដេអូមិនទាន់រួចរាល់ទេ' });
  }

  res.download(job.outputPath, 'BongKok-Khmer-Dub.mp4');
});

app.use((err, _req, res, _next) => {
  console.error(err);

  const message = err instanceof multer.MulterError &&
    err.code === 'LIMIT_FILE_SIZE'
    ? 'វីដេអូធំពេក'
    : err.message || 'Server error';

  res.status(400).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`BongKok Khmer AI Dub Pro v3.0 running on ${PORT}`);
});
                         
