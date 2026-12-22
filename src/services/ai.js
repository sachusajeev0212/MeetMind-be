const { GoogleGenerativeAI } = require("@google/generative-ai");

const MAX_CHUNK_CHARS = 14000;
const CHUNK_OVERLAP_CHARS = 500;
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

function getGeminiApiKey() {
  return (process.env.GEMINI_API_KEY || "").trim();
}

function getGeminiModelName() {
  return (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
}

function isGeminiConfigured() {
  return Boolean(getGeminiApiKey());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_GROQ_LLM_MODEL = "llama-3.3-70b-versatile";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

function isTransientAiError(error) {
  const status = error?.status || error?.response?.status;
  const message = String(error?.message || "");
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /429|503|500|502|504|rate limit|quota|resource[_\s]?exhausted|too many requests|high demand|overloaded|temporarily unavailable/i.test(
      message,
    )
  );
}

async function generateWithGroqFallback(prompt) {
  const groqKey = (process.env.GROQ_API_KEY || "").trim();
  if (!groqKey) return null;
  const model = (process.env.GROQ_LLM_MODEL || DEFAULT_GROQ_LLM_MODEL).trim() || DEFAULT_GROQ_LLM_MODEL;

  const response = await fetch(GROQ_CHAT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${groqKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You are MeetMind AI. Always respond with valid JSON only." },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Groq fallback AI failed (${response.status}): ${errText.slice(0, 250)}`);
  }
  const data = await response.json();
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Groq fallback AI returned an empty response.");
  }
  console.log(`[AI] Used Groq free LLM fallback (${model}) after Gemini temporary error.`);
  return text;
}

function extractRetryDelayMs(error, attempt) {
  const message = String(error?.message || "");
  const retryMatch = message.match(/retry(?:Delay| in)?["'\s:=]+(\d+(?:\.\d+)?)\s*s/i);
  if (retryMatch) {
    return Math.min(60000, Math.ceil(Number(retryMatch[1]) * 1000) + 500);
  }
  // Exponential backoff: 4s, 10s, 20s
  return Math.min(30000, 4000 * Math.pow(2, attempt));
}

function stripCodeFences(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function formatAttendeeList(attendees = []) {
  if (!attendees.length) {
    return "(No attendees provided. Set assigneeName to null for every task.)";
  }
  return attendees
    .map((person) => `- ${person.name} <${person.email}>`)
    .join("\n");
}

function buildExtractionPrompt(transcript, attendees, { isChunk = false, chunkIndex = 1, totalChunks = 1 } = {}) {
  const scopeNote = isChunk
    ? `This is chunk ${chunkIndex} of ${totalChunks} from a longer meeting transcript. Summarize this chunk clearly and extract tasks/decisions/key points found ONLY in this chunk.`
    : "Analyze the complete meeting transcript below.";

  return `You are MeetMind AI, a careful meeting assistant. ${scopeNote}

ATTENDEE LIST (name <email>):
${formatAttendeeList(attendees)}

Return ONLY valid JSON matching this exact schema (no markdown, no explanation):
{
  "briefSummary": "3-5 sentence plain-language summary of the meeting",
  "keyPoints": ["string"],
  "decisions": ["string"],
  "tasks": [
    {
      "task": "string",
      "assigneeName": "string or null",
      "due": "string or null",
      "sourceTimestamp": "string or null"
    }
  ]
}

STRICT RULES:
- Only create tasks that were clearly stated or agreed in the meeting.
- Set assigneeName only if a person is explicitly named for that task, and it must match one of the attendee names given. Otherwise null. Never guess.
- Note: transcripts may not include speaker labels, so rely only on names explicitly mentioned in the conversation.
- Set due only if a date or deadline was stated. Otherwise null.
- Set sourceTimestamp only if a timestamp (e.g. [02:15] or 00:02:15) appears near that task in the transcript. Otherwise null.
- Do not invent facts that are not in the transcript.
- Keep briefSummary concise (3-5 plain-language sentences).
- Keep keyPoints and decisions concise and grounded in the transcript.

TRANSCRIPT:
${transcript}`;
}

function buildMergePrompt({ chunkSummaries, attendees }) {
  return `You are MeetMind AI. Below are partial summaries from sequential chunks of a single meeting transcript.
Write ONE combined plain-language brief summary (3-5 sentences) covering the whole meeting. Do not invent facts.

ATTENDEE LIST:
${formatAttendeeList(attendees)}

Return ONLY valid JSON matching this exact schema:
{
  "briefSummary": "3-5 sentence plain-language summary of the whole meeting"
}

CHUNK SUMMARIES:
${chunkSummaries.map((s, idx) => `Part ${idx + 1}: ${s}`).join("\n\n")}`;
}

function getModel() {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw Object.assign(
      new Error("Gemini API is not configured. Set GEMINI_API_KEY in Final-be/.env."),
      { status: 503 },
    );
  }
  const client = new GoogleGenerativeAI(apiKey);
  return client.getGenerativeModel({
    model: getGeminiModelName(),
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.2,
    },
  });
}

async function generateWithRateLimitRetry(model, prompt, maxRetries = 3) {
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      const response = await model.generateContent(prompt);
      const text = response?.response?.text?.();
      if (typeof text !== "string" || !text.trim()) {
        throw new Error("Gemini returned an empty response.");
      }
      return text;
    } catch (error) {
      lastError = error;
      if (isTransientAiError(error) && attempt < maxRetries - 1) {
        const delayMs = extractRetryDelayMs(error, attempt);
        console.warn(`Gemini temporary error (429/503). Retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1}/${maxRetries})...`);
        await sleep(delayMs);
        continue;
      }
      // If Gemini stays overloaded/rate-limited and GROQ_API_KEY is available, fall back seamlessly
      if (isTransientAiError(error)) {
        const fallbackText = await generateWithGroqFallback(prompt).catch((fbErr) => {
          console.error("Groq fallback also failed:", fbErr.message);
          return null;
        });
        if (fallbackText) return fallbackText;
      }
      throw error;
    }
  }
  throw lastError;
}

function validateSummaryPayload(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI output must be a JSON object.");
  }
  const briefSummary = typeof parsed.briefSummary === "string" ? parsed.briefSummary.trim() : "";
  const keyPoints = Array.isArray(parsed.keyPoints)
    ? parsed.keyPoints.map((p) => String(p || "").trim()).filter(Boolean).slice(0, 20)
    : [];
  const decisions = Array.isArray(parsed.decisions)
    ? parsed.decisions.map((d) => String(d || "").trim()).filter(Boolean).slice(0, 20)
    : [];
  const rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
  const tasks = rawTasks
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const text = String(item.task ?? item.text ?? "").trim();
      if (!text) return null;
      const assigneeName = item.assigneeName ? String(item.assigneeName).trim() : null;
      const due = item.due ? String(item.due).trim() : null;
      const sourceTimestamp = item.sourceTimestamp ? String(item.sourceTimestamp).trim() : null;
      return {
        task: text.slice(0, 500),
        assigneeName: assigneeName && assigneeName.toLowerCase() !== "null" ? assigneeName : null,
        due: due && due.toLowerCase() !== "null" ? due.slice(0, 100) : null,
        sourceTimestamp:
          sourceTimestamp && sourceTimestamp.toLowerCase() !== "null"
            ? sourceTimestamp.slice(0, 40)
            : null,
      };
    })
    .filter(Boolean);

  return { briefSummary, keyPoints, decisions, tasks };
}

async function generateJsonWithParseRetry(model, prompt, validator = (v) => v) {
  let rawText = await generateWithRateLimitRetry(model, prompt);
  try {
    return validator(JSON.parse(stripCodeFences(rawText)));
  } catch (firstError) {
    console.warn("Gemini returned invalid JSON; retrying once...", firstError.message);
    const retryPrompt = `${prompt}\n\nIMPORTANT: Your previous response was not valid JSON (${firstError.message}). Output ONLY a single valid JSON object with double-quoted keys and strings.`;
    rawText = await generateWithRateLimitRetry(model, retryPrompt);
    try {
      return validator(JSON.parse(stripCodeFences(rawText)));
    } catch (secondError) {
      throw Object.assign(
        new Error(`AI returned invalid JSON after retry: ${secondError.message}`),
        { status: 502 },
      );
    }
  }
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function matchAttendee(rawAssigneeName, attendees = []) {
  if (!rawAssigneeName || typeof rawAssigneeName !== "string") {
    return { assigneeName: "unassigned", assigneeEmail: null };
  }
  const candidate = rawAssigneeName.trim();
  if (!candidate || candidate.toLowerCase() === "unassigned" || candidate.toLowerCase() === "null") {
    return { assigneeName: "unassigned", assigneeEmail: null };
  }

  const lower = candidate.toLowerCase();

  // 1. Exact full-name match (case-insensitive)
  const exactName = attendees.find((person) => person.name.trim().toLowerCase() === lower);
  if (exactName) {
    return { assigneeName: exactName.name, assigneeEmail: exactName.email };
  }

  // 2. Exact email match (case-insensitive)
  const exactEmail = attendees.find((person) => person.email.trim().toLowerCase() === lower);
  if (exactEmail) {
    return { assigneeName: exactEmail.name, assigneeEmail: exactEmail.email };
  }

  // 3. First-name match (only when unambiguous)
  const candidateFirst = lower.split(/\s+/)[0];
  if (candidateFirst && candidateFirst.length >= 2) {
    const firstNameMatches = attendees.filter(
      (person) => person.name.trim().toLowerCase().split(/\s+/)[0] === candidateFirst,
    );
    if (firstNameMatches.length === 1) {
      return {
        assigneeName: firstNameMatches[0].name,
        assigneeEmail: firstNameMatches[0].email,
      };
    }
  }

  // 4. Unmatched -> unassigned (never guess)
  return { assigneeName: "unassigned", assigneeEmail: null };
}

function splitTranscriptChunks(text, maxChars = MAX_CHUNK_CHARS, overlapChars = CHUNK_OVERLAP_CHARS) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const chunks = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(start + maxChars, cleaned.length);
    if (end < cleaned.length) {
      // Prefer splitting on a newline or sentence boundary inside the last 25% of the chunk
      const minBreak = start + Math.floor(maxChars * 0.75);
      const newlineBreak = cleaned.lastIndexOf("\n", end);
      const periodBreak = cleaned.lastIndexOf(". ", end);
      if (newlineBreak >= minBreak) {
        end = newlineBreak + 1;
      } else if (periodBreak >= minBreak) {
        end = periodBreak + 2;
      }
    }
    const piece = cleaned.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= cleaned.length) break;
    start = Math.max(start + 1, end - overlapChars);
  }
  return chunks;
}

function deduplicateStrings(items = []) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = normalizeText(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(String(item).trim());
  }
  return result;
}

function tokenSet(str) {
  return new Set(
    normalizeText(str)
      .split(" ")
      .filter((w) => w.length > 2),
  );
}

function isSimilarTask(a, b) {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.includes(normB) || normB.includes(normA)) {
    const shorter = Math.min(normA.length, normB.length);
    const longer = Math.max(normA.length, normB.length);
    if (shorter / longer > 0.75) return true;
  }
  const setA = tokenSet(a);
  const setB = tokenSet(b);
  if (!setA.size || !setB.size) return false;
  let overlap = 0;
  for (const word of setA) {
    if (setB.has(word)) overlap += 1;
  }
  const jaccard = overlap / (setA.size + setB.size - overlap);
  return jaccard >= 0.75;
}

function deduplicateTasks(tasks = []) {
  const merged = [];
  for (const task of tasks) {
    const existing = merged.find(
      (candidate) =>
        isSimilarTask(candidate.text, task.text) &&
        (!candidate.assigneeEmail || !task.assigneeEmail || candidate.assigneeEmail === task.assigneeEmail),
    );
    if (!existing) {
      merged.push(task);
    } else {
      // Keep richer metadata when merging duplicates
      if (!existing.assigneeEmail && task.assigneeEmail) {
        existing.assigneeName = task.assigneeName;
        existing.assigneeEmail = task.assigneeEmail;
      }
      if (!existing.due && task.due) existing.due = task.due;
      if (!existing.sourceTimestamp && task.sourceTimestamp) {
        existing.sourceTimestamp = task.sourceTimestamp;
      }
    }
  }
  return merged;
}

async function analyzeTranscript(transcript, attendees = []) {
  const cleanedTranscript = String(transcript || "").trim();
  if (!cleanedTranscript) {
    throw Object.assign(new Error("Transcript is empty."), { status: 400 });
  }

  const model = getModel();
  const chunks = splitTranscriptChunks(cleanedTranscript);
  const safeAttendees = Array.isArray(attendees)
    ? attendees.filter((p) => p && p.name && p.email)
    : [];

  let briefSummary = "";
  let keyPoints = [];
  let decisions = [];
  let rawTasks = [];

  if (chunks.length === 1) {
    const result = await generateJsonWithParseRetry(
      model,
      buildExtractionPrompt(chunks[0], safeAttendees),
      validateSummaryPayload,
    );
    briefSummary = result.briefSummary;
    keyPoints = result.keyPoints;
    decisions = result.decisions;
    rawTasks = result.tasks;
  } else {
    const chunkSummaries = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const part = await generateJsonWithParseRetry(
        model,
        buildExtractionPrompt(chunks[index], safeAttendees, {
          isChunk: true,
          chunkIndex: index + 1,
          totalChunks: chunks.length,
        }),
        validateSummaryPayload,
      );
      if (part.briefSummary) chunkSummaries.push(part.briefSummary);
      keyPoints.push(...part.keyPoints);
      decisions.push(...part.decisions);
      rawTasks.push(...part.tasks);
    }

    if (chunkSummaries.length === 1) {
      briefSummary = chunkSummaries[0];
    } else if (chunkSummaries.length > 1) {
      const merged = await generateJsonWithParseRetry(
        model,
        buildMergePrompt({ chunkSummaries, attendees: safeAttendees }),
        (parsed) => ({
          briefSummary:
            typeof parsed?.briefSummary === "string"
              ? parsed.briefSummary.trim()
              : chunkSummaries.join(" "),
        }),
      );
      briefSummary = merged.briefSummary;
    }
  }

  if (!briefSummary) {
    briefSummary = "Summary could not be generated from the provided transcript.";
  }

  const matchedTasks = deduplicateTasks(
    rawTasks.map((item) => {
      const matched = matchAttendee(item.assigneeName, safeAttendees);
      return {
        text: item.task,
        assigneeName: matched.assigneeName,
        assigneeEmail: matched.assigneeEmail,
        due: item.due || null,
        sourceTimestamp: item.sourceTimestamp || null,
        status: "todo",
      };
    }),
  );

  return {
    briefSummary: briefSummary.slice(0, 10000),
    keyPoints: deduplicateStrings(keyPoints).slice(0, 20),
    decisions: deduplicateStrings(decisions).slice(0, 20),
    tasks: matchedTasks,
  };
}

module.exports = {
  isGeminiConfigured,
  getGeminiModelName,
  analyzeTranscript,
  matchAttendee,
  splitTranscriptChunks,
  deduplicateTasks,
};
