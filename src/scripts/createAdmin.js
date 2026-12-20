require("dotenv").config();

const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const User = require("../models/User");

async function main() {
  const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD, MONGODB_URI } = process.env;
  if (!ADMIN_NAME || !ADMIN_EMAIL || !ADMIN_PASSWORD || !MONGODB_URI) {
    throw new Error("Set ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD, and MONGODB_URI in .env.");
  }
  if (ADMIN_PASSWORD.length < 10 || ADMIN_PASSWORD.length > 128) {
    throw new Error("ADMIN_PASSWORD must be between 10 and 128 characters.");
  }

  await mongoose.connect(MONGODB_URI);
  const existingAdmin = await User.exists({ role: "Admin" });
  if (existingAdmin) {
    throw new Error("An administrator already exists; refusing to create another.");
  }
  const existingUser = await User.exists({ email: ADMIN_EMAIL.trim().toLowerCase() });
  if (existingUser) {
    throw new Error("That email already belongs to an account.");
  }

  await User.create({
    name: ADMIN_NAME.trim(),
    email: ADMIN_EMAIL.trim().toLowerCase(),
    passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 12),
    role: "Admin",
  });
  console.log("Administrator account created.");
}

main()
  .catch((error) => {
    console.error("Could not create administrator:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
