const fsp = require("node:fs/promises");
const path = require("node:path");
const Meeting = require("../models/Meeting");
const Task = require("../models/Task");
const { parseTxt, parseVtt, transcribeMediaFile } = require("./transcription");
const { analyzeTranscript } = require("./ai");

const activeJobs = new Set();

function isMeetingProcessing(meetingId) {
  return activeJobs.has(String(meetingId));
}

async function setStage(meetingId, stage) {
  await Meeting.updateOne(
    { _id: meetingId },
    { $set: { processingStage: stage } },
  ).catch(() => {});
}

async function saveAiResult(meeting, result) {
  meeting.briefSummary = result.briefSummary;
  meeting.summary = result.briefSummary;
  meeting.keyPoints = result.keyPoints;
  meeting.decisions = result.decisions;
  meeting.actionItems = result.tasks.map((task) => ({
    text: task.text,
    assignee: task.assigneeName === "unassigned" ? "" : task.assigneeName,
    dueDate: null,
  }));
  meeting.status = "draft";
  meeting.errorMessage = "";
  meeting.processingStage = "";
  await meeting.save();

  // Replace previous AI-generated tasks for this meeting
  await Task.deleteMany({ meeting: meeting._id });
  if (result.tasks.length) {
    await Task.insertMany(
      result.tasks.map((task) => ({
        meeting: meeting._id,
        host: meeting.owner || meeting.createdBy,
        workspace: meeting.workspace || null,
        createdBy: meeting.owner || meeting.createdBy,
        name: task.text,
        text: task.text,
        assigneeName: task.assigneeName || "unassigned",
        assigneeEmail: task.assigneeEmail || null,
        due: task.due || null,
        sourceTimestamp: task.sourceTimestamp || null,
        status: "todo",
      })),
    );
  }
}

async function processUploadedRecording({ meetingId, filePath, originalName }) {
  const key = String(meetingId);
  if (activeJobs.has(key)) return;
  activeJobs.add(key);

  try {
    const meeting = await Meeting.findById(meetingId);
    if (!meeting) return;

    const ext = path.extname(originalName || filePath || "").toLowerCase();
    let parsed;

    if (ext === ".vtt") {
      await setStage(meetingId, "parsing-transcript");
      const content = await fsp.readFile(filePath, "utf8");
      parsed = parseVtt(content);
    } else if (ext === ".txt") {
      await setStage(meetingId, "parsing-transcript");
      const content = await fsp.readFile(filePath, "utf8");
      parsed = parseTxt(content);
    } else {
      parsed = await transcribeMediaFile(filePath, {
        onStage: (stage) => setStage(meetingId, stage),
      });
    }

    if (!parsed.transcript || !parsed.transcript.trim()) {
      throw new Error("The uploaded file produced an empty transcript.");
    }

    meeting.transcript = parsed.transcript;
    meeting.transcriptText = parsed.transcript;
    if (parsed.segments?.length) {
      meeting.transcriptSegments = parsed.segments.slice(0, 1000);
    }
    meeting.sourceFileName = originalName || "";
    meeting.processingStage = "analyzing-ai";
    await meeting.save();

    const aiResult = await analyzeTranscript(meeting.transcript, meeting.attendees);
    await saveAiResult(meeting, aiResult);
  } catch (error) {
    console.error(`Processing failed for meeting ${meetingId}:`, error);
    await Meeting.updateOne(
      { _id: meetingId },
      {
        $set: {
          status: "failed",
          processingStage: "",
          errorMessage: String(error?.message || "Processing failed.").slice(0, 1000),
        },
      },
    ).catch(() => {});
  } finally {
    activeJobs.delete(key);
    if (filePath) {
      await fsp.unlink(filePath).catch(() => {});
    }
  }
}

async function processExistingTranscript(meetingId) {
  const key = String(meetingId);
  if (activeJobs.has(key)) return;
  activeJobs.add(key);

  try {
    const meeting = await Meeting.findById(meetingId);
    if (!meeting) return;

    const transcript = (
      meeting.transcript ||
      meeting.transcriptText ||
      (meeting.transcriptSegments || []).map((s) => s.text).join("\n")
    ).trim();

    if (!transcript) {
      throw new Error("No transcript is available yet. Upload a recording or transcript first.");
    }

    meeting.transcript = transcript;
    meeting.transcriptText = transcript;
    meeting.processingStage = "analyzing-ai";
    meeting.errorMessage = "";
    await meeting.save();

    const aiResult = await analyzeTranscript(transcript, meeting.attendees);
    await saveAiResult(meeting, aiResult);
  } catch (error) {
    console.error(`AI retry/regenerate failed for meeting ${meetingId}:`, error);
    await Meeting.updateOne(
      { _id: meetingId },
      {
        $set: {
          status: "failed",
          processingStage: "",
          errorMessage: String(error?.message || "AI analysis failed.").slice(0, 1000),
        },
      },
    ).catch(() => {});
  } finally {
    activeJobs.delete(key);
  }
}

function enqueueRecordingProcessing(args) {
  setImmediate(() => {
    processUploadedRecording(args).catch((err) => {
      console.error("Unhandled recording processing error:", err);
    });
  });
}

function enqueueTranscriptAnalysis(meetingId) {
  setImmediate(() => {
    processExistingTranscript(meetingId).catch((err) => {
      console.error("Unhandled transcript analysis error:", err);
    });
  });
}

module.exports = {
  isMeetingProcessing,
  enqueueRecordingProcessing,
  enqueueTranscriptAnalysis,
  processUploadedRecording,
  processExistingTranscript,
};
