import { z } from 'zod';
import {
  type Config,
  check,
  digest,
  emptyUsage,
  event,
  type Job,
  type Request,
  type Run,
  requestSchema,
  round,
  stamp,
} from './domain.js';
import { call, maxCost, objectFrom } from './models.js';
import { newId, type Store } from './store.js';

const proposal = z.strictObject({
  decision: z.enum(['solo', 'swarm']),
  reason: z.string().trim().min(1).max(1200),
  units: z.array(z.string().trim().min(3).max(1200)).max(128),
});
export const simulationGoal = 'Compare March revenue and ticket totals across both regions.';
export const example: Request = {
  goal: simulationGoal,
  units: [
    'Report March revenue and ticket count for East only from sales.csv. Exclude other regions.',
    'Report March revenue and ticket count for West only from sales.csv. Exclude other regions.',
  ],
  inputs: {
    'sales.csv':
      'month,region,tickets,revenue\nMarch,East,2,30\nMarch,West,1,20\nFebruary,East,8,99\nMarch,East,3,45\nMarch,West,3,60\n',
  },
};
export const cpuReserve = (cfg: Config, jobs: number) => round(jobs * cfg.seconds * 0.0000025);
export function quote(cfg: Config, n: number) {
  const vmCount = n * (cfg.verifier ? 2 : 1);
  const inference =
    n *
    cfg.maxTurns *
    (maxCost(cfg.worker, cfg.maxOutputTokens) +
      (cfg.verifier ? maxCost(cfg.verifier, cfg.maxOutputTokens) : 0));
  return cfg.ring ? round(cpuReserve(cfg, vmCount) + inference) : 0;
}
export async function plan(db: Store, cfg: Config, raw: Request, invoke = call) {
  const request = requestSchema.parse(raw);
  const { goal, inputs = {}, requestId } = request;
  const requestHash = digest(request);
  const previous = requestId && db.byKey(requestId);
  if (previous) {
    check(previous.requestHash === requestHash, 'conflict', 'Request ID reused with different content.');
    return previous;
  }
  const usage = emptyUsage();
  let units = request.units;
  let reason = 'The caller supplied independent units.';
  if (!units) {
    if (!cfg.ring) {
      units = goal === example.goal ? example.units : [];
      reason = units?.length
        ? 'Offline example with two independent regions.'
        : 'Simulation has no planner. Supply independent units or use the example.';
    } else {
      const reserve = maxCost(cfg.planner, cfg.maxOutputTokens);
      check(
        reserve <= Math.min(cfg.maxUsd, cfg.approveAboveUsd),
        'planner_limit',
        'Automatic planning exceeds the unattended budget. Supply explicit units for a free plan.',
      );
      if (requestId) db.reservePlan(requestId);
      const msg = await invoke(
        cfg.planner,
        [
          {
            role: 'system',
            content: `Decide whether this objective merits parallel work. Prefer solo for simple, sequential, shared-write, or tightly coupled tasks, or if the available data and network policy are insufficient. Use a swarm only for 2 to ${cfg.maxWorkers} distinct, independently verifiable units. Each worker has a fresh Linux machine, the listed input files and egress policy, no private credentials or peer access. Split by independent outcomes, specify evidence to save for each. Return JSON {"decision":"solo" or "swarm","reason":"short rationale","units":["assignment"]}. For solo use [].`,
          },
          {
            role: 'user',
            content: JSON.stringify({ goal, files: Object.keys(inputs), egress: cfg.ring.egress }),
          },
        ],
        'plan',
        new AbortController().signal,
        usage,
        () => {},
        cfg.maxOutputTokens,
      );
      const answer = proposal.parse(objectFrom(msg.content ?? ''));
      check(
        answer.decision === 'solo' ? answer.units.length === 0 : answer.units.length >= 2,
        'format',
        'Planner returned inconsistent units.',
      );
      units = answer.units;
      reason = answer.reason;
    }
  }
  check(units && units.length <= cfg.maxWorkers, 'capacity', 'Too many units for this profile.');
  check(
    new Set(units.map((s) => s.toLowerCase())).size === units.length,
    'duplicate',
    'Units must be distinct.',
  );
  if (units.length < 2) {
    units = [];
    reason = request.units ? 'Fewer than two independent assignments. Work directly.' : reason;
  }
  const estimateUsd = round(quote(cfg, units.length) + usage.usd);
  check(
    estimateUsd <= cfg.maxUsd,
    'budget',
    `Reservation $${estimateUsd} exceeds the configured limit. Reduce units, duration or turns.`,
  );
  const jobs: Job[] = units.flatMap((_, unit) =>
    (cfg.verifier ? (['worker', 'verifier'] as const) : (['worker'] as const)).map((role) => ({
      unit,
      role,
      state: 'queued' as const,
      usage: emptyUsage(),
      artifacts: {},
      tools: [],
    })),
  );
  const run: Run = {
    id: newId(),
    configHash: digest(cfg),
    requestHash,
    mode: cfg.ring ? 'ring0' : 'simulation',
    org: cfg.ring?.org,
    models: cfg.ring
      ? { planner: cfg.planner.name, worker: cfg.worker.name, verifier: cfg.verifier?.name ?? null }
      : undefined,
    goal,
    inputs,
    units,
    reason,
    planner: usage,
    phase: units.length === 0 ? 'solo' : estimateUsd > cfg.approveAboveUsd ? 'approval' : 'ready',
    created: stamp(),
    jobs,
    limitUsd: cfg.maxUsd,
    estimateUsd,
    events: [],
  };
  event(run, 'Plan recorded');
  db.insert(run, requestId);
  return run;
}
