import { Component, DestroyRef, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { io } from 'socket.io-client';
import { frontendBuild, isBuildInformation, type BuildInformation } from './build-information.js';

interface Echo {
  requestId: string;
  payload: string;
}

const timeout = 3000;
const elapsed = (start: number) => Math.round(performance.now() - start);
const describe = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

export function matchesEcho(reply: unknown, expected: Echo): boolean {
  return (
    !!reply &&
    typeof reply === 'object' &&
    Object.keys(reply).length === 2 &&
    'requestId' in reply &&
    reply.requestId === expected.requestId &&
    'payload' in reply &&
    reply.payload === expected.payload
  );
}

function waitFor<T>(
  abort: AbortSignal,
  failure: string,
  subscribe: (resolve: (value: T) => void, reject: (error: Error) => void) => void,
): Promise<T> {
  let cleanup = () => {};
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new Error('Probe cancelled'));
    const timer = setTimeout(() => reject(new Error(failure)), timeout);
    abort.addEventListener('abort', cancel, { once: true });
    cleanup = () => {
      clearTimeout(timer);
      abort.removeEventListener('abort', cancel);
    };
    if (abort.aborted) cancel();
    else subscribe(resolve, reject);
  }).finally(() => cleanup());
}

function panel(id: 'typescript' | 'rust', label: string) {
  return {
    id,
    label,
    running: signal(false),
    versionRequest: 0,
    version: signal<BuildInformation | 'Loading…' | 'Unavailable'>('Loading…'),
    health: signal('Ready'),
    socket: signal('Ready'),
    upgrade: signal('Ready'),
    echo: signal('Ready'),
  };
}

@Component({
  selector: 'app-diagnostics',
  imports: [RouterLink],
  styles: [
    `
      table {
        width: 100%;
        table-layout: fixed;
        text-align: left;
        overflow-wrap: anywhere;
      }
    `,
  ],
  template: `
    <h1>Backend diagnostics</h1>
    <p><a routerLink="/login">Back to sign in</a></p>
    <section aria-labelledby="version-title">
      <h2 id="version-title">Version information</h2>
      <table>
        <thead>
          <tr>
            <th scope="col">Component</th>
            <th scope="col">Version</th>
            <th scope="col">Build ID</th>
            <th scope="col">Built at (UTC)</th>
            <th scope="col">Git</th>
          </tr>
        </thead>
        <tbody>
          @for (row of versionRows(); track row.label) {
            <tr>
              <th scope="row">{{ row.label }}</th>
              @if (asBuild(row.info); as info) {
                <td>{{ info.version }}</td>
                <td>{{ info.buildId ?? 'Unstamped' }}</td>
                <td>{{ info.builtAt ?? 'Unknown' }}</td>
                <td>
                  {{ info.gitSha ?? 'Unknown SHA' }} ·
                  {{ info.dirty === null ? 'unknown state' : info.dirty ? 'dirty' : 'clean' }}
                </td>
              } @else {
                <td colspan="4">{{ row.info }}</td>
              }
            </tr>
          }
        </tbody>
      </table>
    </section>
    <button type="button" (click)="runBoth()" [disabled]="panels.some(isRunning)">Run both</button>
    @for (target of panels; track target.id) {
      <section [attr.aria-label]="target.label">
        <h2>{{ target.label }}</h2>
        <button type="button" (click)="run(target)" [disabled]="target.running()">
          Run {{ target.label }}
        </button>
        <dl aria-live="polite">
          <dt>HTTP health</dt>
          <dd>{{ target.health() }}</dd>
          <dt>Socket.IO connection</dt>
          <dd>{{ target.socket() }}</dd>
          <dt>Polling to WebSocket</dt>
          <dd>{{ target.upgrade() }}</dd>
          <dt>Echo ACK</dt>
          <dd>{{ target.echo() }}</dd>
        </dl>
      </section>
    }
  `,
})
export class Diagnostics {
  protected readonly panels = [panel('typescript', 'TypeScript'), panel('rust', 'Rust')];
  protected readonly isRunning = (target: ReturnType<typeof panel>) => target.running();
  private readonly active = new Set<AbortController>();

  constructor() {
    const initial = new AbortController();
    this.active.add(initial);
    void Promise.all(this.panels.map((target) => this.loadVersion(target, initial.signal))).finally(
      () => this.active.delete(initial),
    );
    inject(DestroyRef).onDestroy(() => {
      for (const controller of this.active) controller.abort();
    });
  }

  protected asBuild(info: BuildInformation | string): BuildInformation | undefined {
    return typeof info === 'string' ? undefined : info;
  }

  protected versionRows() {
    return [
      { label: 'Angular bundle', info: frontendBuild },
      ...this.panels.map((target) => ({ label: target.label + ' API', info: target.version() })),
    ];
  }

  private async loadVersion(target: ReturnType<typeof panel>, signal: AbortSignal): Promise<void> {
    const request = ++target.versionRequest;
    const publish = (value: BuildInformation | 'Unavailable') => {
      if (target.versionRequest === request && !signal.aborted) target.version.set(value);
    };
    target.version.set('Loading…');
    try {
      const response = await fetch('/dev-backends/' + target.id + '/version', {
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        publish('Unavailable');
        return;
      }
      const value: unknown = await response.json();
      publish(isBuildInformation(value) ? value : 'Unavailable');
    } catch {
      publish('Unavailable');
    }
  }

  protected runBoth(): void {
    for (const target of this.panels) void this.run(target);
  }

  protected async run(target: ReturnType<typeof panel>): Promise<void> {
    if (target.running()) return;
    target.running.set(true);
    target.health.set('Checking…');
    target.socket.set('Connecting…');
    target.upgrade.set('Waiting for polling…');
    target.echo.set('Waiting for connection…');
    const controller = new AbortController();
    this.active.add(controller);
    const path = '/dev-backends/' + target.id;
    const version = this.loadVersion(target, controller.signal);
    const healthStart = performance.now();
    const health = fetch(path + '/health', {
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
    })
      .then(async (response) => {
        const status = 'HTTP ' + response.status + ' · ' + elapsed(healthStart) + ' ms';
        target.health.set(status);
        if (!response.ok) await response.body?.cancel();
        else if ((await response.json())?.status !== 'ok')
          target.health.set(status + ' · Invalid response');
      })
      .catch((error: unknown) => target.health.set('Error: ' + describe(error)));

    const socket = io('/diagnostics', {
      path: path + '/socket.io',
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      transports: ['polling', 'websocket'],
      timeout,
    });
    try {
      const connected = waitFor<void>(
        controller.signal,
        'Connection timed out',
        (resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('connect_error', reject);
        },
      );
      socket.connect();
      const engine = socket.io.engine;
      const startedPolling = engine.transport.name === 'polling';
      const upgrade = new AbortController();
      const upgraded = waitFor<boolean>(
        AbortSignal.any([controller.signal, upgrade.signal]),
        'WebSocket upgrade timed out',
        (resolve, reject) => {
          engine.once('upgrade', (transport: { name: string }) =>
            resolve(startedPolling && transport.name === 'websocket'),
          );
          engine.once('upgradeError', reject);
        },
      ).then(
        (passed) =>
          target.upgrade.set(
            passed ? 'Passed · WebSocket' : 'Failed · polling upgrade was not observed',
          ),
        (error: unknown) => target.upgrade.set('Failed · WebSocket upgrade: ' + describe(error)),
      );
      try {
        await connected;
        target.socket.set('Connected');
        const start = performance.now();
        const echo: Echo = { requestId: crypto.randomUUID(), payload: 'Trivia diagnostics' };
        const response = await waitFor<unknown>(
          controller.signal,
          'Echo ACK timed out',
          (resolve, reject) => {
            socket.timeout(timeout).emitWithAck('diag:echo', echo).then(resolve, reject);
          },
        ).then(
          (reply) =>
            matchesEcho(reply, echo)
              ? 'Verified · ' + elapsed(start) + ' ms'
              : 'Failed · ACK mismatch',
          (error: unknown) => 'Failed · ' + describe(error),
        );
        target.echo.set(response);
      } catch (error) {
        target.socket.set('Failed · ' + describe(error));
        target.echo.set('Skipped · no connection');
        upgrade.abort();
      }
      await upgraded;
    } finally {
      socket.disconnect();
      socket.removeAllListeners();
      await Promise.all([health, version]);
      this.active.delete(controller);
      target.running.set(false);
    }
  }
}
