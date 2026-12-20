const nodemailer = require("nodemailer");

function getSmtpConfig() {
  const user = (process.env.SMTP_USER || "").trim();
  const pass = (process.env.SMTP_PASS || "").replace(/\s+/g, "");
  const fromName = (process.env.SMTP_FROM_NAME || "MeetMind AI").trim() || "MeetMind AI";
  const delayMs = Math.max(0, Number.parseInt(process.env.SMTP_SEND_DELAY_MS || "1200", 10) || 1200);
  return { user, pass, fromName, delayMs };
}

function isSmtpConfigured() {
  const { user, pass } = getSmtpConfig();
  return Boolean(user && pass);
}

function createTransporter() {
  const { user, pass } = getSmtpConfig();
  if (!user || !pass) {
    throw Object.assign(
      new Error("SMTP email is not configured. Set SMTP_USER and SMTP_PASS in Final-be/.env."),
      { status: 503 },
    );
  }
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass },
  });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildAttendeeEmail({ meeting, recipientName, recipientEmail, tasks = [], isTest = false }) {
  const meetingDate = meeting.date || meeting.startsAt;
  const formattedDate = meetingDate
    ? new Date(meetingDate).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "Date not specified";
  const briefSummary = meeting.briefSummary || meeting.summary || "No summary provided.";
  const keyPoints = Array.isArray(meeting.keyPoints) ? meeting.keyPoints : [];
  const decisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];

  const subjectPrefix = isTest ? "[TEST PREVIEW] " : "";
  const subject = `${subjectPrefix}MeetMind AI Summary: ${meeting.title}`;

  const textParts = [
    isTest ? "[TEST PREVIEW — Sent only to host]\n" : "",
    `Hi ${recipientName || "there"},`,
    "",
    `Here are the notes and your action items from "${meeting.title}" (${formattedDate}).`,
    "",
    "SUMMARY",
    briefSummary,
    "",
  ];

  if (keyPoints.length) {
    textParts.push("KEY POINTS", ...keyPoints.map((p) => `- ${p}`), "");
  }
  if (decisions.length) {
    textParts.push("DECISIONS", ...decisions.map((d) => `- ${d}`), "");
  }

  textParts.push("YOUR TASKS");
  if (tasks.length) {
    for (const t of tasks) {
      const meta = [
        t.due ? `Due: ${t.due}` : null,
        t.sourceTimestamp ? `Ref: ${t.sourceTimestamp}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      textParts.push(`- ${t.text || t.name}${meta ? ` (${meta})` : ""}`);
    }
  } else {
    textParts.push("No tasks assigned to you.");
  }

  textParts.push(
    "",
    "---",
    "Notice: This meeting was recorded and AI-summarised using MeetMind AI. Please review and verify any details or deadlines with the meeting host.",
    `Sent to: ${recipientEmail}`,
  );

  const keyPointsHtml = keyPoints.length
    ? `<ul style="margin:8px 0 0;padding-left:20px;color:#30535e;">${keyPoints
        .map((p) => `<li style="margin:4px 0;">${escapeHtml(p)}</li>`)
        .join("")}</ul>`
    : `<p style="margin:6px 0 0;color:#607f7f;font-size:14px;">None listed.</p>`;

  const decisionsHtml = decisions.length
    ? `<ul style="margin:8px 0 0;padding-left:20px;color:#30535e;">${decisions
        .map((d) => `<li style="margin:4px 0;">${escapeHtml(d)}</li>`)
        .join("")}</ul>`
    : `<p style="margin:6px 0 0;color:#607f7f;font-size:14px;">None listed.</p>`;

  const tasksHtml = tasks.length
    ? `<ul style="margin:8px 0 0;padding-left:0;list-style:none;">${tasks
        .map((t) => {
          const badges = [
            t.due ? `Due: ${escapeHtml(t.due)}` : null,
            t.sourceTimestamp ? `Timestamp: ${escapeHtml(t.sourceTimestamp)}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return `<li style="margin:8px 0;padding:12px;border:1px solid #cfdfdc;border-radius:8px;background:#f3f8f7;">
            <div style="font-weight:600;color:#123541;">${escapeHtml(t.text || t.name)}</div>
            ${badges ? `<div style="margin-top:4px;font-size:12px;color:#607f7f;">${badges}</div>` : ""}
          </li>`;
        })
        .join("")}</ul>`
    : `<p style="margin:8px 0 0;padding:12px;border-radius:8px;background:#f3f8f7;color:#47686b;font-size:14px;">No tasks assigned to you.</p>`;

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f3f8f7;font-family:Arial,Helvetica,sans-serif;color:#123541;">
    <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #cfdfdc;">
      <div style="background:#123541;color:#ffffff;padding:20px 24px;">
        <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#f8c46a;font-weight:700;">MeetMind AI${isTest ? " · Test Preview" : ""}</div>
        <h1 style="margin:6px 0 0;font-size:22px;">${escapeHtml(meeting.title)}</h1>
        <div style="margin-top:4px;font-size:13px;color:#cfdfdc;">${escapeHtml(formattedDate)}${meeting.platform ? ` · ${escapeHtml(meeting.platform)}` : ""}</div>
      </div>
      <div style="padding:24px;">
        <p style="margin:0 0 16px;font-size:15px;">Hi ${escapeHtml(recipientName || "there")},</p>

        <h2 style="margin:0;font-size:15px;text-transform:uppercase;letter-spacing:0.6px;color:#123541;">Brief Summary</h2>
        <p style="margin:8px 0 20px;line-height:1.6;color:#30535e;">${escapeHtml(briefSummary)}</p>

        <h2 style="margin:0;font-size:15px;text-transform:uppercase;letter-spacing:0.6px;color:#123541;">Key Points</h2>
        <div style="margin-bottom:20px;">${keyPointsHtml}</div>

        <h2 style="margin:0;font-size:15px;text-transform:uppercase;letter-spacing:0.6px;color:#123541;">Decisions</h2>
        <div style="margin-bottom:20px;">${decisionsHtml}</div>

        <h2 style="margin:0;font-size:15px;text-transform:uppercase;letter-spacing:0.6px;color:#123541;">Your Tasks</h2>
        <div style="margin-bottom:24px;">${tasksHtml}</div>

        <div style="padding:12px;border-radius:8px;background:#fff8eb;border:1px solid #ffdb91;font-size:12px;color:#713d1e;line-height:1.5;">
          <strong>Notice:</strong> This meeting was recorded and AI-summarised using MeetMind AI. Please verify details and deadlines with the meeting host.
        </div>
      </div>
      <div style="background:#f3f8f7;padding:12px 24px;font-size:12px;color:#607f7f;text-align:center;">
        Sent by MeetMind AI to ${escapeHtml(recipientEmail)}
      </div>
    </div>
  </body>
</html>`;

  return { subject, text: textParts.join("\n"), html };
}

function tasksForAttendee(tasks = [], email) {
  const normalized = String(email || "").trim().toLowerCase();
  return tasks.filter(
    (task) => task.assigneeEmail && task.assigneeEmail.trim().toLowerCase() === normalized,
  );
}

async function sendMeetingEmails({ meeting, tasks = [], onlyEmails = null }) {
  const { user, fromName, delayMs } = getSmtpConfig();
  const transporter = createTransporter();

  let recipients = Array.isArray(meeting.attendees) ? meeting.attendees : [];
  if (Array.isArray(onlyEmails) && onlyEmails.length) {
    const allowed = new Set(onlyEmails.map((e) => e.trim().toLowerCase()));
    recipients = recipients.filter((a) => allowed.has(a.email.trim().toLowerCase()));
  }

  const results = [];
  for (let index = 0; index < recipients.length; index += 1) {
    const attendee = recipients[index];
    const personalTasks = tasksForAttendee(tasks, attendee.email);
    const { subject, text, html } = buildAttendeeEmail({
      meeting,
      recipientName: attendee.name,
      recipientEmail: attendee.email,
      tasks: personalTasks,
      isTest: false,
    });

    try {
      await transporter.sendMail({
        from: `"${fromName}" <${user}>`,
        to: attendee.email,
        subject,
        text,
        html,
      });
      results.push({
        email: attendee.email,
        name: attendee.name,
        status: "sent",
        error: "",
        sentAt: new Date(),
      });
    } catch (error) {
      results.push({
        email: attendee.email,
        name: attendee.name,
        status: "failed",
        error: String(error?.message || "Failed to send email.").slice(0, 500),
        sentAt: new Date(),
      });
    }

    if (index < recipients.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }

  return results;
}

async function sendTestEmail({ meeting, tasks = [], user }) {
  const { user: smtpUser, fromName } = getSmtpConfig();
  const transporter = createTransporter();
  const firstAttendee = meeting.attendees?.[0];
  const sampleTasks = firstAttendee ? tasksForAttendee(tasks, firstAttendee.email) : tasks;

  const { subject, text, html } = buildAttendeeEmail({
    meeting,
    recipientName: user.name || "Host",
    recipientEmail: user.email,
    tasks: sampleTasks,
    isTest: true,
  });

  await transporter.sendMail({
    from: `"${fromName}" <${smtpUser}>`,
    to: user.email,
    subject,
    text,
    html,
  });

  return { sentTo: user.email, sentAt: new Date() };
}

module.exports = {
  isSmtpConfigured,
  buildAttendeeEmail,
  tasksForAttendee,
  sendMeetingEmails,
  sendTestEmail,
};
