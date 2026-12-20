const mongoose = require("mongoose");
const User = require("../models/User");
const Workspace = require("../models/Workspace");

const MAX_MANAGERS_PER_WORKSPACE = 2;

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

async function syncUserRoleFromWorkspaces(user) {
  if (!user || user.role === "Admin") return;
  const stillManager = await Workspace.exists({
    members: { $elemMatch: { user: user._id, role: "Manager" } },
  });
  const nextRole = stillManager ? "Manager" : "Member";
  if (user.role !== nextRole) {
    user.role = nextRole;
    await user.save();
  }
}

async function listWorkspaces(req, res) {
  const query = req.user.role === "Admin"
    ? {}
    : { "members.user": req.user.id };
  const workspaces = await Workspace.find(query)
    .populate("createdBy", "name email")
    .populate("members.user", "name email role")
    .sort({ updatedAt: -1 });
  return res.json({ workspaces });
}

async function createWorkspace(req, res) {
  const { name, description = "" } = req.body;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.trim().length > 120 ||
    typeof description !== "string" ||
    description.length > 1000
  ) {
    return res.status(400).json({ message: "Enter a workspace name and valid description." });
  }

  // Admins already have full access everywhere, so leave both Manager slots free
  // for up to 2 assigned manager emails.
  const workspace = await Workspace.create({
    name: name.trim(),
    description: description.trim(),
    createdBy: req.user.id,
    members: [{ user: req.user.id, role: "Member" }],
  });
  await workspace.populate("members.user", "name email role");
  return res.status(201).json({ workspace });
}

async function updateWorkspace(req, res) {
  const { workspaceId } = req.params;
  if (!isValidObjectId(workspaceId)) {
    return res.status(400).json({ message: "Invalid workspace ID." });
  }

  const { name, description } = req.body || {};
  if (name === undefined && description === undefined) {
    return res.status(400).json({ message: "Provide a name or description to update." });
  }

  const workspace = await Workspace.findById(workspaceId);
  if (!workspace) {
    return res.status(404).json({ message: "Workspace not found." });
  }

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ message: "Enter a valid workspace name (1–120 characters)." });
    }
    workspace.name = name.trim();
  }
  if (description !== undefined) {
    if (typeof description !== "string" || description.length > 1000) {
      return res.status(400).json({ message: "Description must be 1,000 characters or fewer." });
    }
    workspace.description = description.trim();
  }

  await workspace.save();
  await workspace.populate([
    { path: "createdBy", select: "name email" },
    { path: "members.user", select: "name email role" },
  ]);
  return res.json({ workspace });
}

async function addWorkspaceMember(req, res) {
  const { email, role = "Member" } = req.body;
  if (!isValidObjectId(req.params.workspaceId)) {
    return res.status(400).json({ message: "Invalid workspace ID." });
  }
  if (typeof email !== "string" || !["Manager", "Member"].includes(role)) {
    return res.status(400).json({ message: "Enter a valid email and workspace role." });
  }

  const [workspace, user] = await Promise.all([
    Workspace.findById(req.params.workspaceId),
    User.findOne({ email: email.trim().toLowerCase() }),
  ]);
  if (!workspace) {
    return res.status(404).json({ message: "Workspace not found." });
  }
  if (!user) {
    return res.status(404).json({ message: "No account exists for that email." });
  }

  const existing = workspace.members.find((member) => member.user.equals(user._id));
  const currentManagerCount = workspace.members.filter(
    (member) => member.role === "Manager",
  ).length;
  const isPromotingToManager =
    role === "Manager" && (!existing || existing.role !== "Manager");

  if (isPromotingToManager && currentManagerCount >= MAX_MANAGERS_PER_WORKSPACE) {
    return res.status(400).json({
      message: `A workspace can have at most ${MAX_MANAGERS_PER_WORKSPACE} managers. Demote or remove an existing manager first.`,
    });
  }

  if (existing) {
    existing.role = role;
  } else {
    workspace.members.push({ user: user._id, role });
  }
  await workspace.save();
  await syncUserRoleFromWorkspaces(user);

  await workspace.populate("members.user", "name email role");
  return res.json({ workspace });
}

async function updateWorkspaceMemberRole(req, res) {
  const { workspaceId, userId } = req.params;
  const { role } = req.body || {};

  if (!isValidObjectId(workspaceId) || !isValidObjectId(userId)) {
    return res.status(400).json({ message: "Invalid workspace or user ID." });
  }
  if (!["Manager", "Member"].includes(role)) {
    return res.status(400).json({ message: "Workspace role must be Manager or Member." });
  }

  const [workspace, user] = await Promise.all([
    Workspace.findById(workspaceId),
    User.findById(userId),
  ]);
  if (!workspace) {
    return res.status(404).json({ message: "Workspace not found." });
  }
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }

  const entry = workspace.members.find((member) => member.user.equals(user._id));
  if (!entry) {
    return res.status(404).json({ message: "That user is not a member of this workspace." });
  }

  const currentManagerCount = workspace.members.filter(
    (member) => member.role === "Manager",
  ).length;
  if (
    role === "Manager" &&
    entry.role !== "Manager" &&
    currentManagerCount >= MAX_MANAGERS_PER_WORKSPACE
  ) {
    return res.status(400).json({
      message: `A workspace can have at most ${MAX_MANAGERS_PER_WORKSPACE} managers. Demote or remove an existing manager first.`,
    });
  }

  entry.role = role;
  await workspace.save();
  await syncUserRoleFromWorkspaces(user);

  await workspace.populate("members.user", "name email role");
  return res.json({ workspace });
}

async function removeWorkspaceMember(req, res) {
  const { workspaceId, userId } = req.params;
  if (!isValidObjectId(workspaceId) || !isValidObjectId(userId)) {
    return res.status(400).json({ message: "Invalid workspace or user ID." });
  }

  const [workspace, user] = await Promise.all([
    Workspace.findById(workspaceId),
    User.findById(userId),
  ]);
  if (!workspace) {
    return res.status(404).json({ message: "Workspace not found." });
  }

  const before = workspace.members.length;
  workspace.members = workspace.members.filter(
    (member) => !member.user.equals(userId),
  );
  if (workspace.members.length === before) {
    return res.status(404).json({ message: "Member not found in this workspace." });
  }

  await workspace.save();
  if (user) {
    await syncUserRoleFromWorkspaces(user);
  }

  await workspace.populate("members.user", "name email role");
  return res.json({ workspace });
}

module.exports = {
  listWorkspaces,
  createWorkspace,
  updateWorkspace,
  addWorkspaceMember,
  updateWorkspaceMemberRole,
  removeWorkspaceMember,
  MAX_MANAGERS_PER_WORKSPACE,
};
