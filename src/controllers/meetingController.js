const mongoose = require("mongoose");
const mammoth = require("mammoth");
const Meeting = require("../models/Meeting");
const Task = require("../models/Task");
const Workspace = require("../models/Workspace");
const { summarizeLocally } = require("../services/localSummary");
const { parseVtt, parseTxt } = require("../services/transcription");
const {
  enqueueRecordingProcessing,
  enqueueTranscriptAnalysis,
  isMeetingProcessing,
} = require("../services/meetingProcessor");
const {
  isSmtpConfigured,
  buildAttendeeEmail,
  tasksForAttendee,
  sendMeetingEmails,
  sendTestEmail,
} = require("../services/email");

const VALID_PLATFORMS = ["Zoom", "Microsoft Teams", "Google Meet", "In-person", "Other"];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

function isWorkspaceManager(workspace, user) {
  if (!workspace) return false;
  return (
    user.role === "Admin" ||
    workspace.members.some((member) => member.user.equals(user.id) && member.role === "Manager")
  );
}

function isMeetingOwner(meeting, user) {
  const ownerId = meeting.owner || meeting.createdBy;
  return Boolean(ownerId && ownerId.equals(user.id));
}

function isMeetingAttendee(meeting, user) {
  const email = (user.email || "").trim().toLowerCase();
  if (!email) return false;
  return Array.isArray(meeting.attendees) && meeting.attendees.some(
    (person) => (person.email || "").trim().toLowerCase() === email,
  );
}

function canManageMeeting(meeting, user) {
  if (user.role === "Admin") return true;
  if (user.role === "Member") return false;
  if (isMeetingOwner(meeting, user)) return true;
  if (meeting.workspace && isWorkspaceManager(meeting.workspace, user)) return true;
  return false;
}

function sanitizeAttendees(rawAttendees) {
  if (rawAttendees === undefined) return { attendees: [] };
  if (!Array.isArray(rawAttendees)) {
    return { error: "Attendees must be an array of { name, email } objects." };
  }
  const seen = new Set();
  const attendees = [];
  for (const entry of rawAttendees) {
    if (!entry || typeof entry !== "object") continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const email = typeof entry.email === "string" ? entry.email.trim().toLowerCase() : "";
    if (!name && !email) continue;
    if (!name || name.length > 120) {
      return { error: "Each attendee must have a valid name." };
    }
    if (!EMAIL_REGEX.test(email) || email.length > 254) {
      return { error: `Invalid email address for attendee "${name}": ${email || "(empty)"}` };
    }
    if (seen.has(email)) continue;
    seen.add(email);
    attendees.push({ name, email });
  }
  return { attendees };
}

function parseValidDate(raw) {
  if (raw === null || raw === undefined || raw === "") return { value: null };
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { error: "Enter a valid meeting date." };
  }
  return { value: parsed };
}

async function findAccessibleMeeting(meetingId, user) {
  if (!isValidObjectId(meetingId)) {
    return { error: { status: 400, message: "Invalid meeting ID." } };
  }
  const meeting = await Meeting.findById(meetingId).populate("workspace");
  if (!meeting) {
    return { error: { status: 404, message: "Meeting not found." } };
  }
  const isOwner = isMeetingOwner(meeting, user);
  const isAttendee = isMeetingAttendee(meeting, user);
  const isWorkspaceMember = Boolean(
    meeting.workspace && meeting.workspace.members.some((member) => member.user.equals(user.id)),
  );
  if (!isOwner && !isAttendee && !isWorkspaceMember && user.role !== "Admin") {
    return { error: { status: 403, message: "You do not have access to this meeting." } };
  }
  return { meeting };
}

function formatMeetingResponse(meeting, taskStats = null) {
  const obj = meeting.toObject ? meeting.toObject({ virtuals: true }) : { ...meeting };
  obj.id = String(obj._id || obj.id);
  obj.date = obj.date || obj.startsAt || null;
  obj.briefSummary = obj.briefSummary || obj.summary || "";
  obj.transcript = obj.transcript || obj.transcriptText || "";
  if (taskStats) {
    obj.taskCount = taskStats.total;
    obj.unassignedTaskCount = taskStats.unassigned;
    obj.openTaskCount = taskStats.open;
  }
  return obj;
}

function isTaskUnassigned(task) {
  return (
    !task.assigneeEmail ||
    !task.assigneeName ||
    task.assigneeName.trim().toLowerCase() === "unassigned"
  );
}

async function listMeetings(req, res) {
  const query = {};
  const ownerScope = [
    { owner: req.user.id },
    { createdBy: req.user.id },
  ];

  if (req.user.role !== "Admin") {
    const memberships = await Workspace.find({ "members.user": req.user.id }).select("_id");
    const allowedWorkspaceIds = memberships.map((ws) => ws._id);
    const userEmail = (req.user.email || "").trim().toLowerCase();
    const attendeeClause = userEmail ? [{ "attendees.email": userEmail }] : [];
    const baseClauses = req.user.role === "Member"
      ? [...attendeeClause, ...ownerScope]
      : [...ownerScope, ...attendeeClause];
    if (req.query.workspaceId) {
      if (!allowedWorkspaceIds.some((id) => String(id) === String(req.query.workspaceId))) {
        return res.json({ meetings: [] });
      }
      query.workspace = req.query.workspaceId;
    } else if (allowedWorkspaceIds.length) {
      query.$or = [...baseClauses, { workspace: { $in: allowedWorkspaceIds } }];
    } else {
      query.$or = baseClauses;
    }
  } else if (req.query.workspaceId) {
    query.workspace = req.query.workspaceId;
  }

  const statusFilter = typeof req.query.status === "string" ? req.query.status.trim() : "";
  if (statusFilter && Meeting.STATUSES.includes(statusFilter)) {
    query.status = statusFilter;
  }

  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  if (search) {
    query.title = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  }

  const meetings = await Meeting.find(query)
    .select(
      "title owner workspace createdBy date startsAt platform attendees status briefSummary summary errorMessage processingStage sourceFileName sendLog createdAt updatedAt",
    )
    .populate("workspace", "name")
    .populate("owner", "name email")
    .populate("createdBy", "name email")
    .sort({ date: -1, startsAt: -1, createdAt: -1 });

  const meetingIds = meetings.map((m) => m._id);
  const taskCounts = await Task.aggregate([
    { $match: { meeting: { $in: meetingIds } } },
    {
      $group: {
        _id: "$meeting",
        total: { $sum: 1 },
        open: {
          $sum: {
            $cond: [{ $in: ["$status", ["done", "Done"]] }, 0, 1],
          },
        },
        unassigned: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $eq: ["$assigneeEmail", null] },
                  { $eq: ["$assigneeEmail", ""] },
                  { $eq: [{ $toLower: { $ifNull: ["$assigneeName", ""] } }, "unassigned"] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);

  const statsMap = new Map(taskCounts.map((row) => [String(row._id), row]));
  return res.json({
    meetings: meetings.map((meeting) =>
      formatMeetingResponse(
        meeting,
        statsMap.get(String(meeting._id)) || { total: 0, open: 0, unassigned: 0 },
      ),
    ),
  });
}

async function createMeeting(req, res) {
  const {
    title,
    date,
    startsAt,
    platform = "Other",
    agenda = "",
    attendees,
    workspaceId,
  } = req.body;

  if (typeof title !== "string" || !title.trim() || title.trim().length > 160) {
    return res.status(400).json({ message: "Enter a meeting title (1–160 characters)." });
  }
  if (platform !== undefined && !VALID_PLATFORMS.includes(platform)) {
    return res.status(400).json({ message: "Choose a supported meeting platform." });
  }
  if (agenda !== undefined && (typeof agenda !== "string" || agenda.length > 5000)) {
    return res.status(400).json({ message: "Meeting agenda must be 5,000 characters or fewer." });
  }

  const parsedDate = parseValidDate(date !== undefined ? date : startsAt);
  if (parsedDate.error) {
    return res.status(400).json({ message: parsedDate.error });
  }

  const sanitized = sanitizeAttendees(attendees);
  if (sanitized.error) {
    return res.status(400).json({ message: sanitized.error });
  }

  let workspace = null;
  if (workspaceId) {
    if (!isValidObjectId(workspaceId)) {
      return res.status(400).json({ message: "Invalid workspace ID." });
    }
    workspace = await Workspace.findById(workspaceId);
    if (!workspace) {
      return res.status(404).json({ message: "Workspace not found." });
    }
    if (!isWorkspaceManager(workspace, req.user)) {
      return res.status(403).json({ message: "Only workspace managers can add meetings to this workspace." });
    }
  }

  const meeting = await Meeting.create({
    owner: req.user.id,
    createdBy: req.user.id,
    title: title.trim(),
    date: parsedDate.value,
    startsAt: parsedDate.value,
    workspace: workspace ? workspace._id : null,
    platform: VALID_PLATFORMS.includes(platform) ? platform : "Other",
    agenda: typeof agenda === "string" ? agenda.trim() : "",
    attendees: sanitized.attendees,
    status: "scheduled",
  });

  if (workspace) {
    await meeting.populate("workspace", "name");
  }
  await meeting.populate("owner", "name email");

  return res.status(201).json({
    meeting: formatMeetingResponse(meeting, { total: 0, open: 0, unassigned: 0 }),
  });
}

async function getMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  await result.meeting.populate([
    { path: "createdBy", select: "name email" },
    { path: "owner", select: "name email" },
  ]);
  const allTasks = await Task.find({ meeting: result.meeting._id }).sort({ createdAt: 1 });
  const userEmail = (req.user.email || "").trim().toLowerCase();
  const tasks =
    req.user.role === "Member"
      ? allTasks.filter(
          (t) =>
            (t.assigneeEmail && t.assigneeEmail.toLowerCase() === userEmail) ||
            (t.owner && t.owner.equals(req.user.id)),
        )
      : allTasks;
  const unassigned = tasks.filter(isTaskUnassigned).length;
  const open = tasks.filter((t) => t.status !== "done" && t.status !== "Done").length;

  return res.json({
    meeting: formatMeetingResponse(result.meeting, {
      total: tasks.length,
      open,
      unassigned,
    }),
    tasks,
  });
}

async function updateMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can edit this meeting." });
  }

  const { title, date, startsAt, platform, agenda, attendees } = req.body;

  if (title !== undefined) {
    if (typeof title !== "string" || !title.trim() || title.trim().length > 160) {
      return res.status(400).json({ message: "Enter a valid meeting title." });
    }
    meeting.title = title.trim();
  }
  if (date !== undefined || startsAt !== undefined) {
    const parsedDate = parseValidDate(date !== undefined ? date : startsAt);
    if (parsedDate.error) {
      return res.status(400).json({ message: parsedDate.error });
    }
    meeting.date = parsedDate.value;
    meeting.startsAt = parsedDate.value;
  }
  if (platform !== undefined) {
    if (!VALID_PLATFORMS.includes(platform)) {
      return res.status(400).json({ message: "Choose a supported meeting platform." });
    }
    meeting.platform = platform;
  }
  if (agenda !== undefined) {
    if (typeof agenda !== "string" || agenda.length > 5000) {
      return res.status(400).json({ message: "Meeting agenda must be 5,000 characters or fewer." });
    }
    meeting.agenda = agenda.trim();
  }
  if (attendees !== undefined) {
    const sanitized = sanitizeAttendees(attendees);
    if (sanitized.error) {
      return res.status(400).json({ message: sanitized.error });
    }
    meeting.attendees = sanitized.attendees;
  }

  await meeting.save();
  return res.json({ meeting: formatMeetingResponse(meeting) });
}

async function deleteMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can delete this meeting." });
  }

  await Promise.all([
    Task.deleteMany({ meeting: meeting._id }),
    meeting.deleteOne(),
  ]);
  return res.status(204).end();
}

async function uploadRecording(req, res) {
  const fsp = require("node:fs/promises");
  const cleanup = () => {
    if (req.file?.path) {
      fsp.unlink(req.file.path).catch(() => {});
    }
  };

  if (!req.file) {
    return res.status(400).json({
      message: "Attach a video, audio, .vtt, or .txt file to process.",
    });
  }

  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    cleanup();
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    cleanup();
    return res.status(403).json({ message: "Only the meeting host can upload recordings." });
  }

  if (isMeetingProcessing(meeting.id)) {
    cleanup();
    return res.status(409).json({ message: "This meeting is already being processed." });
  }

  meeting.status = "processing";
  meeting.processingStage = "queued";
  meeting.errorMessage = "";
  meeting.sourceFileName = req.file.originalname;
  await meeting.save();

  enqueueRecordingProcessing({
    meetingId: meeting.id,
    filePath: req.file.path,
    originalName: req.file.originalname,
  });

  return res.status(202).json({
    meeting: formatMeetingResponse(meeting),
    message: "Upload received. Processing has started in the background.",
  });
}

async function updateSummary(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can edit the summary." });
  }

  const { briefSummary, keyPoints, decisions } = req.body;
  if (briefSummary !== undefined) {
    if (typeof briefSummary !== "string" || briefSummary.length > 10000) {
      return res.status(400).json({ message: "Brief summary must be 10,000 characters or fewer." });
    }
    meeting.briefSummary = briefSummary.trim();
    meeting.summary = briefSummary.trim();
  }
  if (keyPoints !== undefined) {
    if (!Array.isArray(keyPoints)) {
      return res.status(400).json({ message: "Key points must be a list of strings." });
    }
    meeting.keyPoints = keyPoints
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .slice(0, 30);
  }
  if (decisions !== undefined) {
    if (!Array.isArray(decisions)) {
      return res.status(400).json({ message: "Decisions must be a list of strings." });
    }
    meeting.decisions = decisions
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .slice(0, 30);
  }

  await meeting.save();
  return res.json({ meeting: formatMeetingResponse(meeting) });
}

async function approveMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can approve this meeting." });
  }
  if (!(meeting.briefSummary || meeting.summary || "").trim()) {
    return res.status(400).json({ message: "Add a brief summary before approving." });
  }

  meeting.status = "approved";
  meeting.approvedAt = new Date();
  meeting.errorMessage = "";
  await meeting.save();

  const tasks = await Task.find({ meeting: meeting._id }).sort({ createdAt: 1 });
  return res.json({
    meeting: formatMeetingResponse(meeting, {
      total: tasks.length,
      open: tasks.filter((t) => t.status !== "done" && t.status !== "Done").length,
      unassigned: tasks.filter(isTaskUnassigned).length,
    }),
  });
}

async function retryMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can retry processing." });
  }

  const transcript = (
    meeting.transcript ||
    meeting.transcriptText ||
    (meeting.transcriptSegments || []).map((s) => s.text).join("\n")
  ).trim();

  if (!transcript) {
    return res.status(400).json({
      message: "No transcript is saved yet. Re-upload the video, audio, .vtt, or .txt file to retry.",
    });
  }

  if (isMeetingProcessing(meeting.id)) {
    return res.status(409).json({ message: "This meeting is already being processed." });
  }

  meeting.status = "processing";
  meeting.processingStage = "analyzing-ai";
  meeting.errorMessage = "";
  await meeting.save();

  enqueueTranscriptAnalysis(meeting.id);

  return res.status(202).json({
    meeting: formatMeetingResponse(meeting),
    message: "AI analysis restarted in the background.",
  });
}

async function previewMeetingEmails(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can preview attendee emails." });
  }
  const tasks = await Task.find({ meeting: meeting._id }).sort({ createdAt: 1 });
  const unassignedTasks = tasks.filter(isTaskUnassigned);
  const previews = (meeting.attendees || []).map((attendee) => {
    const attendeeTasks = tasksForAttendee(tasks, attendee.email);
    const rendered = buildAttendeeEmail({
      meeting,
      recipientName: attendee.name,
      recipientEmail: attendee.email,
      tasks: attendeeTasks,
    });
    return {
      name: attendee.name,
      email: attendee.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      tasks: attendeeTasks,
    };
  });

  return res.json({
    previews,
    unassignedCount: unassignedTasks.length,
    smtpConfigured: isSmtpConfigured(),
  });
}

async function sendMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can send meeting emails." });
  }

  if (!isSmtpConfigured()) {
    return res.status(503).json({
      message: "Gmail SMTP is not configured. Set SMTP_USER and SMTP_PASS in Final-be/.env.",
    });
  }

  const { confirmUnassigned = false, testToMe = false, retryFailed = false, onlyEmails = null } =
    req.body || {};
  const tasks = await Task.find({ meeting: meeting._id }).sort({ createdAt: 1 });

  if (testToMe) {
    const testResult = await sendTestEmail({ meeting, tasks, user: req.user });
    return res.json({
      testSent: true,
      sentTo: testResult.sentTo,
      sentAt: testResult.sentAt,
      message: `Test email sent to ${testResult.sentTo}.`,
    });
  }

  if (!meeting.attendees?.length) {
    return res.status(400).json({ message: "Add at least one attendee before sending emails." });
  }

  if (meeting.status === "scheduled" || meeting.status === "processing") {
    return res.status(400).json({
      message: "Finish processing and review the meeting summary before sending.",
    });
  }

  const unassignedCount = tasks.filter(isTaskUnassigned).length;
  if (unassignedCount > 0 && !confirmUnassigned && !retryFailed) {
    return res.status(409).json({
      code: "UNASSIGNED_TASKS",
      unassignedCount,
      message: `There ${unassignedCount === 1 ? "is" : "are"} ${unassignedCount} unassigned task${unassignedCount === 1 ? "" : "s"}. Fix assignments or confirm to send anyway.`,
    });
  }

  let targetEmails = onlyEmails;
  if (retryFailed) {
    const latestByEmail = new Map();
    for (const entry of meeting.sendLog || []) {
      latestByEmail.set(entry.email.toLowerCase(), entry.status);
    }
    targetEmails = meeting.attendees
      .filter((a) => latestByEmail.get(a.email.toLowerCase()) === "failed")
      .map((a) => a.email);
    if (!targetEmails.length) {
      return res.status(400).json({ message: "There are no failed recipients to retry." });
    }
  }

  const deliveryResults = await sendMeetingEmails({
    meeting,
    tasks,
    onlyEmails: targetEmails,
  });

  meeting.sendLog = [...(meeting.sendLog || []), ...deliveryResults];

  // Check if all attendees have at least one successful delivery
  const latestStatus = new Map();
  for (const entry of meeting.sendLog) {
    latestStatus.set(entry.email.toLowerCase(), entry.status);
  }
  const sentCount = meeting.attendees.filter(
    (a) => latestStatus.get(a.email.toLowerCase()) === "sent",
  ).length;
  const failedCount = meeting.attendees.filter(
    (a) => latestStatus.get(a.email.toLowerCase()) === "failed",
  ).length;

  if (sentCount > 0) {
    meeting.status = "sent";
    meeting.sentAt = new Date();
  }
  await meeting.save();

  return res.json({
    results: deliveryResults,
    sentCount,
    failedCount,
    meeting: formatMeetingResponse(meeting),
  });
}

// Legacy endpoint: upload transcript (.txt, .vtt, .docx) directly into memory
async function uploadTranscript(req, res) {
  if (!req.file) {
    return res.status(400).json({ message: "Choose a .txt, .vtt, or .docx transcript." });
  }
  const extension = req.file.originalname.toLowerCase().split(".").pop();
  let parsed = { transcript: "", segments: [] };
  if (extension === "docx") {
    const extracted = await mammoth.extractRawText({ buffer: req.file.buffer });
    parsed = parseTxt(extracted.value);
  } else if (extension === "vtt") {
    parsed = parseVtt(req.file.buffer.toString("utf8"));
  } else {
    parsed = parseTxt(req.file.buffer.toString("utf8"));
  }
  if (!parsed.transcript.trim()) {
    return res.status(400).json({ message: "The selected transcript is empty." });
  }

  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  if (!canManageMeeting(result.meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can upload transcripts." });
  }

  result.meeting.transcript = parsed.transcript;
  result.meeting.transcriptText = parsed.transcript;
  if (parsed.segments.length) {
    result.meeting.transcriptSegments = parsed.segments.slice(0, 1000);
  }
  await result.meeting.save();
  return res.json({ meetingId: result.meeting.id, transcriptUploaded: true });
}

// Legacy local summarization endpoint (kept intact for backward compatibility)
async function summarizeMeeting(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  if (!canManageMeeting(result.meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can generate summaries." });
  }

  const transcript = [
    result.meeting.transcript || result.meeting.transcriptText,
    ...result.meeting.transcriptSegments.map((segment) => segment.text),
  ]
    .filter(Boolean)
    .join("\n");
  if (!transcript.trim()) {
    return res.status(400).json({ message: "Add a transcript before generating a summary." });
  }
  if (transcript.length > 50000) {
    return res.status(413).json({
      message: "This transcript is too long for one local summary request (50,000 characters maximum).",
    });
  }

  const summary = await summarizeLocally(transcript);
  result.meeting.summary = summary.summary;
  result.meeting.briefSummary = summary.summary;
  result.meeting.keyPoints = summary.keyPoints;
  result.meeting.actionItems = summary.actionItems;
  if (result.meeting.status === "scheduled") result.meeting.status = "draft";
  await result.meeting.save();
  return res.json({
    meeting: {
      id: result.meeting.id,
      briefSummary: result.meeting.briefSummary,
      summary: result.meeting.summary,
      keyPoints: result.meeting.keyPoints,
      actionItems: result.meeting.actionItems,
      status: result.meeting.status,
    },
  });
}

module.exports = {
  listMeetings,
  createMeeting,
  getMeeting,
  updateMeeting,
  deleteMeeting,
  uploadRecording,
  updateSummary,
  approveMeeting,
  retryMeeting,
  previewMeetingEmails,
  sendMeeting,
  uploadTranscript,
  summarizeMeeting,
  findAccessibleMeeting,
  canManageMeeting,
};
