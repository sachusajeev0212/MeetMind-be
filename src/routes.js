const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const {
  register,
  login,
  currentUser,
  updateCurrentUser,
  changePassword,
} = require("./controllers/authController");
const {
  listUsers,
  listUserDirectory,
  updateUserRole,
  resetUserPassword,
} = require("./controllers/userController");
const {
  listWorkspaces,
  createWorkspace,
  updateWorkspace,
  addWorkspaceMember,
  updateWorkspaceMemberRole,
  removeWorkspaceMember,
} = require("./controllers/workspaceController");
const {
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
} = require("./controllers/meetingController");
const { getDashboard, getStats, getSettingsStatus } = require("./controllers/dashboardController");
const {
  listMeetingTasks,
  createMeetingTask,
  listTasks,
  createTask,
  updateTask,
  deleteTask,
} = require("./controllers/taskController");
const asyncHandler = require("./middleware/asyncHandler");
const { requireAuth, requireRoles } = require("./middleware/auth");

const routes = express.Router();

const uploadDir = path.join(__dirname, "..", "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const maxUploadMb = Math.max(1, Number.parseInt(process.env.MAX_UPLOAD_MB || "200", 10) || 200);
const ALLOWED_RECORDING_EXTS = [
  "mp4",
  "mov",
  "mkv",
  "webm",
  "avi",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "flac",
  "aac",
  "vtt",
  "txt",
];

const recordingUpload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename(req, file, callback) {
      const ext = path.extname(file.originalname || "").toLowerCase().replace(/[^a-z0-9.]/g, "");
      callback(null, `recording-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
    },
  }),
  limits: { fileSize: maxUploadMb * 1024 * 1024 },
  fileFilter(req, file, callback) {
    const extension = (file.originalname || "").toLowerCase().split(".").pop();
    if (!ALLOWED_RECORDING_EXTS.includes(extension)) {
      const error = new Error(
        "Unsupported file type. Upload video (mp4, mov, mkv, webm, avi), audio (mp3, wav, m4a, ogg, flac, aac), or transcript (.vtt, .txt).",
      );
      error.status = 400;
      return callback(error);
    }
    return callback(null, true);
  },
});

const transcriptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, callback) {
    const extension = file.originalname.toLowerCase().split(".").pop();
    if (!["txt", "vtt", "docx"].includes(extension)) {
      const error = new Error("Only .txt, .vtt, and .docx transcript files are supported.");
      error.status = 400;
      return callback(error);
    }
    return callback(null, true);
  },
});

routes.get("/health", (req, res) => res.json({ status: "ok", app: "MeetMind AI" }));

routes.post("/auth/register", asyncHandler(register));
routes.post("/auth/login", asyncHandler(login));
routes.get("/auth/me", requireAuth, asyncHandler(currentUser));
routes.patch("/auth/me", requireAuth, asyncHandler(updateCurrentUser));
routes.patch("/auth/password", requireAuth, asyncHandler(changePassword));

routes.use(requireAuth);

// Stats & Admin Settings
routes.get("/stats", asyncHandler(getStats));
routes.get("/settings/status", requireRoles("Admin"), asyncHandler(getSettingsStatus));
routes.get("/dashboard", asyncHandler(getDashboard));

// User management (Admin) & directory (Admin/Manager)
routes.get("/users", requireRoles("Admin"), asyncHandler(listUsers));
routes.get("/users/directory", requireRoles("Admin", "Manager"), asyncHandler(listUserDirectory));
routes.patch("/users/:userId/role", requireRoles("Admin"), asyncHandler(updateUserRole));
routes.patch("/users/:userId/password", requireRoles("Admin"), asyncHandler(resetUserPassword));

// Workspaces
routes.get("/workspaces", asyncHandler(listWorkspaces));
routes.post("/workspaces", requireRoles("Admin"), asyncHandler(createWorkspace));
routes.patch("/workspaces/:workspaceId", requireRoles("Admin"), asyncHandler(updateWorkspace));
routes.post(
  "/workspaces/:workspaceId/members",
  requireRoles("Admin"),
  asyncHandler(addWorkspaceMember),
);
routes.patch(
  "/workspaces/:workspaceId/members/:userId",
  requireRoles("Admin"),
  asyncHandler(updateWorkspaceMemberRole),
);
routes.delete(
  "/workspaces/:workspaceId/members/:userId",
  requireRoles("Admin"),
  asyncHandler(removeWorkspaceMember),
);

// Meetings (Members get read-only access to meetings they attend)
routes.get("/meetings", asyncHandler(listMeetings));
routes.post("/meetings", requireRoles("Admin", "Manager"), asyncHandler(createMeeting));
routes.get("/meetings/:meetingId", asyncHandler(getMeeting));
routes.patch("/meetings/:meetingId", requireRoles("Admin", "Manager"), asyncHandler(updateMeeting));
routes.delete("/meetings/:meetingId", requireRoles("Admin", "Manager"), asyncHandler(deleteMeeting));

routes.post(
  "/meetings/:meetingId/recording",
  requireRoles("Admin", "Manager"),
  recordingUpload.single("recording"),
  asyncHandler(uploadRecording),
);
routes.patch(
  "/meetings/:meetingId/summary",
  requireRoles("Admin", "Manager"),
  asyncHandler(updateSummary),
);
routes.post(
  "/meetings/:meetingId/approve",
  requireRoles("Admin", "Manager"),
  asyncHandler(approveMeeting),
);
routes.get(
  "/meetings/:meetingId/preview-emails",
  requireRoles("Admin", "Manager"),
  asyncHandler(previewMeetingEmails),
);
routes.post(
  "/meetings/:meetingId/send",
  requireRoles("Admin", "Manager"),
  asyncHandler(sendMeeting),
);
routes.post(
  "/meetings/:meetingId/retry",
  requireRoles("Admin", "Manager"),
  asyncHandler(retryMeeting),
);
routes.post(
  "/meetings/:meetingId/regenerate",
  requireRoles("Admin", "Manager"),
  asyncHandler(retryMeeting),
);

// Legacy transcript & local summarize endpoints
routes.post(
  "/meetings/:meetingId/summarize",
  requireRoles("Admin", "Manager"),
  asyncHandler(summarizeMeeting),
);
routes.post(
  "/meetings/:meetingId/transcript",
  requireRoles("Admin", "Manager"),
  transcriptUpload.single("transcript"),
  asyncHandler(uploadTranscript),
);

// Tasks (Members see own tasks & toggle status; Admins/Managers full CRUD)
routes.get("/meetings/:meetingId/tasks", asyncHandler(listMeetingTasks));
routes.post(
  "/meetings/:meetingId/tasks",
  requireRoles("Admin", "Manager"),
  asyncHandler(createMeetingTask),
);
routes.get("/tasks", asyncHandler(listTasks));
routes.post("/tasks", requireRoles("Admin", "Manager"), asyncHandler(createTask));
routes.patch("/tasks/:taskId", asyncHandler(updateTask));
routes.delete("/tasks/:taskId", requireRoles("Admin", "Manager"), asyncHandler(deleteTask));

module.exports = routes;
