import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { get } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:tls";

const requireFrontend = createRequire(
  new URL("../../frontend/package.json", import.meta.url),
);
const { io } = requireFrontend("socket.io-client");

function requestHealth(url, ca) {
  return new Promise((resolve, reject) => {
    get(url, { ca, timeout: 1_000 }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, body }));
    })
      .on("timeout", function () {
        this.destroy(new Error("Health request timed out"));
      })
      .on("error", reject);
  });
}

test(
  "Laravel health and native Socket.IO ACKs share one HTTPS origin",
  { timeout: 20_000 },
  async (t) => {
    assert.equal(
      requireFrontend("socket.io-client/package.json").version,
      "4.8.4",
    );
    const port = Number(process.env.TRIVIA_RUST_PORT);
    assert.ok(
      Number.isInteger(port) && port > 0 && port <= 65535,
      "Set TRIVIA_RUST_PORT",
    );

    const directory = await mkdtemp(join(tmpdir(), "trivia-rust-tls-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const certPath = join(directory, "cert.pem");
    const keyPath = join(directory, "key.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-out",
        certPath,
        "-keyout",
        keyPath,
      ],
      { stdio: "pipe" },
    );
    const [cert, key] = await Promise.all([
      readFile(certPath),
      readFile(keyPath),
    ]);

    const connections = new Set();
    const proxy = createServer({ cert, key }, (client) => {
      const upstream = connect({ host: "127.0.0.1", port });
      connections.add(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.once("close", () => {
        connections.delete(client);
        upstream.destroy();
      });
      upstream.once("close", () => client.end());
      client.pipe(upstream).pipe(client);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(() => {
      for (const client of connections) client.destroy();
      return new Promise((resolve) => proxy.close(resolve));
    });
    const origin = `https://127.0.0.1:${proxy.address().port}`;

    let health;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        health = await requestHealth(`${origin}/health`, cert);
        break;
      } catch (error) {
        if (attempt === 19) throw error;
        await delay(100);
      }
    }
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { status: "ok" });

    const socket = io(origin, {
      autoConnect: false,
      reconnection: false,
      timeout: 4_000,
      ca: cert,
      withCredentials: true,
    });
    t.after(() => socket.disconnect());
    const connected = new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    socket.connect();
    const engine = socket.io.engine;
    assert.equal(engine.transport.name, "polling");
    const upgraded = new Promise((resolve, reject) => {
      engine.once("upgrade", resolve);
      engine.once("upgradeError", reject);
    });
    const [, transport] = await Promise.all([connected, upgraded]);
    assert.equal(transport.name, "websocket");

    assert.deepEqual(
      await socket.timeout(2_000).emitWithAck("JoinMatch", {
        commandId: "join-probe",
        payload: { matchId: "missing-match" },
      }),
      {
        commandId: "join-probe",
        status: "rejected",
        matchId: "missing-match",
        error: { code: "MATCH_NOT_FOUND" },
      },
    );
    assert.deepEqual(
      await socket.timeout(2_000).emitWithAck("JoinMatch", {
        commandId: "invalid-probe",
        payload: { matchId: " " },
      }),
      {
        commandId: "invalid-probe",
        status: "error",
        error: { code: "INVALID_REQUEST" },
      },
    );
  },
);
