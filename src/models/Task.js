const mongoose = require("mongoose");

const proofLinkSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, maxlength: 80, default: "" },
    url: { type: String, required: true, trim: true, maxlength: 500 },
  },
  { _id: false },
);

const taskSchema = new mongoose.Schema(
  {
    meeting: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Meeting",
      default: null,
      index: true,
    },
    host: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    text: { type: String, trim: true, maxlength: 500, default: "" },
    assigneeName: { type: String, trim: true, maxlength: 120, default: "unassigned" },
    assigneeEmail: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 254,
      default: null,
    },
    due: { type: String, trim: true, maxlength: 100, default: null },
    status: {
      type: String,
      enum: ["todo", "in_review", "done", "To Do", "In Progress", "Review", "Done"],
      default: "todo",
      index: true,
    },
    sourceTimestamp: { type: String, trim: true, maxlength: 40, default: null },
    // Proof of completion submitted when marking a task done or submitting for review
    completionNote: { type: String, trim: true, maxlength: 1000, default: "" },
    proofLinks: { type: [proofLinkSchema], default: [] },
    submittedAt: { type: Date, default: null },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewNote: { type: String, trim: true, maxlength: 500, default: "" },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    // Backward-compatibility fields for existing workspace/Kanban routes
    name: { type: String, trim: true, maxlength: 500, default: "" },
    workspace: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      default: null,
      index: true,
    },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    dueDate: { type: Date, default: null },
    priority: { type: String, enum: ["High", "Medium", "Low"], default: "Medium" },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } },
);

module.exports = mongoose.model("Task", taskSchema);
