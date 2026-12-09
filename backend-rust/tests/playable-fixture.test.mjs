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
  "playable fixture completes ten questions with one terminal snapshot",
  { timeout: 190_000 },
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
    const terminalSnapshots = [];
    socket.on("MatchSnapshot", (snapshot) => {
      if (snapshot.phase === "FINISHED") terminalSnapshots.push(snapshot);
    });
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
    let total = 30_000_000n + BigInt(10_000 - elapsed) * 3000n;
    assert.equal(
      result.state.ownResult.questionScore.scoreUnits,
      total.toString(),
    );

    let previous = result;
    for (let question = 2; question <= 10; question++) {
      const open = await onceWithTimeout(
        socket,
        "MatchSnapshot",
        () => true,
        8000,
      );
      assert.equal(open.phase, "QUESTION_OPEN");
      assert.equal(open.version, previous.version + 1);
      assert.equal(open.state.questionNumber, question);
      assert.equal(open.state.question.questionId, "demo-q" + question);
      assert.equal(open.state.remainingMs, 10_000);
      assert.equal(Object.hasOwn(open.state, "ownSubmission"), false);
      assert.equal(
        Object.hasOwn(open.state.question, "correctChoiceId"),
        false,
      );
      assert.equal(
        open.state.participants[1].score.scoreUnits,
        total.toString(),
      );
      assert.ok(
        Date.parse(open.state.deadlineAt) >=
          Date.parse(previous.state.revealEndsAt) + 10_000,
      );

      let lastVersion = open.version;
      const reveal = onceWithTimeout(
        socket,
        "MatchSnapshot",
        (item) => item.phase === "REVEAL",
        14_000,
      );
      if (question === 2) {
        const stale = await ack("SubmitAnswer", "stale", {
          matchId,
          questionId,
          choiceId: "demo-q1-c1",
        });
        assert.equal(stale.error.code, "QUESTION_NOT_CURRENT");
        const submission = onceWithTimeout(
          socket,
          "MatchSnapshot",
          (item) => item.version === open.version + 1,
        );
        const accepted = await ack("SubmitAnswer", "second", {
          matchId,
          questionId: "demo-q2",
          choiceId: "demo-q2-c2",
        });
        assert.equal(accepted.status, "accepted");
        assert.equal(accepted.version, ++lastVersion);
        const updated = await submission;
        assert.equal(updated.state.ownSubmission.attemptCount, 1);
        const elapsed = updated.state.ownSubmission.finalAnsweredMs;
        total += 30_000_000n + BigInt(10_000 - elapsed) * 3000n;
      }
      previous = await reveal;
      assert.equal(previous.version, lastVersion + 1);
      assert.equal(previous.state.questionNumber, question);
      assert.equal(
        previous.state.participants[1].score.scoreUnits,
        total.toString(),
      );
      assert.equal(
        previous.state.ownResult.attemptCount,
        question === 2 ? 1 : 0,
      );
      assert.ok(
        Date.parse(previous.state.revealEndsAt) >=
          Date.parse(open.state.deadlineAt) + 5000,
      );
    }
    const final = await onceWithTimeout(
      socket,
      "MatchSnapshot",
      () => true,
      8000,
    );
    assert.deepEqual(final, {
      matchId,
      version: previous.version + 1,
      phase: "FINISHED",
      state: { participants: previous.state.participants },
    });
    const rejected = await ack("SubmitAnswer", "finished", {
      matchId,
      questionId: "demo-q10",
      choiceId: "demo-q10-c1",
    });
    assert.deepEqual(rejected, {
      commandId: "finished",
      status: "rejected",
      matchId,
      version: final.version,
      error: { code: "MATCH_FINISHED" },
    });
    assert.deepEqual(terminalSnapshots, [final]);
  },
);
