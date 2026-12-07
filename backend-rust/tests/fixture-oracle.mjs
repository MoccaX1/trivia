// Run with backend's tsx loader. Stdout is the transcript for the Rust test.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { LoginService } from "../../backend/src/application/login.ts";
import { MatchCoordinator } from "../../backend/src/application/match-coordinator.ts";
import { MemorySessionStore } from "../../backend/src/application/sessions.ts";
import { readAuthPolicy } from "../../backend/src/transport/auth-policy.ts";
import { createServer } from "../../backend/src/transport/server.ts";

const { io } = createRequire(
  new URL("../../backend/package.json", import.meta.url),
)("socket.io-client");
const matchId = "fixture-match";
const questionId = "demo-q1";
const host = {
  id: "00000000-0000-4000-8000-000000000001",
  displayName: "Fixture Host",
};
const player = {
  id: "00000000-0000-4000-8000-000000000002",
  displayName: "Fixture Player",
};
const command = (socket, event, value) =>
  socket.timeout(2000).emitWithAck(event, value);
const envelope = (commandId, payload) => ({ commandId, payload });
const answer = (at, id, choice, expected, changed = false) => ({
  at,
  event: "SubmitAnswer",
  value: envelope(id, { matchId, questionId, choiceId: "demo-q1-c" + choice }),
  expected,
  changed,
});

const timelines = [
  {
    name: "correct at last millisecond, exact deadline rejected",
    award: "30003000",
    steps: [
      answer(10_999, "last-ms", 1, "accepted", true),
      answer(11_000, "deadline", 1, "ANSWER_WINDOW_CLOSED"),
    ],
  },
  {
    name: "three attempts, no-op, replay and limit",
    award: "13000000",
    steps: [
      answer(2000, "first", 2, "accepted", true),
      answer(3000, "invalid", 9, "INVALID_CHOICE"),
      answer(4000, "second", 3, "accepted", true),
      answer(5000, "third", 3, "accepted"),
      answer(10_000, "correct", 1, "accepted", true),
      answer(10_001, "limit", 2, "MAX_ATTEMPTS_EXCEEDED"),
      answer(10_002, "no-op", 1, "accepted"),
      answer(10_003, "first", 2, "accepted"),
    ],
  },
  {
    name: "wrong answer",
    award: "0",
    steps: [answer(1100, "wrong", 2, "accepted", true)],
  },
  {
    name: "no answer at deadline",
    award: "0",
    steps: [answer(11_000, "late", 1, "ANSWER_WINDOW_CLOSED")],
  },
];

async function capture(timeline) {
  let now = 1000;
  const tasks = new Map();
  const clock = { now: () => now };
  const scheduler = {
    schedule(at, callback) {
      const token = Symbol();
      tasks.set(token, { at, callback });
      return () => tasks.delete(token);
    },
  };
  const sessions = new MemorySessionStore(clock, scheduler);
  const coordinator = new MatchCoordinator(clock, scheduler, () => matchId);
  const origin = "http://localhost";
  const server = createServer({
    auth: {
      policy: readAuthPolicy({
        AUTH_COOKIE_MODE: "loopback",
        AUTH_PUBLIC_ORIGIN: origin,
        AUTH_ORIGINS: origin,
      }),
      login: new LoginService(
        { findCredentialByUsername: async () => null },
        clock.now,
      ),
      sessions,
    },
    lobby: {
      coordinator,
      clock,
      players: {
        findPlayerById: async (id) =>
          [host, player].find((profile) => profile.id === id) ?? null,
      },
    },
  });
  const sockets = [];
  const events = [];
  const transcript = [];
  async function connect(profile) {
    const token = await sessions.create(profile);
    const socket = io(address, {
      autoConnect: false,
      reconnection: false,
      transports: ["websocket"],
      timeout: 2000,
      extraHeaders: { Origin: origin, Cookie: "trivia_session=" + token },
    });
    sockets.push(socket);
    const connected = new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    socket.connect();
    await connected;
    return socket;
  }
  function nextSnapshot(socket, event) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.off(event, receive);
        reject(new Error("Timed out waiting for " + event));
      }, 2000);
      function receive(snapshot) {
        clearTimeout(timeout);
        resolve(snapshot);
      }
      socket.once(event, receive);
    });
  }
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  try {
    const hostSocket = await connect(host);
    const playerSocket = await connect(player);
    for (const event of ["LobbySnapshot", "MatchSnapshot"])
      playerSocket.on(event, (snapshot) => events.push([event, snapshot]));
    assert.equal(
      (await command(hostSocket, "CreateMatch", envelope("seed", {}))).status,
      "accepted",
    );
    const lobby = nextSnapshot(playerSocket, "LobbySnapshot");
    const join = envelope("join", { matchId });
    const ack = await command(playerSocket, "JoinMatch", join);
    assert.deepEqual(ack, {
      commandId: "join",
      matchId,
      status: "accepted",
      version: 2,
    });
    await lobby;
    const opened = nextSnapshot(playerSocket, "MatchSnapshot");
    assert.equal(
      (await command(hostSocket, "StartMatch", envelope("start", { matchId })))
        .status,
      "accepted",
    );
    await opened;
    transcript.push({
      at: now,
      event: "JoinMatch",
      value: join,
      ack,
      events: events.splice(0),
    });

    const steps = [
      {
        at: 1000,
        event: "JoinMatch",
        value: envelope("unknown", { matchId: "unknown" }),
        expected: "MATCH_NOT_FOUND",
      },
      {
        at: 1000,
        event: "SubmitAnswer",
        value: envelope("spoof", {
          matchId,
          questionId,
          choiceId: "demo-q1-c1",
          playerId: player.id,
        }),
        expected: "INVALID_REQUEST",
      },
      ...timeline.steps,
    ];
    for (const step of steps) {
      now = step.at;
      const changed = step.changed
        ? nextSnapshot(playerSocket, "MatchSnapshot")
        : undefined;
      const result = await command(playerSocket, step.event, step.value);
      assert.equal(result.error?.code ?? result.status, step.expected);
      if (changed) await changed;
      else await command(playerSocket, "JoinMatch", {});
      assert.equal(events.length, step.changed ? 1 : 0);
      transcript.push({ ...step, ack: result, events: events.splice(0) });
    }

    now = 11_000;
    const reveal = nextSnapshot(playerSocket, "MatchSnapshot");
    const deadline = [...tasks.values()].find(({ at }) => at === now);
    assert.ok(deadline);
    deadline.callback();
    const result = await reveal;
    assert.equal(result.phase, "REVEAL");
    assert.equal(
      result.state.ownResult.questionScore.scoreUnits,
      timeline.award,
    );
    for (const step of transcript)
      for (const [, snapshot] of step.events)
        assert.doesNotMatch(
          JSON.stringify(snapshot),
          /correctChoiceId|privateSubmissions/,
        );
    transcript.push({ at: now, event: "reveal", events: events.splice(0) });
    now++;
    const after = answer(now, "after-reveal", 1, "INVALID_MATCH_PHASE");
    const rejected = await command(playerSocket, after.event, after.value);
    assert.equal(rejected.error?.code, after.expected);
    await command(playerSocket, "JoinMatch", {});
    assert.equal(events.length, 0);
    transcript.push({ ...after, ack: rejected, events: [] });
    return { name: timeline.name, transcript };
  } finally {
    for (const socket of sockets) socket.disconnect();
    await server.close();
  }
}

const results = [];
for (const timeline of timelines) results.push(await capture(timeline));
console.log(JSON.stringify(results));
