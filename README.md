# MeetMind AI — Backend (`Final-be`)

Express 5 + Mongoose 9 API (CommonJS) powering **MeetMind AI**.

See [../README.md](../README.md) for the full setup guide (MongoDB URI, Gemini API key, Gmail App Password, environment variables, and hosting note).

## Quick start

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Health check: `http://localhost:3000/api/health`

## Key files

- `src/services/ai.js` — All Google Gemini AI calls (`GEMINI_MODEL`, JSON output mode, chunking/dedup, 429 retry, attendee matching).
- `src/services/transcription.js` — `.vtt`/`.txt` parsing + FFmpeg WAV conversion + singleton Whisper (`Xenova/whisper-small.en`, `wavefile`).
- `src/services/email.js` — Gmail SMTP via Nodemailer with personalized per-attendee HTML/text templates and sequential delay.
- `src/services/meetingProcessor.js` — Background processing runner (no Redis) with guaranteed temp-file cleanup.
- `src/routes.js` — REST API endpoints for auth, meetings, upload, summary review, approve, send, tasks, stats, and settings status.

> Legacy files `transcription/requirements.txt` (`vosk`) and `src/services/localSummary.js` are kept untouched; no Python is used.
