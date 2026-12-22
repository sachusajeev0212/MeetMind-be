require("dotenv").config();

const http = require("node:http");
const fsp = require("node:fs/promises");
const path = require("node:path");
const cors = require("cors");
const express = require("express");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const mongoose = require("mongoose");
const { Server } = require("socket.io");
const connectDatabase = require("./config/dbConfig");
const routes = require("./routes");
const errorHandler = require("./middleware/errorHandler");
const installTranscriptionSocket = require("./services/transcriptionSocket");
const Meeting = require("./models/Meeting");

async function cleanupInterruptedRuns() {
  const uploadsDir = path.join(__dirname, "..", "uploads");
  try {
    const entries = await fsp.readdir(uploadsDir);
    let removed = 0;
    for (const name of entries) {
      if (!name.startsWith("recording-")) continue;
      await fsp.unlink(path.join(uploadsDir, name)).catch(() => {});
      removed += 1;
    }
    if (removed > 0) {
      console.log(`Startup cleanup: removed ${removed} leftover upload file(s).`);
    }
  } catch {
    // Directory may not exist yet — routes.js creates it on load.
  }

  const stale = await Meeting.updateMany(
    { status: "processing" },
    {
      $set: {
        status: "failed",
        processingStage: "",
        errorMessage:
          "Processing was interrupted when the server restarted. Please retry or re-upload the file.",
      },
    },
  );
  if (stale.modifiedCount > 0) {
    console.log(
      `Startup cleanup: marked ${stale.modifiedCount} interrupted meeting(s) as failed.`,
    );
  }
}

const app = express();
const server = http.createServer(app);
const DEFAULT_ORIGINS = [
  "http://localhost:5173",
  "https://meet-mind-fe.vercel.app",
];
const envOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const allowedOrigins = [...new Set([...DEFAULT_ORIGINS, ...envOrigins])];

const VERCEL_PREVIEW_PATTERN = /^https:\/\/meet-mind(?:-[a-z0-9-]+)?\.vercel\.app$/i;

const corsOrigin = (origin, callback) => {
  // Allow non-browser requests (curl, health checks) and configured origins
  if (!origin) return callback(null, true);
  const normalized = origin.replace(/\/+$/, "");
  if (allowedOrigins.includes(normalized) || VERCEL_PREVIEW_PATTERN.test(normalized)) {
    return callback(null, true);
  }
  console.warn(`CORS blocked origin: ${origin} (allowed: ${allowedOrigins.join(", ")})`);
  return callback(null, false);
};

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(
  cors({
    origin: corsOrigin,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  if (!req.body) req.body = {};
  next();
});
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 50 }));
app.use("/api", routes);
app.use((req, res) => res.status(404).json({ message: "Route not found." }));
app.use(errorHandler);

const io = new Server(server, {
  cors: { origin: corsOrigin },
  maxHttpBufferSize: 64 * 1024,
});
installTranscriptionSocket(io);

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be set to a random value of at least 32 characters.");
  }
  const maximumLiveTranscriptions = Number.parseInt(
    process.env.MAX_LIVE_TRANSCRIPTIONS || "2",
    10,
  );
  if (!Number.isInteger(maximumLiveTranscriptions) || maximumLiveTranscriptions < 1) {
    throw new Error("MAX_LIVE_TRANSCRIPTIONS must be a positive integer.");
  }
  await connectDatabase();
  await cleanupInterruptedRuns();

  const port = Number.parseInt(process.env.PORT || "3000", 10);
  server.listen(port, () => {
    console.log(`MeetMind AI API listening on port ${port}.`);
  });
}

start().catch((error) => {
  console.error("Backend startup failed:", error.message);
  process.exitCode = 1;
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    io.close(() => {
      mongoose.disconnect().catch((error) => {
        console.error("Unable to close the MongoDB connection cleanly:", error);
        process.exitCode = 1;
      });
    });
  });
}
