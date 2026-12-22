const SAMPLE_RATE = 16000;
const CHUNK_SECONDS = 8;
const MAX_WINDOW_SECONDS = 24;
const OVERLAP_SECONDS = 1;
const MIN_FINAL_SECONDS = 0.6;

const loadTransformers = require("./modelCache");
const { isGroqConfigured, transcribePcmBufferWithGroq } = require("./transcription");
let transcriberPromise;
let inferenceQueue = Promise.resolve();

async function getTranscriber(onProgress) {
  if (isGroqConfigured()) return null;
  if (process.env.RENDER) {
    throw new Error(
      "Live recording on Render Free requires GROQ_API_KEY (free at https://console.groq.com/keys). Add GROQ_API_KEY in Render Environment Variables to prevent out-of-memory restarts.",
    );
  }
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      const { pipeline } = await loadTransformers();
      return pipeline(
        "automatic-speech-recognition",
        process.env.ASR_MODEL || "Xenova/whisper-tiny.en",
        {
          dtype: "q8",
          progress_callback: onProgress,
        },
      );
    })().catch((error) => {
      transcriberPromise = null;
      throw error;
    });
  }
  return transcriberPromise;
}

function transcribe(samples) {
  const job = inferenceQueue.then(async () => {
    if (isGroqConfigured()) {
      return transcribePcmBufferWithGroq(samples);
    }
    const recognizer = await getTranscriber();
    return recognizer(samples);
  });
  inferenceQueue = job.then(() => undefined, () => undefined);
  return job;
}

function joinSamples(first, second) {
  if (!first.length) return second;
  if (!second.length) return first;
  const joined = new Float32Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);
  return joined;
}

function normalizeWord(word) {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

function removeRepeatedOverlap(previousWords, text) {
  const words = text.trim().split(/\s+/);
  const previous = previousWords.slice(-12).map(normalizeWord);
  const current = words.map(normalizeWord);
  const maxOverlap = Math.min(previous.length, current.length);

  for (let overlap = maxOverlap; overlap >= 2; overlap -= 1) {
    const previousTail = previous.slice(-overlap);
    if (previousTail.every((word, index) => word && word === current[index])) {
      return words.slice(overlap).join(" ").trim();
    }
  }
  return words.join(" ").trim();
}

class LiveTranscriptionSession {
  constructor({ onFinal, onError, onProgress }) {
    this.onFinal = onFinal;
    this.onError = onError;
    this.onProgress = onProgress;
    this.audio = new Float32Array(0);
    this.processing = false;
    this.processingPromise = Promise.resolve();
    this.stopping = false;
    this.failed = false;
    this.processedSamples = 0;
    this.previousWords = [];
  }

  async start() {
    await getTranscriber(this.onProgress);
  }

  pushAudio(pcm) {
    if (this.stopping || this.failed || !Buffer.isBuffer(pcm) || pcm.length % 2 !== 0) {
      return;
    }
    const samples = new Float32Array(pcm.length / 2);
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = pcm.readInt16LE(index * 2) / 32768;
    }
    this.audio = joinSamples(this.audio, samples);
    if (!this.processing && this.audio.length >= SAMPLE_RATE * CHUNK_SECONDS) {
      this.processingPromise = this.processNext(false);
    }
  }

  async stop() {
    this.stopping = true;
    await this.processingPromise;
    while (!this.failed && this.audio.length > this.minimumAudioToProcess()) {
      const before = this.audio.length;
      await this.processNext(true);
      if (this.audio.length >= before) break;
    }
    return { saved: !this.failed };
  }

  async processNext(force) {
    if (this.processing || this.failed) return;
    const minimumSamples = this.minimumAudioToProcess();
    if (force ? this.audio.length <= minimumSamples : this.audio.length < SAMPLE_RATE * CHUNK_SECONDS) {
      return;
    }

    this.processing = true;
    const windowLength = Math.min(this.audio.length, SAMPLE_RATE * MAX_WINDOW_SECONDS);
    const window = this.audio.slice(0, windowLength);
    const overlapLength = this.processedSamples > 0
      ? Math.min(SAMPLE_RATE * OVERLAP_SECONDS, windowLength)
      : 0;
    const startMs = Math.max(0, this.processedSamples - overlapLength) * 1000 / SAMPLE_RATE;
    this.audio = this.audio.slice(windowLength);

    try {
      const result = await transcribe(window);
      const text = typeof result?.text === "string"
        ? removeRepeatedOverlap(this.previousWords, result.text)
        : "";
      if (text) {
        this.previousWords = [...this.previousWords, ...text.split(/\s+/)].slice(-12);
        await this.onFinal({
          text: text.slice(0, 5000),
          startMs: Math.round(startMs),
        });
      }
      this.processedSamples += Math.max(0, windowLength - overlapLength);
    } catch (error) {
      this.failed = true;
      await this.onError(error);
    } finally {
      const overlapStart = Math.max(0, window.length - overlapLength);
      this.audio = joinSamples(window.slice(overlapStart), this.audio);
      this.processing = false;
      if (!this.stopping && this.audio.length >= SAMPLE_RATE * CHUNK_SECONDS) {
        this.processingPromise = this.processNext(false);
      }
    }
  }

  minimumAudioToProcess() {
    const overlap = this.processedSamples > 0 ? OVERLAP_SECONDS : 0;
    return SAMPLE_RATE * (overlap + MIN_FINAL_SECONDS);
  }
}

module.exports = { LiveTranscriptionSession };
