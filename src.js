import 'dotenv/config';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';
import ffmpeg from 'fluent-ffmpeg';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { EdgeTTS } from 'node-edge-tts';
import { nanoid } from 'nanoid';

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const app = express();

const PORT = process.env.PORT || 10000;

const DATA_DIR = path.join(os.tmpdir(), 'bongkok-khmer-ai-dub');
const JOB_DIR = path.join(DATA_DIR, 'jobs');

fs.mkdirSync(JOB_DIR, { recursive: true });

app.use(helmet({
  crossOriginResourcePolicy: false
}));

app.use(cors());

app.use(express.json({
  limit: '20mb'
}));

app.use(express.urlencoded({
  extended: true,
  limit: '20mb'
}));

const execFileAsync = promisify(execFile);

const upload = multer({
  dest: path.join(DATA_DIR, 'uploads'),
  limits: {
    fileSize: 1024 * 1024 * 1024
  }
});

fs.mkdirSync(path.join(DATA_DIR, 'uploads'), {
  recursive: true
});

const jobs = new Map();

function getApiKeys() {
  const keys = [];

  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS
        .split(',')
        .map(key => key.trim())
        .filter(Boolean)
    );
  }

  if (process.env.GEMINI_API_KEY) {
    keys.push(process.env.GEMINI_API_KEY.trim());
  }

  return [...new Set(keys)];
}

function getGeminiModel() {
  const keys = getApiKeys();

  if (!keys.length) {
    throw new Error('មិនទាន់ដាក់ Gemini API Key ក្នុង Render Environment ទេ');
  }

  const key = keys[Math.floor(Math.random() * keys.length)];

  const genAI = new GoogleGenerativeAI(key);

  return genAI.getGenerativeModel({
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash'
  });
}

function jobPath(id) {
  return path.join(JOB_DIR, `${id}.json`);
}

function saveJob(job) {
  fs.writeFileSync(
    jobPath(job.id),
    JSON.stringify(job, null, 2)
  );
}

function updateJob(id, updates) {
  const job = jobs.get(id);

  if (!job) return null;

  Object.assign(job, updates, {
    updatedAt: new Date().toISOString()
  });

  saveJob(job);

  return job;
}

function safeJob(job) {
  if (!job) return null;

  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    error: job.error || null,
    result: job.result || null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function runFFmpeg(args) {
  return execFileAsync(
    process.env.FFMPEG_PATH || 'ffmpeg',
    args,
    {
      maxBuffer: 20 * 1024 * 1024
    }
  );
}

function makeSrtTime(seconds) {
  const ms = Math.max(0, Math.floor(seconds * 1000));

  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;

  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}
async function extractAudio(videoPath, outputDir) {
  const chunkSeconds = Number(
    process.env.AUDIO_CHUNK_SECONDS || 180
  );

  await runFFmpeg([
    '-i', videoPath,
    '-vn',
    '-ac', '1',
    '-ar', '24000',
    '-b:a', '64k',
    '-f', 'segment',
    '-segment_time', String(chunkSeconds),
    '-reset_timestamps', '1',
    path.join(outputDir, 'audio-%04d.mp3')
  ]);
}

async function translateAudio(audioPath, language, offset) {
  const model = getGeminiModel();

  const audio = fs.readFileSync(audioPath).toString('base64');

  const result = await model.generateContent([
    {
      inlineData: {
        mimeType: 'audio/mpeg',
        data: audio
      }
    },
    `
Listen to the audio carefully.
Transcribe all dialogue and translate into natural Khmer.

Return ONLY JSON:
[
  {
    "start": 0,
    "end": 3,
    "text": "អត្ថបទខ្មែរ",
    "gender": "male"
  }
]

Rules:
- Preserve dialogue meaning.
- Do not invent speech.
- Gender must be male or female.
- Timestamps are seconds from audio start.
- Source language: ${language || 'auto'}.
`
  ]);

  let raw = result.response.text()
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  const first = raw.indexOf('[');
  const last = raw.lastIndexOf(']');

  if (first < 0 || last < first) {
    throw new Error('Gemini មិនបានបង្កើតទិន្នន័យត្រឹមត្រូវ');
  }

  const rows = JSON.parse(raw.substring(first, last + 1));

  return rows.map(row => ({
    start: Number(row.start) + offset,
    end: Number(row.end) + offset,
    text: String(row.text || '').trim(),
    gender: row.gender === 'female' ? 'female' : 'male'
  })).filter(row =>
    row.text &&
    Number.isFinite(row.start) &&
    Number.isFinite(row.end) &&
    row.end > row.start
  );
}

async function createKhmerVoice(text, gender, output) {
  const voice = gender === 'female'
    ? 'km-KH-SreymomNeural'
    : 'km-KH-PisethNeural';

  const tts = new EdgeTTS({
    voice,
    lang: 'km-KH',
    outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
    timeout: 120000
  });

  await tts.ttsPromise(text, output);

  if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
    throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ');
  }
}

function createSrt(subtitles, output) {
  const content = subtitles.map((row, index) => {
    return (
      `${index + 1}\n` +
      `${makeSrtTime(row.start)} --> ${makeSrtTime(row.end)}\n` +
      `${row.text}`
    );
  }).join('\n\n') + '\n';

  fs.writeFileSync(output, content, 'utf8');
}

async function createDubbedAudio(video, subtitles, dir, output) {
  const voiceFiles = [];

  for (let i = 0; i < subtitles.length; i++) {
    const row = subtitles[i];

    const voicePath = path.join(
      dir,
      `khmer-voice-${i}.mp3`
    );

    await createKhmerVoice(
      row.text,
      row.gender,
      voicePath
    );

    voiceFiles.push({
      file: voicePath,
      start: row.start
    });
  }

  if (!voiceFiles.length) {
    throw new Error('គ្មានសំឡេងសម្រាប់បង្កើតទេ');
  }

  const inputs = [];

  for (const item of voiceFiles) {
    inputs.push('-i', item.file);
  }

  const filters = [];

  voiceFiles.forEach((item, index) => {
    const delay = Math.max(0, Math.round(item.start * 1000));

    filters.push(
      `[${index + 1}:a]adelay=${delay}|${delay}[v${index}]`
    );
  });

  const labels = voiceFiles.map((_, i) => `[v${i}]`).join('');

  filters.push(
    `${labels}amix=inputs=${voiceFiles.length}:duration=longest[voice]`
  );

  filters.push(
    '[0:a][voice]amix=inputs=2:duration=first:weights=0.18 1[aout]'
  );

  await runFFmpeg([
    '-i', video,
    ...inputs,
    '-filter_complex', filters.join(';'),
    '-map', '0:v:0',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    output
  ]);
                               }
