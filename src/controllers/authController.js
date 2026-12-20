const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    jobTitle: user.jobTitle,
    phone: user.phone,
    avatar: user.avatar || "",
    notifications: user.notifications,
  };
}

const VALID_AVATAR_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_AVATAR_CHARS = 350000; // ~250 KB base64 (~185 KB image)

function issueToken(user) {
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || "12h",
  });
}

function validEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function register(req, res) {
  const { name, email, password } = req.body;
  if (
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 100 ||
    !validEmail(email) ||
    typeof password !== "string" ||
    password.length < 10 ||
    password.length > 128
  ) {
    return res.status(400).json({
      message: "Enter a valid name and email, and a password of at least 10 characters.",
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const existingUser = await User.exists({ email: normalizedEmail });
  if (existingUser) {
    return res.status(409).json({ message: "An account with that email already exists." });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await User.create({
    name: name.trim(),
    email: normalizedEmail,
    passwordHash,
    role: "Member",
  });

  return res.status(201).json({
    user: publicUser(user),
    token: issueToken(user),
  });
}

async function login(req, res) {
  const { email, password, expectedRole } = req.body;
  if (!validEmail(email) || typeof password !== "string") {
    return res.status(400).json({ message: "Enter a valid email and password." });
  }
  if (
    expectedRole !== undefined &&
    !["Admin", "Manager", "Member"].includes(expectedRole)
  ) {
    return res.status(400).json({ message: "Invalid login portal role." });
  }

  const user = await User.findOne({ email: email.trim().toLowerCase() }).select("+passwordHash");
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ message: "Email or password is incorrect." });
  }
  if (expectedRole && user.role !== expectedRole) {
    return res.status(403).json({
      message: `This account is registered as a ${user.role}. Please use the ${user.role} login portal.`,
    });
  }

  return res.json({ user: publicUser(user), token: issueToken(user) });
}

function currentUser(req, res) {
  return res.json({ user: publicUser(req.user) });
}

async function updateCurrentUser(req, res) {
  const { name, jobTitle, phone, avatar, notifications } = req.body;
  if (!Object.keys(req.body).length) {
    return res.status(400).json({ message: "Provide at least one profile field to update." });
  }
  if (
    (name !== undefined && (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100)) ||
    (jobTitle !== undefined && (typeof jobTitle !== "string" || jobTitle.length > 100)) ||
    (phone !== undefined && (typeof phone !== "string" || phone.length > 40)) ||
    (notifications !== undefined &&
      (!notifications ||
        typeof notifications !== "object" ||
        Array.isArray(notifications) ||
        Object.values(notifications).some((value) => typeof value !== "boolean") ||
        Object.keys(notifications).some(
          (key) => !["meetingSummaries", "taskDeadlines", "workspaceInvites"].includes(key),
        )))
  ) {
    return res.status(400).json({ message: "Enter valid profile details." });
  }
  if (avatar !== undefined) {
    if (typeof avatar !== "string") {
      return res.status(400).json({ message: "Invalid profile image format." });
    }
    if (avatar !== "") {
      if (avatar.length > MAX_AVATAR_CHARS) {
        return res.status(400).json({
          message: "Profile image is too large. Choose a smaller image (under 250 KB after compression).",
        });
      }
      if (!VALID_AVATAR_REGEX.test(avatar)) {
        return res.status(400).json({
          message: "Only PNG, JPG, WebP, or GIF image data URLs are allowed.",
        });
      }
    }
    req.user.avatar = avatar;
  }

  if (name !== undefined) req.user.name = name.trim();
  if (jobTitle !== undefined) req.user.jobTitle = jobTitle.trim();
  if (phone !== undefined) req.user.phone = phone.trim();
  if (notifications !== undefined) {
    req.user.notifications = { ...req.user.notifications, ...notifications };
  }
  await req.user.save();
  return res.json({ user: publicUser(req.user) });
}

async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== "string" || !currentPassword) {
    return res.status(400).json({ message: "Enter your current password." });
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
  if (currentPassword === newPassword) {
    return res.status(400).json({
      message: "New password must be different from your current password.",
    });
  }

  const user = await User.findById(req.user.id).select("+passwordHash");
  if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    return res.status(401).json({ message: "Current password is incorrect." });
  }

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  await user.save();
  return res.json({ message: "Password updated successfully." });
}

module.exports = {
  register,
  login,
  currentUser,
  updateCurrentUser,
  changePassword,
  publicUser,
};
