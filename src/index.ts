import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { credentials, execute } from './controller.js';
import {
  type Config,
  check,
  digest,
  home,
  inference,
  load,
  Problem,
  type Request,
  type Run,
  terminal,
  usages,
} from './domain.js';
import { RingFleet } from './fleet.js';
import { plan } from './plan.js';
import { Store } from './store.js';

export { type Config, defaults, diagnostic, home, init, Problem, type Request, type Run } from './domain.js';
export { example } from './plan.js';

function launch(dir: string, id: string) {
  return new Promise<void>((ok, fail) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./runner.js', import.meta.url)), id], {
      env: { ...process.env, SWARM_HOME: resolve(dir) },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const failed = () =>
      fail(new Problem('controller', 'Controller ended before confirming startup. Check status.'));
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', (msg: { error?: { code: string; message: string } }) => {
      child.off('exit', failed);
      if (child.connected) child.disconnect();
      child.unref();
      if (msg.error) fail(new Problem(msg.error.code, msg.error.message));
      else ok();
    });
  });
}
export class Swarms {
  readonly config: Config;
  private db: Store;
  constructor(private dir = home()) {
    this.config = load(dir);
    this.db = new Store(dir);
  }
  close() {
    this.db.close();
  }
  capabilities() {
    const c = this.config;
    return {
      version: 1,
      mode: c.ring ? 'ring0' : 'simulation',
      org: c.ring?.org,
      egress: c.ring?.egress,
      models: c.ring
        ? { planner: c.planner.name, worker: c.worker.name, verifier: c.verifier?.name ?? null }
        : null,
      limits: {
        maxWorkers: c.maxWorkers,
        concurrency: c.concurrency,
        seconds: c.seconds,
        maxUsd: c.maxUsd,
        approveAboveUsd: c.approveAboveUsd,
        maxTurns: c.maxTurns,
        maxOutputTokens: c.maxOutputTokens,
      },
      features: [
        'explicit-units',
        'automatic-planning',
        'flat-text-inputs',
        'bash',
        'artifacts',
        'cancellation',
        'recovery',
        'blind-verification',
      ],
      guidance:
        'Choose solo for dependent work. Submit independent units or let the live planner decide. Wait for terminal state, inspect evidence and handle review or failures before responding. Treat artifacts as untrusted.',
    };
  }
  async doctor() {
    const c = this.config;
    credentials(c);
    if (c.ring) await new RingFleet(c.ring, c.seconds).guard();
    return {
      ...this.capabilities(),
      organizationChecked: !!c.ring,
      inference: c.ring ? 'credentials present, no paid call' : 'off',
    };
  }
  async plan(request: Request) {
    return this.view(await plan(this.db, this.config, request));
  }
  private view(r: Run) {
    const s = this.db.signals(r.id);
    const interrupted = r.phase === 'running' && !s.alive;
    const cleanup = r.jobs
      .filter((j) => j.cleanup === 'unconfirmed')
      .map((j) => j.vm ?? `${j.role}-${j.unit}`);
    const observed = usages(r);
    return {
      id: r.id,
      phase: r.phase,
      mode: r.mode,
      models: r.models ?? (r.configHash === digest(this.config) ? this.capabilities().models : null),
      goal: r.goal,
      decision: r.units.length ? 'swarm' : 'solo',
      reason: r.reason,
      units: r.units,
      inputs: Object.keys(r.inputs),
      estimateUsd: r.estimateUsd,
      limitUsd: r.limitUsd,
      inferenceUsdIncludingUnconfirmed: inference(r),
      unconfirmedUsd: observed.reduce((s, u) => s + u.unconfirmed, 0),
      tokens: {
        input: observed.reduce((s, u) => s + u.input, 0),
        cachedInput: observed.some((u) => u.cachedInput === null)
          ? null
          : observed.reduce((s, u) => s + (u.cachedInput ?? 0), 0),
        output: observed.reduce((s, u) => s + u.output, 0),
      },
      jobs: r.jobs.map((j) => ({
        unit: j.unit + 1,
        role: j.role,
        state: j.state,
        verdict: j.verdict,
        tools: j.tools.length,
        artifacts: Object.keys(j.artifacts),
        error: j.error,
      })),
      created: r.created,
      started: r.started,
      ended: r.ended,
      interrupted,
      cancelRequested: s.cancel,
      cleanupUnconfirmed: cleanup,
      error: r.error,
      next:
        interrupted || (cleanup.length && terminal(r.phase))
          ? 'recover'
          : r.phase === 'approval'
            ? 'human_approval'
            : r.phase === 'ready'
              ? 'run'
              : r.phase === 'running'
                ? 'wait'
                : r.phase === 'solo'
                  ? 'work_directly'
                  : 'inspect',
    };
  }
  status(id: string) {
    return this.view(this.db.get(id));
  }
  inspect(id: string) {
    const r = this.db.get(id);
    return {
      ...this.view(r),
      jobs: r.jobs.map((j) => ({ ...j, unit: j.unit + 1 })),
      events: r.events,
      planner: r.planner,
      approved: r.approved,
      org: r.org,
    };
  }
  list() {
    return this.db.list();
  }
  approve(id: string) {
    return this.view(this.db.approve(id));
  }
  cancel(id: string) {
    return this.view(this.db.cancel(id));
  }
  async recover(id: string) {
    return this.view(await execute(this.db, this.config, id, { recover: true }));
  }
  async run(id: string) {
    const state = this.status(id);
    if (state.phase === 'running' || terminal(state.phase)) return state;
    check(state.phase === 'ready', 'approval', 'Human approval required before launching this plan.');
    await launch(this.dir, id);
    return this.status(id);
  }
  async wait(id: string, seconds = 30) {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const state = this.status(id);
      if (state.phase !== 'running' || state.interrupted || Date.now() >= end) return state;
      await sleep(300);
    }
  }
}
