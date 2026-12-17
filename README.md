# បង កក់ បកប្រែ — Khmer AI Dub Pro

This is a fresh starter project for an Android-first Khmer video translation app and a separate Node.js server.

## Included now
- Express API with health check, large-file upload, job status, SRT retrieval, and MP4 download endpoints.
- FFmpeg-based audio chunking for long videos.
- Gemini key rotation for quota/rate-limit/API-key failures.
- Khmer SRT generation and MP4 subtitle burn-in.
- Render Docker deployment blueprint with persistent disk declaration.

## Important current limitations
- This first server build translates speech and burns Khmer subtitles into the video. It does **not yet** synthesize Khmer dubbed audio, detect/blur Chinese/English/Thai/Vietnamese/Japanese/Korean on-screen text, identify characters for male/female voices, or automatically place a story title. Those require additional OCR, TTS, speaker diarization, and compositing modules and must be added and tested before claiming the complete requested feature set.
- Job metadata is currently in memory. For production and long jobs, add Redis/PostgreSQL-backed queue and durable job records; the local working directory must be on persistent storage. Render free instances are not suitable for 1–2 hour video processing.
- Gemini audio request size and model limits vary. The chunk duration and file size need testing against the selected model and account quota. Key rotation only helps with eligible quota/rate-limit failures; it cannot bypass account limits or billing requirements.
- This source package is not a compiled APK and has not been deployed. Deployment requires the user's own GitHub/Render account and Gemini API key(s).

## Run locally
1. Install Node.js 20+ and FFmpeg (or use Docker).
2. Copy `.env.example` to `.env` and add Gemini API key(s).
3. `npm install`
4. `npm start`
5. Check `http://localhost:10000/api/health`

## API
- `GET /api/health`
- `POST /api/jobs` multipart form: `video` (file), `sourceLanguage` (`auto`, `Chinese`, `English`, etc.), `voice` (reserved for future TTS)
- `GET /api/jobs/:id`
- `GET /api/jobs/:id/subtitles`
- `GET /api/jobs/:id/download`

## Deploy on Render
Create a new Web Service from this repository, choose Docker, set root directory `server`, attach persistent disk at `/var/data`, and add environment variables from `.env.example`. Set `GEMINI_API_KEYS` in Render Environment, never in the Android app. Use a paid instance with adequate memory, disk, and execution capacity for long videos.
