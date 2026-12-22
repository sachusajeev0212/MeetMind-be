const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Workspace = require("../models/Workspace");
const Meeting = require("../models/Meeting");
const { LiveTranscriptionSession } = require("./localTranscription");
const { formatSecondsToTimestamp } = require("./transcription");

function installTranscriptionSocket(io) {
  io.use(async (socket, next) => {
    let payload;
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token;
      if (typeof token !== "string" || !token) {
        return next(new Error("Authentication is required."));
      }
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return next(new Error("Your session is invalid or expired."));
    }

    try {
      const user = await User.findById(payload.sub).select("_id name role");
      if (!user) {
        return next(new Error("Your account is no longer available."));
      }
      socket.user = user;
      return next();
    } catch (error) {
      console.error("Unable to load authenticated socket user:", error);
      return next(new Error("Unable to authenticate this connection."));
    }
  });

  const maximumSessions = Number.parseInt(process.env.MAX_LIVE_TRANSCRIPTIONS || "2", 10);
  const sessions = new Map();

  io.on("connection", (socket) => {
    let meetingId = null;
    let session = null;
    let sessionStopPromise = null;
    let ready = false;

    async function stopSession() {
      if (sessionStopPromise) return sessionStopPromise;
      if (!session) return { saved: true };
      ready = false;
      const currentSession = session;
      session = null;
      sessionStopPromise = (async () => {
        try {
          return await currentSession.stop();
        } finally {
          sessions.delete(socket.id);
          sessionStopPromise = null;
        }
      })();
      return sessionStopPromise;
    }

    socket.on("meeting:join", async (requestedMeetingId, callback = () => {}) => {
      const respond = typeof callback === "function" ? callback : () => {};
      try {
        if (session) {
          return respond({ error: "Stop the current transcription before joining another meeting." });
        }
        if (typeof requestedMeetingId !== "string") {
          return respond({ error: "A meeting ID is required." });
        }
        const meeting = await Meeting.findById(requestedMeetingId).select("workspace owner createdBy");
        if (!meeting) return respond({ error: "Meeting not found." });
        if (socket.user.role === "Member") {
          return respond({ error: "Only admins and managers can record meetings." });
        }
        const isOwner =
          (meeting.owner && meeting.owner.equals(socket.user.id)) ||
          (meeting.createdBy && meeting.createdBy.equals(socket.user.id));
        let isWorkspaceMember = false;
        if (meeting.workspace) {
          const workspace = await Workspace.findById(meeting.workspace).select("members");
          isWorkspaceMember = Boolean(
            workspace && workspace.members.some((member) => member.user.equals(socket.user.id)),
          );
        }
        if (socket.user.role !== "Admin" && !isOwner && !isWorkspaceMember) {
          return respond({ error: "You do not have access to this meeting." });
        }
        meetingId = meeting.id;
        respond({ meetingId });
      } catch (error) {
        console.error("Unable to authorize meeting socket:", error);
        respond({ error: "Unable to open this meeting." });
      }
    });

    socket.on("transcription:start", async () => {
      if (!meetingId) {
        socket.emit("transcription:error", { message: "Join a meeting before recording." });
        return;
      }
      if (sessionStopPromise) {
        socket.emit("transcription:error", { message: "Wait for the current transcript to finish saving." });
        return;
      }
      if (session) return;
      if (sessions.size >= maximumSessions) {
        socket.emit("transcription:error", {
          message: "The local transcription service is at its session limit.",
        });
        return;
      }

      const recordingMeetingId = meetingId;
      session = new LiveTranscriptionSession({
        onProgress: (progress) => {
          const value = Number.isFinite(progress?.progress) ? progress.progress : null;
          socket.emit("transcription:loading", {
            status: typeof progress?.status === "string" ? progress.status : "loading",
            progress: value,
          });
        },
        onFinal: async ({ text, startMs }) => {
          const ts = formatSecondsToTimestamp((Number(startMs) || 0) / 1000);
          const meetingDoc = await Meeting.findById(recordingMeetingId).select(
            "transcript transcriptText transcriptSegments",
          );
          if (!meetingDoc) {
            throw new Error("The meeting was removed before its transcript could be saved.");
          }
          meetingDoc.transcriptSegments.push({
            text,
            speaker: "",
            startMs,
            timestamp: ts,
            final: true,
          });
          if (meetingDoc.transcriptSegments.length > 1000) {
            meetingDoc.transcriptSegments = meetingDoc.transcriptSegments.slice(-1000);
          }
          const line = `[${ts}] ${text}`;
          const existing = (meetingDoc.transcript || meetingDoc.transcriptText || "").trim();
          const combined = existing ? `${existing}\n${line}` : line;
          meetingDoc.transcript = combined;
          meetingDoc.transcriptText = combined;
          await meetingDoc.save();
          socket.emit("transcription:final", { text, startMs, timestamp: ts });
        },
        onError: (error) => {
          console.error("Local transcription failed:", error);
          socket.emit("transcription:error", {
            message: "Local transcription failed. Check the model configuration and backend logs.",
          });
        },
      });
      sessions.set(socket.id, session);

      try {
        await session.start();
        ready = true;
        socket.emit("transcription:ready");
      } catch (error) {
        console.error("Unable to load local speech model:", error);
        sessions.delete(socket.id);
        session = null;
        socket.emit("transcription:error", {
          message:
            error?.message && error.message.includes("GROQ_API_KEY")
              ? error.message
              : "Could not start transcription. Check GROQ_API_KEY (on Render) or backend logs.",
        });
      }
    });

    socket.on("transcription:audio", (audio) => {
      if (!session || !ready || !Buffer.isBuffer(audio)) return;
      if (audio.length > 32 * 1024) {
        socket.emit("transcription:error", { message: "Audio frame exceeded the allowed size." });
        return;
      }
      session.pushAudio(audio);
    });

    socket.on("transcription:stop", async (callback = () => {}) => {
      const acknowledge = typeof callback === "function" ? callback : () => {};
      try {
        const result = await stopSession();
        acknowledge({ stopped: true, saved: result.saved });
      } catch (error) {
        console.error("Unable to finish local transcription:", error);
        acknowledge({ stopped: true, saved: false });
      }
    });

    socket.on("disconnect", () => {
      stopSession().catch((error) => {
        console.error("Unable to stop disconnected transcription session:", error);
      });
    });
  });
}

module.exports = installTranscriptionSocket;
