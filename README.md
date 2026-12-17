# បង កក់ បកប្រែ — Khmer AI Dub Pro V2

## Repository layout
- `server/` Node.js + FFmpeg + Gemini API
- `app/` Android-friendly web interface (PWA-ready)
- `render.yaml` Render deployment blueprint

## Current working features
- Upload video through the app interface
- Server-side FFmpeg audio extraction and chunking
- Gemini audio transcription/translation to Khmer SRT
- Burn Khmer subtitles into an MP4
- Job progress, SRT download, MP4 download
- Multiple Gemini API keys are tried for eligible quota/rate-limit errors

## Not yet implemented / must not be advertised as complete
- Khmer speech synthesis / dubbed audio track
- Speaker diarization and male/female voice assignment
- OCR detection and automatic blur/masking of on-screen Chinese/English/Thai/Vietnamese/Japanese/Korean text
- Automatic story-title detection and placement
- Automatic 9:16 crop/export controls
These need separate tested OCR, TTS, diarization, and video-compositing modules.

## Deploy on Render
1. Create a Web Service from this repository.
2. Runtime: Docker; Root Directory: `server`.
3. Attach a persistent disk mounted at `/var/data`.
4. Add `GEMINI_API_KEYS` in Render Environment (comma-separated keys). Never put keys in the Android app.
5. Set `MAX_UPLOAD_BYTES`, `AUDIO_CHUNK_SECONDS`, and choose a paid instance with enough RAM/CPU/disk for long videos.
6. Deploy and test `/api/health`.

## Important
- This source is not a compiled APK.
- The app is a web app that can be opened on Android. A signed APK requires an Android wrapper/build pipeline and signing key.
- Job state is currently in memory. For reliable multi-hour production jobs, add Redis/PostgreSQL durable queueing and restart recovery.
- API key rotation does not bypass Google's account quota or billing limits.
- Test with short videos before attempting 1–2 hour files.
