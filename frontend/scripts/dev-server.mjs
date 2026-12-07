import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { spawn } from 'node:child_process';
import httpProxy from 'http-proxy';
import configuration from '../proxy.conf.mjs';

// Angular's pre-proxy middleware throws on malformed URLs. Terminate TLS here so
// backend paths reach Fastify directly, without adding a separate Docker service.
const [[, backendOptions]] = Object.entries(configuration);
const backend = httpProxy.createProxyServer(backendOptions);
const angularPort = Number(process.env.TRIVIA_ANGULAR_PORT ?? 4201);
const httpsPort = Number(process.env.TRIVIA_HTTPS_PORT ?? 4200);
const angular = httpProxy.createProxyServer({
  target: `http://127.0.0.1:${angularPort}`,
  ws: true,
});
backendOptions.configure(backend);
const productionPreview = process.argv[2] === '--production-preview';
const preview = productionPreview || process.argv[2] === '--diagnostics-preview';
const diagnosticsEnabled = !productionPreview && process.env.TRIVIA_DEV_BACKENDS === '1';
const rust = httpProxy.createProxyServer({
  target: process.env.TRIVIA_RUST_PROXY_TARGET ?? 'http://rust:3000',
  ws: true,
});
for (const proxy of [backend, angular, rust]) {
  proxy.on('error', (_error, _request, response) => {
    if ('writeHead' in response && !response.headersSent) {
      response.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ code: 'DEVELOPMENT_PROXY_UNAVAILABLE' }));
    } else response.destroy();
  });
}

function destination(request) {
  // Decode for routing only. Forward the original URL unchanged to the backend.
  const path = decodeURI((request.url ?? '/').split('?')[0]);
  const probe =
    diagnosticsEnabled &&
    /^\/dev-backends\/(typescript|rust)\/(health|version|socket\.io\/)$/.exec(path);
  if (probe) {
    const [, target, endpoint] = probe;
    const query = request.url.slice(
      request.url.indexOf('?') === -1 ? request.url.length : request.url.indexOf('?'),
    );
    request.url =
      (target === 'typescript' && endpoint === 'socket.io/' ? '/diag/' : '/') + endpoint + query;
    delete request.headers.cookie;
    delete request.headers.authorization;
    return target === 'typescript' ? backend : rust;
  }
  return /^\/(auth|history|socket\.io)(\/|$)/.test(path) ? backend : angular;
}

const server = createServer(
  {
    key: readFileSync('.certs/localhost-key.pem'),
    cert: readFileSync('.certs/localhost.pem'),
  },
  (request, response) => {
    try {
      destination(request).web(request, response);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      response.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ code: 'INVALID_REQUEST' }));
    }
  },
);
server.on('upgrade', (request, socket, head) => {
  try {
    destination(request).ws(request, socket, head);
  } catch {
    socket.destroy();
  }
});
const child = spawn(
  process.execPath,
  preview
    ? [
        'node_modules/vite/bin/vite.js',
        'preview',
        '--host',
        '127.0.0.1',
        '--port',
        String(angularPort),
        '--strictPort',
        '--outDir',
        'dist/trivia/browser',
      ]
    : [
        'node_modules/@angular/cli/bin/ng.js',
        'serve',
        '--host',
        '127.0.0.1',
        '--port',
        String(angularPort),
        ...(diagnosticsEnabled ? ['--configuration', 'dev-backends'] : []),
        ...process.argv.slice(2),
      ],
  { stdio: 'inherit' },
);
server.listen(httpsPort, process.env.TRIVIA_HTTPS_HOST ?? '0.0.0.0', () =>
  console.log(`Trivia development HTTPS: https://localhost:${httpsPort}`),
);
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  child.kill('SIGTERM');
  server.close();
  server.closeAllConnections();
  backend.close();
  angular.close();
  rust.close();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
child.once('exit', (code) => {
  const expected = stopping;
  stop();
  process.exitCode = expected ? 0 : (code ?? 1);
});
