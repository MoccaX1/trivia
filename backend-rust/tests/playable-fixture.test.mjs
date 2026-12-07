import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { io } = createRequire(
  new URL("../../frontend/package.json", import.meta.url),
)("socket.io-client");
const matchId = "fixture-match";

function onceWithTimeout(
  socket,
  event,
  predicate = () => true,
  timeout = 3000,
) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, receive);
      reject(new Error("Timed out waiting for " + event));
    }, timeout);
    function receive(value) {
      if (!predicate(value)) return;
      clearTimeout(timer);
      socket.off(event, receive);
      resolve(value);
    }
    socket.on(event, receive);
  });
}

test(
  "playable fixture publishes a private first question and a timed result",
  { timeout: 18_000 },
  async (t) => {
    const port = Number(process.env.TRIVIA_RUST_PORT);
    assert.ok(
      Number.isInteger(port) && port > 0 && port <= 65535,
      "Set TRIVIA_RUST_PORT",
    );
    const socket = io("http://127.0.0.1:" + port + "/fixture", {
      autoConnect: false,
      reconnection: false,
      timeout: 3000,
    });
    t.after(() => socket.disconnect());
    const connected = new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    socket.connect();

    if (process.env.TRIVIA_EXPECT_FIXTURE_DISABLED === "1") {
      await assert.rejects(connected, /Invalid namespace/i);
      return;
    }

    await connected;
    const lobby = onceWithTimeout(socket, "LobbySnapshot");
    const opened = onceWithTimeout(
      socket,
      "MatchSnapshot",
      (snapshot) => snapshot.version === 3,
    );
    const answerable = onceWithTimeout(
      socket,
      "MatchSnapshot",
      (snapshot) => snapshot.version === 4,
    );
    const revealed = onceWithTimeout(
      socket,
      "MatchSnapshot",
      (snapshot) => snapshot.phase === "REVEAL",
      14_000,
    );
    const ack = (event, commandId, payload) =>
      socket.timeout(3000).emitWithAck(event, { commandId, payload });
    const join = await ack("JoinMatch", "join", { matchId });
    assert.deepEqual(join, {
      commandId: "join",
      matchId,
      status: "accepted",
      version: 2,
    });
    assert.equal((await lobby).phase, "WAITING");
    const first = await opened;
    assert.equal(first.phase, "QUESTION_OPEN");
    assert.equal(first.state.questionCount, 10);
    assert.equal(first.state.questionNumber, 1);
    assert.ok(first.state.remainingMs > 0 && first.state.remainingMs <= 10_000);
    assert.equal(Object.hasOwn(first.state, "ownSubmission"), false);
    assert.equal(Object.hasOwn(first.state.question, "correctChoiceId"), false);

    const questionId = first.state.question.questionId;
    const answer = await ack("SubmitAnswer", "answer", {
      matchId,
      questionId,
      choiceId: "demo-q1-c1",
    });
    assert.deepEqual(answer, {
      commandId: "answer",
      matchId,
      status: "accepted",
      version: 4,
    });
    const updated = await answerable;
    assert.equal(updated.state.ownSubmission.attemptCount, 1);
    assert.equal(
      Object.hasOwn(updated.state.question, "correctChoiceId"),
      false,
    );
    const result = await revealed;
    assert.equal(result.version, 5);
    assert.equal(result.state.question.correctChoiceId, "demo-q1-c1");
    assert.equal(result.state.ownResult.correct, true);
    assert.equal(result.state.ownResult.attemptCount, 1);
    const elapsed = updated.state.ownSubmission.finalAnsweredMs;
    assert.equal(result.state.ownResult.finalAnsweredMs, elapsed);
    assert.equal(
      result.state.ownResult.questionScore.scoreUnits,
      (30_000_000n + BigInt(10_000 - elapsed) * 3000n).toString(),
    );
  },
);
