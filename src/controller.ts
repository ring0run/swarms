import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Config,
  check,
  diagnostic,
  digest,
  event,
  inference,
  type Job,
  Problem,
  type Run,
  secret,
} from './domain.js';
import { type Fleet, RingFleet } from './fleet.js';
import { call, work } from './models.js';
import type { Store } from './store.js';

export function credentials(cfg: Config) {
  if (!cfg.ring) return;
  for (const m of [cfg.worker, cfg.verifier, cfg.planner]) if (m?.key) secret(m.key);
}
async function simulate(j: Job, signal: AbortSignal) {
  await sleep(180, undefined, { signal });
  j.result = 'Simulation only. No VM, model or independent check ran.';
  if (j.role === 'worker') j.artifacts = { 'result.txt': j.result };
}
export async function execute(
  db: Store,
  cfg: Config,
  id: string,
  opts: {
    recover?: boolean;
    started?: (r: Run) => void;
    fleet?: Fleet;
    invoke?: typeof call;
    signal?: AbortSignal;
  } = {},
) {
  const r = db.claim(id, digest(cfg), opts.recover);
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(cfg.seconds * 1000);
  const signal = AbortSignal.any([stop.signal, deadline, ...(opts.signal ? [opts.signal] : [])]);
  let persistence: Problem | undefined;
  let lostOwnership = false;
  function halt(error: unknown) {
    if (error instanceof Problem && error.code === 'ownership') lostOwnership = true;
    persistence ??= lostOwnership
      ? new Problem('ownership', 'Controller no longer owns run.')
      : new Problem('persistence', 'Ledger unavailable. Dispatch halted. Verify cleanup before retrying.');
    stop.abort();
    return persistence;
  }
  function save() {
    try {
      db.save(r);
    } catch (err) {
      throw halt(err);
    }
  }
  function poll() {
    try {
      if (db.cancelled(r)) stop.abort();
    } catch (err) {
      halt(err);
    }
    return signal.aborted;
  }
  const timer = setInterval(poll, 200);
  let fleet: Fleet | undefined;
  let guarded = false;
  async function remove(j: Job) {
    if (!fleet || !guarded || !j.cleanup || j.cleanup === 'removed') return;
    poll();
    if (lostOwnership) return;
    try {
      await fleet.remove(r, j);
      j.cleanup = 'removed';
    } catch (e) {
      j.cleanup = 'unconfirmed';
      event(r, `Cleanup unconfirmed for ${j.role} ${j.unit + 1}: ${diagnostic(e).message}`);
      stop.abort();
    }
    try {
      db.save(r);
    } catch (err) {
      halt(err);
    }
  }
  async function perform(j: Job) {
    if (poll()) return;
    j.state = 'running';
    event(r, `Started ${j.role} ${j.unit + 1}`);
    save();
    try {
      if (fleet) {
        const shell = await fleet.create(r, j, save, signal);
        await work(
          cfg,
          j,
          r.goal,
          r.units[j.unit],
          r.inputs,
          shell,
          save,
          signal,
          opts.invoke ?? call,
          j.role === 'verifier'
            ? r.jobs.find((t) => t.role === 'worker' && t.unit === j.unit)?.artifacts
            : undefined,
        );
        if (j.role === 'worker') {
          j.artifacts = await fleet.collect(j, signal);
          if (!j.result) {
            event(r, `Worker ${j.unit + 1} returned no summary. Used its saved deliverable.`);
            j.result = j.artifacts['result.txt'];
          }
        }
      } else await simulate(j, signal);
      j.state = 'done';
    } catch (error) {
      j.state = 'failed';
      j.error = diagnostic(error);
      if (
        [
          'organization',
          'isolation',
          'identity',
          'pricing',
          'usage',
          'provider',
          'ring0',
          'credential',
        ].includes(j.error.code)
      )
        stop.abort();
    } finally {
      event(r, `${j.role} ${j.unit + 1} ${j.state}${j.verdict ? ` ${j.verdict}` : ''}`);
      if (j.role === 'worker' && !signal.aborted) {
        const settled = r.jobs.filter((t) => t.role === 'worker' && ['failed', 'done'].includes(t.state));
        if (settled.length >= 4 && settled.filter((t) => t.state === 'failed').length * 2 >= settled.length) {
          event(r, 'Stopped after at least half of settled workers failed');
          stop.abort();
        }
      }
      // A failed ledger write must not skip cleanup of a confirmed machine.
      try {
        db.save(r);
      } catch (err) {
        halt(err);
      }
      await remove(j);
    }
  }
  async function lane() {
    while (!signal.aborted) {
      const j = r.jobs.find((j) => j.role === 'worker' && j.state === 'queued');
      if (!j) return;
      await perform(j);
      const v = r.jobs.find((v) => v.unit === j.unit && v.role === 'verifier');
      if (j.state === 'done' && v && !signal.aborted) await perform(v);
    }
  }
  const interrupted = r.phase === 'running';
  try {
    opts.started?.(r);
    if (!opts.recover) credentials(cfg);
    check(r.org === cfg.ring?.org, 'organization', 'Restore the original Ring0 organization before cleanup.');
    if (cfg.ring) {
      fleet = opts.fleet ?? new RingFleet(cfg.ring, cfg.seconds);
      await fleet.guard();
      guarded = true;
    }
    if (opts.recover) {
      for (const job of r.jobs) await remove(job);
      if (r.jobs.some((j) => j.cleanup === 'unconfirmed'))
        throw new Problem(
          'cleanup',
          'Cleanup remains unconfirmed. Check the organization, original VM identity and hard deadline.',
        );
      if (interrupted)
        throw new Problem('interrupted', 'Cleaned interrupted run without replaying any tool calls.');
    } else {
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(cfg.concurrency, r.units.length) }, lane),
      );
      if (persistence) throw persistence;
      for (const x of results) if (x.status === 'rejected') throw x.reason;
      check(!deadline.aborted, 'deadline', 'Run reached its wall-clock limit.');
      check(
        !signal.aborted && !r.jobs.some((j) => j.state !== 'done'),
        'incomplete',
        'At least one job failed. Inspect job errors and cleanup.',
      );
      check(inference(r) <= cfg.maxUsd, 'budget', 'Recorded cost exceeds limit.');
      r.phase = r.jobs.some((j) => j.verdict && j.verdict !== 'pass') ? 'review' : 'completed';
    }
  } catch (e) {
    r.error = diagnostic(e);
    r.phase = 'failed';
  } finally {
    clearInterval(timer);
    for (const j of r.jobs) {
      if (j.state === 'queued') j.state = 'skipped';
      if (j.state === 'running') j.state = 'failed';
      if (j.cleanup === 'pending') j.cleanup = 'unconfirmed';
    }
    if (persistence) {
      r.phase = 'failed';
      r.error = diagnostic(persistence);
    }
  }
  try {
    db.finish(r, opts.signal?.aborted, opts.recover);
  } catch (err) {
    throw halt(err);
  }
  return r;
}
