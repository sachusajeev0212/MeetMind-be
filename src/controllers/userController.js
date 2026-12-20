const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const Meeting = require("../models/Meeting");
const Task = require("../models/Task");

const VALID_ROLES = ["Admin", "Manager", "Member"];

async function listUsers(req, res) {
  const users = await User.find({})
    .select("_id name email role jobTitle phone avatar createdAt updatedAt")
    .sort({ createdAt: -1 });

  const [meetingCounts, taskCounts] = await Promise.all([
    Meeting.aggregate([
      {
        $project: {
          ownerId: { $ifNull: ["$owner", "$createdBy"] },
        },
      },
      { $match: { ownerId: { $ne: null } } },
      { $group: { _id: "$ownerId", count: { $sum: 1 } } },
    ]),
    Task.aggregate([
      { $match: { assigneeEmail: { $nin: [null, ""] } } },
      { $group: { _id: { $toLower: "$assigneeEmail" }, count: { $sum: 1 } } },
    ]),
  ]);

  const meetingMap = new Map(meetingCounts.map((row) => [String(row._id), row.count]));
  const taskMap = new Map(taskCounts.map((row) => [row._id, row.count]));

  return res.json({
    users: users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      jobTitle: user.jobTitle || "",
      phone: user.phone || "",
      avatar: user.avatar || "",
      createdAt: user.createdAt,
      meetingCount: meetingMap.get(String(user._id)) || 0,
      assignedTaskCount: taskMap.get(user.email.toLowerCase()) || 0,
    })),
  });
}

async function listUserDirectory(req, res) {
  const users = await User.find({})
    .select("_id name email role")
    .sort({ name: 1 });
  return res.json({
    users: users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
    })),
  });
}

async function updateUserRole(req, res) {
  const { userId } = req.params;
  const { role } = req.body;

  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ message: "Invalid user ID." });
  }
  if (!VALID_ROLES.includes(role)) {
    return res.status(400).json({ message: "Role must be Admin, Manager, or Member." });
  }
  if (String(req.user.id) === String(userId) && role !== "Admin") {
    return res.status(400).json({
      message: "You cannot remove your own Admin role while signed in.",
    });
  }

  const user = await User.findById(userId).select("_id name email role jobTitle phone createdAt");
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }

  user.role = role;
  await user.save();

  return res.json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      jobTitle: user.jobTitle || "",
      phone: user.phone || "",
      avatar: user.avatar || "",
      createdAt: user.createdAt,
    },
  });
}

async function resetUserPassword(req, res) {
  const { userId } = req.params;
  const { newPassword } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ message: "Invalid user ID." });
  }
  if (
    typeof newPassword !== "string" ||
    newPassword.length < 10 ||
    newPassword.length > 128
  ) {
    return res.status(400).json({
      message: "New password must be between 10 and 128 characters.",
    });
  }

  const user = await User.findById(userId).select("+passwordHash");
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  await user.save();
  return res.json({ message: `Password reset for ${user.name}.` });
}

module.exports = { listUsers, listUserDirectory, updateUserRole, resetUserPassword };
