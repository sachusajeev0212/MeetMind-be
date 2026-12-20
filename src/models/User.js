const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 254,
    },
    passwordHash: { type: String, required: true, select: false },
    role: {
      type: String,
      enum: ["Admin", "Manager", "Member"],
      default: "Member",
    },
    jobTitle: { type: String, trim: true, maxlength: 100, default: "" },
    phone: { type: String, trim: true, maxlength: 40, default: "" },
    avatar: { type: String, default: "", maxlength: 350000 },
    notifications: {
      meetingSummaries: { type: Boolean, default: true },
      taskDeadlines: { type: Boolean, default: true },
      workspaceInvites: { type: Boolean, default: true },
    },
  },
  { timestamps: true, toJSON: { virtuals: true } },
);

module.exports = mongoose.model("User", userSchema);
