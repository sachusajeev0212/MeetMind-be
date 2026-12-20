const User = require("../models/User");
const Workspace = require("../models/Workspace");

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

  const workspace = await Workspace.create({
    name: name.trim(),
    description: description.trim(),
    createdBy: req.user.id,
    members: [{ user: req.user.id, role: "Manager" }],
  });
  return res.status(201).json({ workspace });
}

async function addWorkspaceMember(req, res) {
  const { email, role = "Member" } = req.body;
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
  if (existing) {
    existing.role = role;
  } else {
    workspace.members.push({ user: user._id, role });
  }
  if (user.role !== "Admin") {
    const otherManagerMembership = role === "Member" && user.role === "Manager"
      ? await Workspace.exists({
          _id: { $ne: workspace._id },
          members: { $elemMatch: { user: user._id, role: "Manager" } },
        })
      : null;
    if (role === "Manager") user.role = "Manager";
    else if (!otherManagerMembership) user.role = "Member";
  }
  await Promise.all([workspace.save(), user.save()]);

  await workspace.populate("members.user", "name email role");
  return res.json({ workspace });
}

module.exports = { listWorkspaces, createWorkspace, addWorkspaceMember };
