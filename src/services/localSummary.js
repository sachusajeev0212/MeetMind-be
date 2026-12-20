const MAX_INPUT_CHARS = 3000;
const MAX_SUMMARY_PASSES = 5;

const loadTransformers = require("./modelCache");
let summarizerPromise;

async function getSummarizer() {
  if (!summarizerPromise) {
    summarizerPromise = (async () => {
      const { pipeline } = await loadTransformers();
      return pipeline(
        "summarization",
        process.env.SUMMARY_MODEL || "Xenova/distilbart-cnn-6-6",
        { dtype: "q8" },
      );
    })().catch((error) => {
      summarizerPromise = null;
      throw error;
    });
  }
  return summarizerPromise;
}

function splitText(text, maxChars = MAX_INPUT_CHARS) {
  const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
  const chunks = [];
  let chunk = "";

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxChars) {
      if (chunk) chunks.push(chunk);
      chunk = "";
      for (let index = 0; index < trimmed.length; index += maxChars) {
        chunks.push(trimmed.slice(index, index + maxChars));
      }
      continue;
    }
    if (chunk && chunk.length + trimmed.length + 1 > maxChars) {
      chunks.push(chunk);
      chunk = trimmed;
    } else {
      chunk = chunk ? `${chunk} ${trimmed}` : trimmed;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function getGeneratedText(result) {
  const text = Array.isArray(result) && result[0]?.summary_text;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("The local summarization model returned no summary.");
  }
  return text.trim();
}

function groundSummary(sourceText, modelSummary) {
  const sentences = sourceText.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [sourceText];
  const summaryTerms = new Set(
    (modelSummary.toLowerCase().match(/[a-z0-9']+/g) || [])
      .filter((term) => term.length > 2),
  );
  const ranked = sentences.map((sentence, index) => {
    const terms = [...new Set(
      (sentence.toLowerCase().match(/[a-z0-9']+/g) || [])
        .filter((term) => term.length > 2),
    )];
    const overlap = terms.filter((term) => summaryTerms.has(term)).length;
    return { sentence: sentence.trim(), index, score: terms.length ? overlap / terms.length : 0 };
  });
  const summaryWordCount = modelSummary.split(/\s+/).length;
  const selectedCount = Math.min(5, Math.max(1, Math.ceil(summaryWordCount / 30)));
  return ranked
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, selectedCount)
    .sort((left, right) => left.index - right.index)
    .map(({ sentence }) => sentence)
    .filter(Boolean)
    .join(" ");
}

async function summarizeChunks(text, summarizer) {
  let chunks = splitText(text);
  for (let pass = 0; pass < MAX_SUMMARY_PASSES; pass += 1) {
    const summaries = [];
    for (const chunk of chunks) {
      const generated = getGeneratedText(await summarizer(chunk, { max_new_tokens: 140 }));
      summaries.push(groundSummary(chunk, generated));
    }
    if (summaries.length === 1) return summaries[0];
    const combined = summaries.join("\n");
    if (combined.length >= chunks.join("\n").length) return combined;
    chunks = splitText(combined);
  }
  throw new Error("The transcript is too long to summarize in the available local model passes.");
}

function formatSummary(summary, transcript) {
  const cleanSummary = summary.trim().slice(0, 10000);
  if (!cleanSummary) throw new Error("The local model returned an empty summary.");
  const keyPoints = (cleanSummary.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [])
    .map((point) => point.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((point) => point.slice(0, 500));
  const actionItems = (transcript.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => (
      /\b(?:action item|todo|we need to|i will|i'll|we will|we'll|you should|please)\b/i.test(sentence) ||
      /\b[A-Z][\w'-]*\s+(?:will|'ll)\s+\w+/u.test(sentence)
    ))
    .slice(0, 30)
    .map((text) => ({
      text: text.slice(0, 500),
      assignee: "",
      dueDate: null,
    }));

  return { summary: cleanSummary, keyPoints, actionItems };
}

async function summarizeLocally(transcript) {
  try {
    const summarizer = await getSummarizer();
    const summary = await summarizeChunks(transcript, summarizer);
    return formatSummary(summary, transcript);
  } catch (error) {
    console.error("Local Transformers.js summarization failed:", error);
    throw Object.assign(
      new Error("Local summarization failed. Check the model download and backend logs."),
      { status: 502 },
    );
  }
}

module.exports = { summarizeLocally, formatSummary, splitText, groundSummary };
