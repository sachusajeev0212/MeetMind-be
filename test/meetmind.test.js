const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  matchAttendee,
  splitTranscriptChunks,
  deduplicateTasks,
} = require("../src/services/ai");
const { parseVtt, parseTxt } = require("../src/services/transcription");
const { buildAttendeeEmail, tasksForAttendee } = require("../src/services/email");

const ATTENDEES = [
  { name: "Priya Nair", email: "priya@example.com" },
  { name: "Arjun Menon", email: "arjun@example.com" },
  { name: "Meera Thomas", email: "meera@example.com" },
];

test("matchAttendee matches exact name, email, and unambiguous first name", () => {
  assert.deepEqual(matchAttendee("priya nair", ATTENDEES), {
    assigneeName: "Priya Nair",
    assigneeEmail: "priya@example.com",
  });
  assert.deepEqual(matchAttendee("ARJUN@EXAMPLE.COM", ATTENDEES), {
    assigneeName: "Arjun Menon",
    assigneeEmail: "arjun@example.com",
  });
  assert.deepEqual(matchAttendee("Meera", ATTENDEES), {
    assigneeName: "Meera Thomas",
    assigneeEmail: "meera@example.com",
  });
  assert.deepEqual(matchAttendee("Unknown Person", ATTENDEES), {
    assigneeName: "unassigned",
    assigneeEmail: null,
  });
  assert.deepEqual(matchAttendee(null, ATTENDEES), {
    assigneeName: "unassigned",
    assigneeEmail: null,
  });
});

test("matchAttendee refuses to guess when two attendees share a first name", () => {
  const ambiguous = [
    { name: "Sam Patel", email: "sam.patel@example.com" },
    { name: "Sam Lee", email: "sam.lee@example.com" },
  ];
  assert.deepEqual(matchAttendee("Sam", ambiguous), {
    assigneeName: "unassigned",
    assigneeEmail: null,
  });
});

test("splitTranscriptChunks splits long text with overlap", () => {
  const text = `${"This is a meeting sentence discussing launch milestones.\n".repeat(120)}`;
  const chunks = splitTranscriptChunks(text, 500, 50);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 500));
});

test("deduplicateTasks merges near-duplicate tasks and preserves metadata", () => {
  const tasks = [
    {
      text: "Update the onboarding copy and send Figma link",
      assigneeName: "unassigned",
      assigneeEmail: null,
      due: null,
      sourceTimestamp: "00:38",
      status: "todo",
    },
    {
      text: "Update the onboarding copy and send the Figma link",
      assigneeName: "Priya Nair",
      assigneeEmail: "priya@example.com",
      due: "Wednesday",
      sourceTimestamp: null,
      status: "todo",
    },
    {
      text: "Fix login timeout bug on slow connections",
      assigneeName: "Arjun Menon",
      assigneeEmail: "arjun@example.com",
      due: "April 15",
      sourceTimestamp: "00:56",
      status: "todo",
    },
  ];
  const merged = deduplicateTasks(tasks);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].assigneeEmail, "priya@example.com");
  assert.equal(merged[0].due, "Wednesday");
  assert.equal(merged[0].sourceTimestamp, "00:38");
});

test("parseVtt preserves timestamps and extracts spoken text cleanly", () => {
  const vttPath = path.join(__dirname, "fixtures", "sample-meeting.vtt");
  const content = fs.readFileSync(vttPath, "utf8");
  const parsed = parseVtt(content);
  assert.ok(parsed.segments.length >= 5);
  assert.ok(parsed.transcript.includes("[00:38]"));
  assert.ok(parsed.transcript.includes("Priya Nair"));
});

test("parseTxt trims CRLF and builds segments", () => {
  const parsed = parseTxt("Line one.\r\n\r\nLine two.");
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.transcript, "Line one.\n\nLine two.");
});

test("buildAttendeeEmail renders personalized MeetMind AI emails and no-task message", () => {
  const meeting = {
    title: "Q2 Mobile Launch Sync",
    date: new Date("2026-04-10T10:00:00Z"),
    platform: "Google Meet",
    briefSummary: "Team aligned on the April 18 beta launch date.",
    keyPoints: ["QA needs two extra days on Android"],
    decisions: ["Beta moves to April 18"],
  };
  const allTasks = [
    {
      text: "Update onboarding copy",
      assigneeName: "Priya Nair",
      assigneeEmail: "priya@example.com",
      due: "Wednesday",
      sourceTimestamp: "00:38",
    },
  ];

  const priyaEmail = buildAttendeeEmail({
    meeting,
    recipientName: "Priya Nair",
    recipientEmail: "priya@example.com",
    tasks: tasksForAttendee(allTasks, "priya@example.com"),
  });
  assert.ok(priyaEmail.subject.includes("MeetMind AI"));
  assert.ok(priyaEmail.html.includes("Update onboarding copy"));
  assert.ok(priyaEmail.html.includes("AI-summarised"));

  const meeraEmail = buildAttendeeEmail({
    meeting,
    recipientName: "Meera Thomas",
    recipientEmail: "meera@example.com",
    tasks: tasksForAttendee(allTasks, "meera@example.com"),
  });
  assert.ok(!meeraEmail.html.includes("Update onboarding copy"));
  assert.ok(meeraEmail.html.includes("No tasks assigned to you"));
});
