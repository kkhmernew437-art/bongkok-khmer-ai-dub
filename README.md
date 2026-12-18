# Bongkok Khmer AI Dub

## Project files
- `src.js`: Express API, Gemini transcription/translation, Khmer TTS, FFmpeg processing and job endpoints.
- `index.html`: Android-friendly web interface.
- `manifest.webmanifest`: PWA metadata.
- `Dockerfile`: installs FFmpeg and Khmer fonts for Render.

## Implemented
- Video upload with a 1 GB default limit (configurable with `MAX_UPLOAD_BYTES`).
- FFmpeg audio extraction and chunking.
- Gemini audio transcription and Khmer translation with timestamps.
- Khmer male/female neural TTS selection per translated segment.
- Mix Khmer dubbing with low-volume original audio.
- Optional 9:16 center crop or keep original aspect ratio.
- Khmer SRT generation and subtitle burn-in (falls back to dubbed MP4 if subtitle rendering fails).
- Job status/progress and MP4/SRT download endpoints.

## Deploy on Render
1. Create a Web Service from this repository using the included `render.yaml` (Dockerfile at repository root).
2. Attach the persistent disk at `/var/data`.
3. Add `GEMINI_API_KEY` or comma-separated `GEMINI_API_KEYS` in Render Environment. Never put API keys in the Android interface.
4. Optional environment variables: `GEMINI_MODEL` (default `gemini-2.5-flash`), `AUDIO_CHUNK_SECONDS` (default 180), `MAX_UPLOAD_BYTES` (default 1 GiB), and `PORT` (default 10000).
5. Deploy and open `/api/health` to confirm the service and Gemini configuration.

## Limitations
- Speaker gender is estimated by Gemini per dialogue segment; it is not full speaker diarization and cannot guarantee consistent voice identity for every character.
- OCR-based masking/replacement of Chinese on-screen text and automatic story-title extraction are not implemented in this revision.
- Jobs are held in process memory. A service restart loses active job status; persistent queue/recovery should be added before production use.
- This repository is a web app/backend, not a signed Android APK. APK packaging requires an Android wrapper and signing process.
- Long videos require a suitable paid Render instance, adequate disk, and Gemini API quota. Test short clips first.
