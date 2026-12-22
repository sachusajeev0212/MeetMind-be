const Meeting = require("../models/Meeting");
const Task = require("../models/Task");
const User = require("../models/User");
const Workspace = require("../models/Workspace");
const { isGeminiConfigured, getGeminiModelName } = require("../services/ai");
const { isSmtpConfigured } = require("../services/email");
const { isGroqConfigured, getGroqWhisperModel } = require("../services/transcription");

function maskEmail(email) {
  if (!email || !email.includes("@")) return "";
  const [local, domain] = email.split("@");
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

async function buildMeetingScope(user) {
  if (user.role === "Admin") return {};
  const workspaces = await Workspace.find({ "members.user": user.id }).select("_id");
  const workspaceIds = workspaces.map((w) => w._id);
  const userEmail = (user.email || "").trim().toLowerCase();
  const attendeeClauses = userEmail ? [{ "attendees.email": userEmail }] : [];
  const ownerClauses = [{ owner: user.id }, { createdBy: user.id }];
  const baseClauses = [...ownerClauses, ...attendeeClauses];
  return workspaceIds.length
    ? { $or: [...baseClauses, { workspace: { $in: workspaceIds } }] }
    : { $or: baseClauses };
}

async function getStats(req, res) {
  const meetingQuery = await buildMeetingScope(req.user);
  const meetings = await Meeting.find(meetingQuery).select("_id status");
  const meetingIds = meetings.map((m) => m._id);
  const userEmail = (req.user.email || "").trim().toLowerCase();

  let taskQuery;
  if (req.user.role === "Admin") {
    taskQuery = {};
  } else if (req.user.role === "Member") {
    taskQuery = {
      $or: [
        ...(userEmail ? [{ assigneeEmail: userEmail }] : []),
        { owner: req.user.id },
      ],
    };
  } else {
    taskQuery = meetingIds.length
      ? { $or: [{ host: req.user.id }, { createdBy: req.user.id }, { meeting: { $in: meetingIds } }] }
      : { $or: [{ host: req.user.id }, { createdBy: req.user.id }] };
  }

  const [
    totalTasks,
    openTasks,
    inReviewTasks,
    completedTasks,
    unassignedTasks,
    recentMeetings,
    workspaceCount,
    roleCountsAgg,
    memberTasks,
  ] = await Promise.all([
    Task.countDocuments(taskQuery),
    Task.countDocuments({ ...taskQuery, status: { $nin: ["done", "Done"] } }),
    Task.countDocuments({ ...taskQuery, status: { $in: ["in_review", "Review"] } }),
    Task.countDocuments({ ...taskQuery, status: { $in: ["done", "Done"] } }),
    req.user.role === "Member"
      ? Promise.resolve(0)
      : Task.countDocuments({
          ...taskQuery,
          $and: [
            {
              $or: [
                { assigneeEmail: null },
                { assigneeEmail: "" },
                { assigneeName: { $regex: /^unassigned$/i } },
              ],
            },
          ],
        }),
    Meeting.find(meetingQuery)
      .select("title platform date startsAt status attendees errorMessage createdAt updatedAt")
      .sort({ date: -1, startsAt: -1, createdAt: -1 })
      .limit(10),
    Workspace.countDocuments(req.user.role === "Admin" ? {} : { "members.user": req.user.id }),
    req.user.role === "Admin"
      ? User.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }])
      : Promise.resolve([]),
    req.user.role === "Member"
      ? Task.find(taskQuery)
          .populate("meeting", "title date startsAt status")
          .populate("submittedBy", "name email")
          .populate("reviewedBy", "name email")
          .populate("completedBy", "name email")
          .sort({ createdAt: -1 })
          .limit(8)
      : Promise.resolve([]),
  ]);

  const statusCounts = {
    scheduled: 0,
    processing: 0,
    draft: 0,
    approved: 0,
    sent: 0,
    failed: 0,
  };
  for (const m of meetings) {
    if (statusCounts[m.status] !== undefined) statusCounts[m.status] += 1;
  }

  let userCounts = null;
  if (req.user.role === "Admin") {
    userCounts = { total: 0, Admin: 0, Manager: 0, Member: 0 };
    for (const row of roleCountsAgg) {
      if (userCounts[row._id] !== undefined) userCounts[row._id] = row.count;
      userCounts.total += row.count;
    }
  }

  let teamMemberCount = null;
  if (req.user.role === "Manager") {
    const workspaces = await Workspace.find({ "members.user": req.user.id }).select("members.user");
    const unique = new Set();
    for (const ws of workspaces) {
      for (const m of ws.members || []) unique.add(String(m.user));
    }
    teamMemberCount = unique.size;
  }

  return res.json({
    role: req.user.role,
    counts: {
      meetings: meetings.length,
      awaitingReview: statusCounts.draft,
      approved: statusCounts.approved,
      sent: statusCounts.sent,
      processing: statusCounts.processing,
      failed: statusCounts.failed,
      scheduled: statusCounts.scheduled,
      totalTasks,
      openTasks,
      inReviewTasks,
      completedTasks,
      unassignedTasks,
      workspaces: workspaceCount,
      users: userCounts?.total ?? null,
      admins: userCounts?.Admin ?? null,
      managers: userCounts?.Manager ?? null,
      members: userCounts?.Member ?? null,
      teamMembers: teamMemberCount,
    },
    recentMeetings: recentMeetings.map((m) => ({
      id: m.id,
      title: m.title,
      platform: m.platform,
      date: m.date || m.startsAt || null,
      status: m.status,
      attendeeCount: m.attendees?.length || 0,
      errorMessage: m.errorMessage || "",
      createdAt: m.createdAt,
    })),
    myTasks: memberTasks,
  });
}

async function getSettingsStatus(req, res) {
  const maxUploadMb = Number.parseInt(process.env.MAX_UPLOAD_MB || "200", 10) || 200;
  return res.json({
    gemini: {
      configured: isGeminiConfigured(),
      model: getGeminiModelName(),
    },
    smtp: {
      configured: isSmtpConfigured(),
      userMasked: maskEmail((process.env.SMTP_USER || "").trim()),
      fromName: (process.env.SMTP_FROM_NAME || "MeetMind AI").trim() || "MeetMind AI",
      sendDelayMs: Number.parseInt(process.env.SMTP_SEND_DELAY_MS || "1200", 10) || 1200,
    },
    transcription: {
      engine: isGroqConfigured() ? "groq" : "local",
      groqConfigured: isGroqConfigured(),
      groqModel: getGroqWhisperModel(),
      asrModel: (process.env.ASR_MODEL || "Xenova/whisper-small.en").trim(),
      maxUploadMb,
    },
  });
}

async function getDashboard(req, res) {
  const meetingQuery = await buildMeetingScope(req.user);
  const meetings = await Meeting.find(meetingQuery).select("_id status");
  const meetingIds = meetings.map((m) => m._id);
  const userEmail = (req.user.email || "").trim().toLowerCase();
  const taskQuery = req.user.role === "Admin"
    ? {}
    : req.user.role === "Member"
      ? { $or: [...(userEmail ? [{ assigneeEmail: userEmail }] : []), { owner: req.user.id }] }
      : meetingIds.length
        ? { $or: [{ host: req.user.id }, { createdBy: req.user.id }, { meeting: { $in: meetingIds } }] }
        : { $or: [{ host: req.user.id }, { createdBy: req.user.id }] };

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekFromNow = new Date(startOfToday);
  weekFromNow.setDate(weekFromNow.getDate() + 7);

  const [
    workspaceCount,
    taskCount,
    openTaskCount,
    completedTaskCount,
    dueSoonTaskCount,
    recentMeetings,
    userCount,
  ] = await Promise.all([
    Workspace.countDocuments(req.user.role === "Admin" ? {} : { "members.user": req.user.id }),
    Task.countDocuments(taskQuery),
    Task.countDocuments({ ...taskQuery, status: { $nin: ["done", "Done"] } }),
    Task.countDocuments({ ...taskQuery, status: { $in: ["done", "Done"] } }),
    Task.countDocuments({
      ...taskQuery,
      status: { $nin: ["done", "Done"] },
      dueDate: { $gte: startOfToday, $lte: weekFromNow },
    }),
    Meeting.find(meetingQuery)
      .select("title platform date startsAt status workspace createdAt")
      .populate("workspace", "name")
      .sort({ date: -1, startsAt: -1, createdAt: -1 })
      .limit(5),
    req.user.role === "Admin" ? User.countDocuments() : Promise.resolve(null),
  ]);

  return res.json({
    counts: {
      workspaces: workspaceCount,
      users: userCount,
      meetings: meetings.length,
      awaitingReview: meetings.filter((m) => m.status === "draft").length,
      sent: meetings.filter((m) => m.status === "sent").length,
      tasks: taskCount,
      openTasks: openTaskCount,
      completedTasks: completedTaskCount,
      dueSoonTasks: dueSoonTaskCount,
    },
    recentMeetings,
  });
}

module.exports = { getDashboard, getStats, getSettingsStatus };
