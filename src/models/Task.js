const mongoose = require("mongoose");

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
      enum: ["todo", "done", "To Do", "In Progress", "Review", "Done"],
      default: "todo",
      index: true,
    },
    sourceTimestamp: { type: String, trim: true, maxlength: 40, default: null },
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
