const mongoose = require("mongoose");

const transcriptSegmentSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, maxlength: 5000 },
    speaker: { type: String, trim: true, maxlength: 100, default: "" },
    startMs: { type: Number, min: 0, default: 0 },
    timestamp: { type: String, trim: true, maxlength: 32, default: "" },
    final: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: { virtuals: true } },
);

const actionItemSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 500 },
    assignee: { type: String, trim: true, maxlength: 100, default: "" },
    dueDate: { type: Date, default: null },
  },
  { _id: false },
);

const attendeeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
    },
  },
  { _id: false },
);

const sendLogSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, trim: true, lowercase: true },
    name: { type: String, trim: true, default: "" },
    status: { type: String, enum: ["sent", "failed"], required: true },
    error: { type: String, default: "" },
    sentAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const MEETING_STATUSES = [
  "scheduled",
  "processing",
  "draft",
  "approved",
  "sent",
  "failed",
];

const meetingSchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true,
      default: null,
    },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    date: { type: Date, default: null },
    // Backward-compatibility fields for existing workspace/live-recording flows
    workspace: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      default: null,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    startsAt: { type: Date, default: null },
    platform: {
      type: String,
      enum: ["Zoom", "Microsoft Teams", "Google Meet", "In-person", "Other"],
      default: "Other",
    },
    agenda: { type: String, trim: true, maxlength: 5000, default: "" },
    attendees: { type: [attendeeSchema], default: [] },
    transcript: { type: String, default: "" },
    transcriptText: { type: String, default: "" },
    transcriptSegments: { type: [transcriptSegmentSchema], default: [] },
    sourceFileName: { type: String, trim: true, default: "" },
    processingStage: { type: String, trim: true, default: "" },
    briefSummary: { type: String, trim: true, maxlength: 10000, default: "" },
    summary: { type: String, trim: true, maxlength: 10000, default: "" },
    keyPoints: { type: [String], default: [] },
    decisions: { type: [String], default: [] },
    actionItems: { type: [actionItemSchema], default: [] },
    status: {
      type: String,
      enum: MEETING_STATUSES,
      default: "scheduled",
      index: true,
    },
    errorMessage: { type: String, default: "" },
    sendLog: { type: [sendLogSchema], default: [] },
    approvedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } },
);

meetingSchema.statics.STATUSES = MEETING_STATUSES;

module.exports = mongoose.model("Meeting", meetingSchema);
