import { readFileSync } from 'node:fs';
import Fastify, { LogController } from 'fastify';
import type { Writable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from 'socket.io';
import { installAuthentication } from './authentication.js';
import type { Authentication } from './authentication.js';
import { allowedOrigin, allowedSocketRequest, sessionToken } from './auth-policy.js';
import { installLobbyGateway } from './lobby-gateway.js';
import type { LobbyRuntime } from './lobby-gateway.js';
import type { MatchCompletions } from '../application/match-completions.js';
import type { HistoryReader } from '../application/history.js';
import { installHistory } from './history.js';

export function createServer({
  logger = false,
  auth,
  lobby,
  completions,
  history,
}: {
  logger?: boolean | { level: string; stream?: Writable };
  auth?: Authentication;
  lobby?: LobbyRuntime;
  completions?: MatchCompletions;
  history?: HistoryReader;
} = {}) {
  if (lobby && !auth) throw new TypeError('Lobby requires authentication');
  if (history && !auth) throw new TypeError('History requires authentication');
  const http = Fastify({
    logger: logger
      ? {
          ...(typeof logger === 'object' ? logger : {}),
          redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
        }
      : false,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: auth?.policy.trustProxy ?? false,
    return503OnClosing: true,
    routerOptions: {
      // Decoding can fail before route hooks exist. Reject globally without
      // inspecting/decoding the path or inventing an authenticated route identity.
      onBadUrl: (_path, _request, response) => {
        response.writeHead(400, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify({ code: 'INVALID_REQUEST' }));
      },
    },
  });
  const existingCloseListeners = new Set(http.server.listeners('close'));
  const realtime = new Server(http.server, {
    serveClient: false,
    cors: {
      origin: (value, callback) => callback(null, !!auth && allowedOrigin(auth.policy, value)),
      credentials: true,
      allowedHeaders: ['Content-Type'],
    },
    allowRequest: (request, callback) =>
      callback(null, !!auth && allowedSocketRequest(auth.policy, request)),
  });
  // Engine.IO middleware also covers subsequent polling/upgrade requests, where
  // allowRequest alone only protects initial connection establishment.
  realtime.engine.use(
    (request: IncomingMessage, _response: ServerResponse, next: (error?: Error) => void) => {
      if (!auth || !allowedSocketRequest(auth.policy, request))
        return next(new Error('ORIGIN_FORBIDDEN'));
      if (request.headers.origin !== undefined) return next();
      // The narrow metadata exception additionally requires a live session on
      // every GET (including existing Engine.IO sids), without refreshing idle.
      void auth.sessions
        .resolve(sessionToken(request.headers.cookie, auth.policy))
        .then((player) => next(player ? undefined : new Error('UNAUTHENTICATED')))
        .catch(() => next(new Error('AUTH_UNAVAILABLE')));
    },
  );
  http.setErrorHandler((error, request, reply) => {
    const code =
      error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : 500;
    const status = typeof code === 'number' && code >= 400 && code < 500 ? code : 500;
    if (status === 500) request.log.error({ code: 'HTTP_INTERNAL_FAILURE' }, 'HTTP request failed');
    reply.code(status).send({
      code:
        status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : status === 500
            ? 'INTERNAL_ERROR'
            : 'INVALID_REQUEST',
    });
  });
  if (auth) installAuthentication(http, realtime, auth);
  else realtime.use((_socket, next) => next(new Error('UNAUTHENTICATED')));
  if (auth && history) installHistory(http, auth, history);
  const closeLobby =
    auth && lobby
      ? installLobbyGateway(realtime, auth, lobby, (code, matchId) =>
          http.log.error({ code, matchId }, 'Lobby operation unavailable'),
        )
      : undefined;
  const diagnostics =
    process.env.TRIVIA_DEV_BACKENDS === '1' &&
    (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
      ? new Server(http.server, {
          path: '/diag/socket.io',
          serveClient: false,
          maxHttpBufferSize: 1024,
          destroyUpgrade: false,
        })
      : undefined;
  diagnostics?.of('/diagnostics').on('connection', (socket) => {
    socket.on('diag:echo', (value: unknown, ack: unknown) => {
      if (typeof ack !== 'function' || !value || typeof value !== 'object') return;
      const { requestId, payload } = value as Record<string, unknown>;
      if (
        Object.keys(value).length === 2 &&
        typeof requestId === 'string' &&
        requestId.length >= 1 &&
        requestId.length <= 64 &&
        !/[^a-zA-Z0-9-]/.test(requestId) &&
        typeof payload === 'string' &&
        payload.length >= 1 &&
        payload.length <= 64 &&
        !/[^a-zA-Z0-9 -]/.test(payload)
      )
        ack({ requestId, payload });
    });
  });
  // Close both Engine.IO listeners before Fastify drains upgraded connections.
  if (diagnostics) {
    const packageInfo = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    let info: unknown = {
      version: packageInfo.version,
      buildId: null,
      builtAt: null,
      gitSha: null,
      dirty: null,
    };
    try {
      info = JSON.parse(
        readFileSync(new URL('../build-info.json', import.meta.url), 'utf8'),
      ) as unknown;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    http.get('/version', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return info;
    });
  }
  const realtimeCloseListeners = http.server
    .listeners('close')
    .filter((listener) => !existingCloseListeners.has(listener)) as Array<() => void>;
  for (const listener of realtimeCloseListeners) http.server.off('close', listener);

  // Liveness only: no gameplay, identity, or database facts are exposed.
  http.get('/health', async () => ({ status: 'ok' }));

  // Upgraded sockets must close before Fastify drains its shared HTTP server.
  http.addHook('preClose', async () => {
    closeLobby?.();
    try {
      await lobby?.coordinator.shutdown();
      await completions?.close();
    } finally {
      await auth?.registration?.close();
      auth?.login.close();
      try {
        await auth?.sessions.close();
      } finally {
        for (const listener of realtimeCloseListeners) listener.call(http.server);
      }
    }
  });
  http.addHook('onClose', async () => {
    // Fastify owns the HTTP listener. Socket.IO.close() would close it (and
    // Engine.IO) again. The skeleton uses only the default namespace/adapter.
    await realtime.sockets.adapter.close();
    await diagnostics?.of('/diagnostics').adapter.close();
  });

  return http;
}
