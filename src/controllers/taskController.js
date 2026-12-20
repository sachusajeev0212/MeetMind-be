const mongoose = require("mongoose");
const Meeting = require("../models/Meeting");
const Task = require("../models/Task");
const Workspace = require("../models/Workspace");
const { findAccessibleMeeting, canManageMeeting } = require("./meetingController");

const PRIORITIES = ["High", "Medium", "Low"];
const ALL_STATUSES = ["todo", "in_review", "done", "To Do", "In Progress", "Review", "Done"];

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

function sanitizeProofLinks(rawLinks) {
  if (rawLinks === undefined) return { links: undefined };
  if (!Array.isArray(rawLinks)) {
    return { error: "Proof links must be a list of URLs." };
  }
  const links = [];
  for (const item of rawLinks.slice(0, 5)) {
    const rawUrl = typeof item === "string" ? item.trim() : String(item?.url || "").trim();
    if (!rawUrl) continue;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { error: `Invalid proof URL: ${rawUrl}. Include https:// or http://.` };
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return { error: `Proof link must start with http:// or https:// (${rawUrl}).` };
    }
    const rawLabel = typeof item === "object" && item?.label
      ? String(item.label).trim().slice(0, 80)
      : parsed.hostname.replace(/^www\./, "");
    links.push({ label: rawLabel, url: parsed.toString().slice(0, 500) });
  }
  return { links };
}

function normalizeStatus(status) {
  if (!status) return "todo";
  if (status === "done" || status === "Done") return "done";
  if (status === "in_review" || status === "Review") return "in_review";
  if (status === "todo" || status === "To Do") return "todo";
  return status;
}

function hasValidProof(task) {
  const hasNote = Boolean((task.completionNote || "").trim().length >= 5);
  const hasLink = Boolean(task.proofLinks && task.proofLinks.length > 0);
  return hasNote || hasLink;
}

function resolveAssigneeFromMeeting(meeting, assigneeEmail, assigneeName) {
  const attendees = meeting?.attendees || [];
  if (assigneeEmail) {
    const lowerEmail = String(assigneeEmail).trim().toLowerCase();
    const found = attendees.find((a) => a.email.toLowerCase() === lowerEmail);
    if (found) {
      return { assigneeName: found.name, assigneeEmail: found.email };
    }
    return {
      assigneeName: (assigneeName || lowerEmail).trim() || "unassigned",
      assigneeEmail: lowerEmail,
    };
  }
  if (assigneeName && assigneeName.trim().toLowerCase() !== "unassigned") {
    const lowerName = assigneeName.trim().toLowerCase();
    const found = attendees.find((a) => a.name.toLowerCase() === lowerName);
    if (found) {
      return { assigneeName: found.name, assigneeEmail: found.email };
    }
    return { assigneeName: assigneeName.trim(), assigneeEmail: null };
  }
  return { assigneeName: "unassigned", assigneeEmail: null };
}

async function getAccessibleMeetingIds(user) {
  const ownerQuery = [{ owner: user.id }, { createdBy: user.id }];
  if (user.role === "Admin") {
    const meetings = await Meeting.find({}).select("_id");
    return meetings.map((m) => m._id);
  }
  const workspaces = await Workspace.find({ "members.user": user.id }).select("_id");
  const workspaceIds = workspaces.map((w) => w._id);
  const userEmail = (user.email || "").trim().toLowerCase();
  const attendeeQuery = userEmail ? [{ "attendees.email": userEmail }] : [];
  const clauses = [...ownerQuery, ...attendeeQuery];
  const query = workspaceIds.length
    ? { $or: [...clauses, { workspace: { $in: workspaceIds } }] }
    : { $or: clauses };
  const meetings = await Meeting.find(query).select("_id");
  return meetings.map((m) => m._id);
}

async function listMeetingTasks(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const userEmail = (req.user.email || "").trim().toLowerCase();
  const query =
    req.user.role === "Member"
      ? {
          meeting: result.meeting._id,
          $or: [
            ...(userEmail ? [{ assigneeEmail: userEmail }] : []),
            { owner: req.user.id },
          ],
        }
      : { meeting: result.meeting._id };
  const tasks = await Task.find(query).sort({ createdAt: 1 });
  return res.json({ tasks });
}

async function createMeetingTask(req, res) {
  const result = await findAccessibleMeeting(req.params.meetingId, req.user);
  if (result.error) {
    return res.status(result.error.status).json({ message: result.error.message });
  }
  const { meeting } = result;
  if (!canManageMeeting(meeting, req.user)) {
    return res.status(403).json({ message: "Only the meeting host can add tasks." });
  }

  const rawText = req.body.text ?? req.body.name;
  if (typeof rawText !== "string" || !rawText.trim() || rawText.trim().length > 500) {
    return res.status(400).json({ message: "Enter a task description (1–500 characters)." });
  }

  const status = req.body.status && ALL_STATUSES.includes(req.body.status)
    ? normalizeStatus(req.body.status)
    : "todo";
  const assignee = resolveAssigneeFromMeeting(
    meeting,
    req.body.assigneeEmail,
    req.body.assigneeName,
  );
  const due = typeof req.body.due === "string" && req.body.due.trim()
    ? req.body.due.trim().slice(0, 100)
    : null;
  const sourceTimestamp = typeof req.body.sourceTimestamp === "string" && req.body.sourceTimestamp.trim()
    ? req.body.sourceTimestamp.trim().slice(0, 40)
    : null;

  const priority = req.body.priority && PRIORITIES.includes(req.body.priority)
    ? req.body.priority
    : "Medium";

  const task = await Task.create({
    meeting: meeting._id,
    host: meeting.owner || meeting.createdBy || req.user.id,
    workspace: meeting.workspace || null,
    createdBy: req.user.id,
    text: rawText.trim(),
    name: rawText.trim(),
    assigneeName: assignee.assigneeName,
    assigneeEmail: assignee.assigneeEmail,
    due,
    sourceTimestamp,
    priority,
    status,
  });

  await task.populate("meeting", "title date startsAt status attendees");
  return res.status(201).json({ task });
}

async function listTasks(req, res) {
  const meetingIds = await getAccessibleMeetingIds(req.user);
  const userEmail = (req.user.email || "").trim().toLowerCase();

  let query;
  if (req.user.role === "Admin") {
    query = {};
  } else if (req.user.role === "Member") {
    query = {
      $or: [
        ...(userEmail ? [{ assigneeEmail: userEmail }] : []),
        { owner: req.user.id },
      ],
    };
  } else {
    query = {
      $or: [
        { host: req.user.id },
        { createdBy: req.user.id },
        { owner: req.user.id },
        ...(meetingIds.length ? [{ meeting: { $in: meetingIds } }] : []),
      ],
    };
  }

  if (req.query.meetingId) {
    if (!isValidObjectId(req.query.meetingId)) {
      return res.json({ tasks: [] });
    }
    if (!meetingIds.some((id) => String(id) === String(req.query.meetingId))) {
      return res.json({ tasks: [] });
    }
    query.$and = [...(query.$and || []), { meeting: req.query.meetingId }];
  }

  if (req.query.status) {
    const s = String(req.query.status).trim().toLowerCase();
    if (s === "todo") query.status = { $in: ["todo", "To Do", "In Progress"] };
    else if (s === "in_review") query.status = { $in: ["in_review", "Review"] };
    else if (s === "done") query.status = { $in: ["done", "Done"] };
    else if (ALL_STATUSES.includes(req.query.status)) query.status = req.query.status;
  }

  if (req.query.assignee) {
    const a = String(req.query.assignee).trim().toLowerCase();
    if (a === "unassigned") {
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { assigneeEmail: null },
            { assigneeEmail: "" },
            { assigneeName: { $regex: /^unassigned$/i } },
          ],
        },
      ];
    } else {
      const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { assigneeEmail: a },
            { assigneeName: { $regex: escaped, $options: "i" } },
          ],
        },
      ];
    }
  }

  if (req.query.search) {
    const escaped = String(req.query.search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query.$and = [
      ...(query.$and || []),
      {
        $or: [
          { text: { $regex: escaped, $options: "i" } },
          { name: { $regex: escaped, $options: "i" } },
          { assigneeName: { $regex: escaped, $options: "i" } },
        ],
      },
    ];
  }

  const tasks = await Task.find(query)
    .populate("meeting", "title date startsAt status attendees")
    .populate("owner", "name email")
    .populate("submittedBy", "name email")
    .populate("reviewedBy", "name email")
    .populate("completedBy", "name email")
    .populate("workspace", "name")
    .sort({ createdAt: -1 });

  return res.json({ tasks });
}

async function createTask(req, res) {
  // If meetingId is provided without workspaceId, use the meeting task creator
  if (req.body.meetingId && !req.body.workspaceId) {
    req.params.meetingId = req.body.meetingId;
    return createMeetingTask(req, res);
  }

  // Legacy workspace task creation flow
  const {
    name,
    text,
    workspaceId,
    ownerId,
    meetingId,
    dueDate,
    due,
    priority = "Medium",
    status = "todo",
  } = req.body;
  const taskLabel = typeof text === "string" && text.trim() ? text.trim() : name;

  if (
    typeof taskLabel !== "string" ||
    !taskLabel.trim() ||
    taskLabel.trim().length > 500 ||
    !PRIORITIES.includes(priority) ||
    !ALL_STATUSES.includes(status)
  ) {
    return res.status(400).json({ message: "Enter valid task details." });
  }

  let workspace = null;
  let owner = null;
  if (workspaceId) {
    workspace = await Workspace.findById(workspaceId);
    if (!workspace) {
      return res.status(404).json({ message: "Workspace not found." });
    }
    const isMember = workspace.members.some((m) => m.user.equals(req.user.id));
    if (req.user.role !== "Admin" && !isMember) {
      return res.status(403).json({ message: "You do not have access to this workspace." });
    }
    owner = req.user.role === "Member" ? req.user.id : ownerId || null;
  }

  const task = await Task.create({
    text: taskLabel.trim(),
    name: taskLabel.trim(),
    host: req.user.id,
    workspace: workspace ? workspace._id : null,
    owner,
    meeting: meetingId && isValidObjectId(meetingId) ? meetingId : null,
    createdBy: req.user.id,
    due: typeof due === "string" ? due.trim() || null : dueDate || null,
    dueDate: dueDate || null,
    priority,
    status: normalizeStatus(status),
    assigneeName: req.body.assigneeName || "unassigned",
    assigneeEmail: req.body.assigneeEmail || null,
  });

  await task.populate([
    { path: "owner", select: "name email" },
    { path: "workspace", select: "name" },
    { path: "meeting", select: "title date startsAt status attendees" },
  ]);
  return res.status(201).json({ task });
}

async function updateTask(req, res) {
  if (!Object.keys(req.body || {}).length) {
    return res.status(400).json({ message: "Provide at least one task field to update." });
  }
  if (!isValidObjectId(req.params.taskId)) {
    return res.status(400).json({ message: "Invalid task ID." });
  }

  const task = await Task.findById(req.params.taskId).populate("meeting");
  if (!task) {
    return res.status(404).json({ message: "Task not found." });
  }

  const userEmail = (req.user.email || "").trim().toLowerCase();
  const isAssignedMember =
    req.user.role === "Member" &&
    ((task.assigneeEmail && task.assigneeEmail.toLowerCase() === userEmail) ||
      (task.owner && task.owner.equals(req.user.id)));

  const isHost =
    req.user.role === "Admin" ||
    (req.user.role === "Manager" &&
      ((task.host && task.host.equals(req.user.id)) ||
        (task.createdBy && task.createdBy.equals(req.user.id)) ||
        (task.meeting && canManageMeeting(task.meeting, req.user))));

  if (!isHost && !isAssignedMember) {
    return res.status(403).json({ message: "You cannot update this task." });
  }
  const memberAllowedKeys = ["status", "completionNote", "proofLinks"];
  if (!isHost && Object.keys(req.body).some((key) => !memberAllowedKeys.includes(key))) {
    return res.status(403).json({
      message: "Members can only mark tasks completed and submit proof links or notes.",
    });
  }

  const {
    text,
    name,
    assigneeName,
    assigneeEmail,
    due,
    dueDate,
    sourceTimestamp,
    priority,
    status,
    completionNote,
    proofLinks,
    reviewNote,
  } = req.body;

  if (text !== undefined || name !== undefined) {
    const value = text !== undefined ? text : name;
    if (typeof value !== "string" || !value.trim() || value.trim().length > 500) {
      return res.status(400).json({ message: "Enter a valid task description." });
    }
    task.text = value.trim();
    task.name = value.trim();
  }

  if (assigneeEmail !== undefined || assigneeName !== undefined) {
    const resolved = resolveAssigneeFromMeeting(
      task.meeting,
      assigneeEmail !== undefined ? assigneeEmail : task.assigneeEmail,
      assigneeName !== undefined ? assigneeName : task.assigneeName,
    );
    task.assigneeName = resolved.assigneeName;
    task.assigneeEmail = resolved.assigneeEmail;
  }

  if (due !== undefined) {
    task.due = due === null || due === "" ? null : String(due).trim().slice(0, 100);
  }
  if (dueDate !== undefined) {
    task.dueDate = dueDate || null;
  }
  if (sourceTimestamp !== undefined) {
    task.sourceTimestamp =
      sourceTimestamp === null || sourceTimestamp === ""
        ? null
        : String(sourceTimestamp).trim().slice(0, 40);
  }
  if (priority !== undefined) {
    if (!PRIORITIES.includes(priority)) {
      return res.status(400).json({ message: "Choose a valid task priority." });
    }
    task.priority = priority;
  }
  if (completionNote !== undefined) {
    if (typeof completionNote !== "string" || completionNote.length > 1000) {
      return res.status(400).json({ message: "Completion note must be 1,000 characters or fewer." });
    }
    task.completionNote = completionNote.trim();
  }
  if (proofLinks !== undefined) {
    const sanitizedLinks = sanitizeProofLinks(proofLinks);
    if (sanitizedLinks.error) {
      return res.status(400).json({ message: sanitizedLinks.error });
    }
    task.proofLinks = sanitizedLinks.links;
  }
  if (reviewNote !== undefined) {
    if (!isHost) {
      return res.status(403).json({ message: "Only managers or admins can add review feedback." });
    }
    if (typeof reviewNote !== "string" || reviewNote.length > 500) {
      return res.status(400).json({ message: "Review note must be 500 characters or fewer." });
    }
    task.reviewNote = reviewNote.trim();
  }
  if (status !== undefined) {
    if (!ALL_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Choose a valid task status." });
    }
    const nextStatus = normalizeStatus(status);
    const currentStatus = normalizeStatus(task.status);

    // Members cannot mark tasks as done directly or modify approved tasks
    if (!isHost && nextStatus === "done") {
      return res.status(403).json({
        message: "Only the manager or admin can approve and mark a task as done. Submit proof for review instead.",
      });
    }
    if (!isHost && currentStatus === "done") {
      return res.status(403).json({
        message: "This task is already approved and completed. Ask a manager or admin to reopen it.",
      });
    }

    if (nextStatus === "in_review") {
      if (!hasValidProof(task)) {
        return res.status(400).json({
          message: "Add a proof link (e.g., GitHub/Drive/Figma URL) or a short completion note before submitting for review.",
        });
      }
      task.submittedAt = new Date();
      task.submittedBy = req.user.id;
      task.reviewNote = "";
    } else if (nextStatus === "done") {
      if (!hasValidProof(task)) {
        return res.status(400).json({
          message: "Add a proof link or a short completion note before marking this task completed.",
        });
      }
      task.completedAt = new Date();
      task.completedBy = req.user.id;
      task.reviewedAt = new Date();
      task.reviewedBy = req.user.id;
      task.reviewNote = "";
    } else {
      task.completedAt = null;
      task.completedBy = null;
      if (isHost && currentStatus === "in_review") {
        task.reviewedAt = new Date();
        task.reviewedBy = req.user.id;
      }
    }
    task.status = nextStatus;
  } else if (!isHost && normalizeStatus(task.status) === "done") {
    return res.status(403).json({
      message: "This task is already approved and completed.",
    });
  }

  await task.save();
  await task.populate([
    { path: "owner", select: "name email" },
    { path: "submittedBy", select: "name email" },
    { path: "reviewedBy", select: "name email" },
    { path: "completedBy", select: "name email" },
    { path: "meeting", select: "title date startsAt status attendees" },
  ]);
  return res.json({ task });
}

async function deleteTask(req, res) {
  if (!isValidObjectId(req.params.taskId)) {
    return res.status(400).json({ message: "Invalid task ID." });
  }
  const task = await Task.findById(req.params.taskId).populate("meeting");
  if (!task) {
    return res.status(404).json({ message: "Task not found." });
  }

  const isHost =
    (task.host && task.host.equals(req.user.id)) ||
    (task.createdBy && task.createdBy.equals(req.user.id)) ||
    (task.meeting && canManageMeeting(task.meeting, req.user)) ||
    req.user.role === "Admin";

  if (!isHost) {
    return res.status(403).json({ message: "You do not have permission to delete this task." });
  }
  await task.deleteOne();
  return res.status(204).end();
}

module.exports = {
  listMeetingTasks,
  createMeetingTask,
  listTasks,
  createTask,
  updateTask,
  deleteTask,
};
