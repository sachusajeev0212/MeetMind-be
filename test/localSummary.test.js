const test = require("node:test");
const assert = require("node:assert/strict");
const { formatSummary, groundSummary, splitText } = require("../src/services/localSummary");

test("formatSummary returns key points and only explicit action statements", () => {
  const parsed = formatSummary(
    " Decisions made. Next steps are clear. ",
    "Alice will publish the notes. The meeting starts next week.",
  );

  assert.equal(parsed.summary, "Decisions made. Next steps are clear.");
  assert.deepEqual(parsed.keyPoints, ["Decisions made.", "Next steps are clear."]);
  assert.deepEqual(parsed.actionItems, [{
    text: "Alice will publish the notes.",
    assignee: "",
    dueDate: null,
  }]);
});

test("formatSummary rejects an empty model result", () => {
  assert.throws(() => formatSummary("  ", "Some transcript."), /empty summary/i);
});

test("groundSummary only returns statements present in the transcript", () => {
  const transcript = [
    "The team met to review the product launch.",
    "Alice will send the updated draft tomorrow.",
    "Bob will prepare the customer FAQ.",
  ].join(" ");
  const modelOutput = "Alice will prepare the customer FAQ and updated draft, while the team will also coordinate a launch package and complete its customer communications before the product announcement next week. This will ensure that all stakeholders are aligned and ready for the launch.";

  assert.equal(
    groundSummary(transcript, modelOutput),
    "Alice will send the updated draft tomorrow. Bob will prepare the customer FAQ.",
  );
});

test("splitText respects the model input size while preserving all transcript text", () => {
  const transcript = `${"First sentence. ".repeat(120)}Final sentence.`;
  const chunks = splitText(transcript, 200);

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 200));
  assert.equal(chunks.join(" "), transcript.trim().replace(/\s+/g, " "));
});
