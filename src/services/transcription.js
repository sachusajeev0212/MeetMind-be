const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const { WaveFile } = require("wavefile");
const loadTransformers = require("./modelCache");

if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
}

const DEFAULT_ASR_MODEL = "Xenova/whisper-small.en";
const DEFAULT_GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const TARGET_SAMPLE_RATE = 16000;

function isGroqConfigured() {
  return Boolean((process.env.GROQ_API_KEY || "").trim());
}

function getGroqWhisperModel() {
  return (process.env.GROQ_WHISPER_MODEL || DEFAULT_GROQ_WHISPER_MODEL).trim() || DEFAULT_GROQ_WHISPER_MODEL;
}

let transcriberPromise = null;
let loadedModelName = null;
let inferenceQueue = Promise.resolve();

function formatSecondsToTimestamp(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function timestampToMs(ts) {
  if (!ts) return 0;
  const clean = ts.replace(",", ".").trim();
  const parts = clean.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  }
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 1000);
  }
  return 0;
}

function parseVtt(content) {
  const normalized = String(content || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const segments = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (/^WEBVTT/i.test(trimmed)) continue;
    if (/^(NOTE|STYLE|REGION)\b/i.test(trimmed)) continue;

    const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
    const arrowIndex = lines.findIndex((line) => line.includes("-->"));
    if (arrowIndex === -1) {
      // Fallback line with no cue timing
      const fallbackText = lines.join(" ").replace(/<[^>]+>/g, "").trim();
      if (fallbackText) {
        segments.push({ text: fallbackText, speaker: "", startMs: 0, timestamp: "", final: true });
      }
      continue;
    }

    const timingLine = lines[arrowIndex];
    const startRaw = timingLine.split("-->")[0].trim().split(/\s+/)[0];
    const startMs = timestampToMs(startRaw);
    const shortTs = formatSecondsToTimestamp(startMs / 1000);

    let text = lines.slice(arrowIndex + 1).join(" ").trim();
    let speaker = "";
    const voiceMatch = text.match(/^<v(?:\.[^>\s]+)*\s+([^>]+)>([\s\S]*)$/i);
    if (voiceMatch) {
      speaker = voiceMatch[1].trim();
      text = voiceMatch[2].replace(/<\/v>/gi, "").trim();
    }
    text = text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!text) continue;

    segments.push({
      text: text.slice(0, 5000),
      speaker: speaker.slice(0, 100),
      startMs,
      timestamp: shortTs,
      final: true,
    });
  }

  const transcript = segments
    .map((seg) => {
      const prefix = seg.timestamp ? `[${seg.timestamp}] ` : "";
      const speaker = seg.speaker ? `${seg.speaker}: ` : "";
      return `${prefix}${speaker}${seg.text}`;
    })
    .join("\n")
    .trim();

  return { transcript, segments };
}

function parseTxt(content) {
  const transcript = String(content || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
  const segments = transcript
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 1000)
    .map((text) => ({
      text: text.slice(0, 5000),
      speaker: "",
      startMs: 0,
      timestamp: "",
      final: true,
    }));
  return { transcript, segments };
}

function convertToWav16kMono(inputPath) {
  const outputPath = path.join(
    os.tmpdir(),
    `meetmind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`,
  );

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioFrequency(TARGET_SAMPLE_RATE)
      .audioChannels(1)
      .audioCodec("pcm_s16le")
      .format("wav")
      .on("end", () => resolve(outputPath))
      .on("error", (error) => {
        fsp.unlink(outputPath).catch(() => {});
        reject(new Error(`Failed to extract audio with FFmpeg: ${error.message}`));
      })
      .save(outputPath);
  });
}

function decodeWavToFloat32(wavPath) {
  const buffer = fs.readFileSync(wavPath);
  const wav = new WaveFile(buffer);
  wav.toBitDepth("32f");
  wav.toSampleRate(TARGET_SAMPLE_RATE);

  let audioData = wav.getSamples();
  if (Array.isArray(audioData)) {
    if (audioData.length > 1) {
      const SCALING_FACTOR = Math.sqrt(2);
      const mono = new Float32Array(audioData[0].length);
      for (let i = 0; i < audioData[0].length; i += 1) {
        mono[i] = (SCALING_FACTOR * (audioData[0][i] + audioData[1][i])) / 2;
      }
      audioData = mono;
    } else {
      audioData = audioData[0];
    }
  }
  return audioData instanceof Float32Array ? audioData : Float32Array.from(audioData);
}

function createProgressLogger(onStage) {
  let lastLoggedPct = new Map();
  let lastStageUpdateAt = 0;

  return (progress) => {
    if (!progress || typeof progress !== "object") return;
    const file = progress.file ? String(progress.file) : "";
    const status = progress.status ? String(progress.status) : "loading";
    const rawPct = Number(progress.progress);
    const hasPct = Number.isFinite(rawPct);

    if (status === "initiate" && file) {
      console.log(`[Whisper] Downloading/loading ${file}...`);
      return;
    }
    if (status === "done" && file) {
      console.log(`[Whisper] Ready: ${file}`);
      return;
    }
    if (hasPct) {
      const pct = Math.min(100, Math.max(0, Math.round(rawPct)));
      const prev = lastLoggedPct.get(file) ?? -10;
      if (pct >= prev + 10 || pct === 100) {
        lastLoggedPct.set(file, pct);
        console.log(`[Whisper] ${file || "model"}: ${pct}%`);
      }
      const now = Date.now();
      if (onStage && (now - lastStageUpdateAt >= 1500 || pct === 100)) {
        lastStageUpdateAt = now;
        onStage(`loading-whisper:${pct}`);
      }
    }
  };
}

async function getWhisperTranscriber(onProgress) {
  const modelName = (process.env.ASR_MODEL || DEFAULT_ASR_MODEL).trim() || DEFAULT_ASR_MODEL;
  if (!transcriberPromise || loadedModelName !== modelName) {
    loadedModelName = modelName;
    console.log(`[Whisper] Loading model ${modelName} (first run downloads weights once)...`);
    transcriberPromise = (async () => {
      const { pipeline } = await loadTransformers();
      const loaded = await pipeline("automatic-speech-recognition", modelName, {
        dtype: "q8",
        progress_callback: onProgress,
      });
      console.log(`[Whisper] Model ${modelName} loaded and cached in memory.`);
      return loaded;
    })().catch((error) => {
      transcriberPromise = null;
      loadedModelName = null;
      throw error;
    });
  }
  return transcriberPromise;
}

function runInWhisperQueue(task) {
  const job = inferenceQueue.then(task);
  inferenceQueue = job.then(() => undefined, () => undefined);
  return job;
}

function convertToCompactMp3(inputPath) {
  const outputPath = path.join(
    os.tmpdir(),
    `meetmind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`,
  );

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioFrequency(TARGET_SAMPLE_RATE)
      .audioChannels(1)
      .audioCodec("libmp3lame")
      .audioBitrate("32k")
      .format("mp3")
      .on("end", () => resolve(outputPath))
      .on("error", (error) => {
        fsp.unlink(outputPath).catch(() => {});
        reject(new Error(`Failed to extract compressed audio with FFmpeg: ${error.message}`));
      })
      .save(outputPath);
  });
}

async function transcribeWithGroqFile(audioPath, { filename = "audio.mp3", mimeType = "audio/mpeg" } = {}) {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  const model = getGroqWhisperModel();
  const fileBuffer = await fsp.readFile(audioPath);

  if (fileBuffer.length > 24 * 1024 * 1024) {
    throw new Error(
      "Extracted audio exceeds Groq's 24 MB free upload limit. Upload a shorter recording or split it into parts.",
    );
  }

  const form = new FormData();
  form.append("file", new Blob([fileBuffer], { type: mimeType }), filename);
  form.append("model", model);
  form.append("response_format", "verbose_json");
  form.append("language", "en");

  const response = await fetch(GROQ_TRANSCRIBE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Groq Whisper API failed (${response.status}): ${errText.slice(0, 300)}`);
  }

  const data = await response.json();
  const rawSegments = Array.isArray(data?.segments) ? data.segments : [];
  const segments = rawSegments
    .map((seg) => {
      const startSec = Number(seg.start) || 0;
      const text = String(seg.text || "").trim();
      if (!text) return null;
      return {
        text: text.slice(0, 5000),
        speaker: "",
        startMs: Math.round(startSec * 1000),
        timestamp: formatSecondsToTimestamp(startSec),
        final: true,
      };
    })
    .filter(Boolean);

  const transcript = segments.length
    ? segments.map((seg) => `[${seg.timestamp}] ${seg.text}`).join("\n")
    : String(data?.text || "").trim();

  if (!transcript) {
    throw new Error("Groq Whisper did not detect any speech in the uploaded file.");
  }

  return { transcript, segments };
}

async function transcribePcmBufferWithGroq(samplesFloat32) {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  const model = getGroqWhisperModel();

  const wav = new WaveFile();
  const int16 = new Int16Array(samplesFloat32.length);
  for (let i = 0; i < samplesFloat32.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samplesFloat32[i]));
    int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  wav.fromScratch(1, TARGET_SAMPLE_RATE, "16", int16);
  const wavBuffer = Buffer.from(wav.toBuffer());

  const form = new FormData();
  form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "chunk.wav");
  form.append("model", model);
  form.append("response_format", "json");
  form.append("language", "en");

  const response = await fetch(GROQ_TRANSCRIBE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Groq live Whisper failed (${response.status}): ${errText.slice(0, 200)}`);
  }
  const data = await response.json();
  return { text: String(data?.text || "").trim() };
}

async function transcribeMediaFile(filePath, { onStage } = {}) {
  // Prefer free cloud Groq Whisper when configured (zero RAM usage on Render Free)
  if (isGroqConfigured()) {
    let mp3Path = null;
    try {
      onStage?.("converting-audio");
      mp3Path = await convertToCompactMp3(filePath);
      onStage?.("transcribing");
      console.log(`[Whisper/Groq] Transcribing via ${getGroqWhisperModel()}...`);
      const startedAt = Date.now();
      const result = await transcribeWithGroqFile(mp3Path);
      console.log(`[Whisper/Groq] Done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);
      return result;
    } finally {
      if (mp3Path) {
        await fsp.unlink(mp3Path).catch(() => {});
      }
    }
  }

  if (process.env.RENDER && !isGroqConfigured()) {
    throw new Error(
      "Video/audio transcription on Render Free requires GROQ_API_KEY (free at https://console.groq.com/keys). Add GROQ_API_KEY in Render Environment Variables to avoid 512 MB RAM crashes, or upload a .vtt/.txt transcript.",
    );
  }

  let wavPath = null;
  try {
    onStage?.("converting-audio");
    wavPath = await convertToWav16kMono(filePath);

    onStage?.("decoding-audio");
    const samples = decodeWavToFloat32(wavPath);
    if (!samples.length) {
      throw new Error("The uploaded media contains no readable audio track.");
    }

    onStage?.("loading-whisper");
    const startedAt = Date.now();
    const result = await runInWhisperQueue(async () => {
      const transcriber = await getWhisperTranscriber(createProgressLogger(onStage));
      onStage?.("transcribing");
      console.log(`[Whisper] Transcribing ${(samples.length / TARGET_SAMPLE_RATE).toFixed(1)}s of audio...`);
      const output = await transcriber(samples, {
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      });
      console.log(`[Whisper] Transcription finished in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);
      return output;
    });

    const chunks = Array.isArray(result?.chunks) ? result.chunks : [];
    const segments = chunks
      .map((chunk) => {
        const startSec = Array.isArray(chunk.timestamp) ? chunk.timestamp[0] : 0;
        const ts = formatSecondsToTimestamp(startSec || 0);
        const text = String(chunk.text || "").trim();
        if (!text) return null;
        return {
          text: text.slice(0, 5000),
          speaker: "",
          startMs: Math.round((Number(startSec) || 0) * 1000),
          timestamp: ts,
          final: true,
        };
      })
      .filter(Boolean);

    const transcript = segments.length
      ? segments.map((seg) => `[${seg.timestamp}] ${seg.text}`).join("\n")
      : String(result?.text || "").trim();

    if (!transcript) {
      throw new Error("Whisper did not detect any speech in the uploaded file.");
    }

    return { transcript, segments };
  } finally {
    if (wavPath) {
      await fsp.unlink(wavPath).catch(() => {});
    }
  }
}

module.exports = {
  parseVtt,
  parseTxt,
  transcribeMediaFile,
  transcribePcmBufferWithGroq,
  convertToWav16kMono,
  convertToCompactMp3,
  decodeWavToFloat32,
  formatSecondsToTimestamp,
  getWhisperTranscriber,
  isGroqConfigured,
  getGroqWhisperModel,
};
