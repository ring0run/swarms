import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Ring0Client, Sandbox } from '@ring0/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execute } from '../src/controller.js';
import { defaults, digest, emptyUsage, filesSchema, type Job, Problem } from '../src/domain.js';
import { type Fleet, identity, RingFleet, toolOutput, verify } from '../src/fleet.js';
import { controllerEnv } from '../src/index.js';
import { type Call, call, inputManifest, work } from '../src/models.js';
import { example, plan, quote } from '../src/plan.js';
import { Store } from '../src/store.js';

const cfg = defaults('org-test');
for (const model of [cfg.worker, cfg.planner, cfg.verifier]) if (model) delete model.key;
const dirs: string[] = [];
const stores: Store[] = [];
function store() {
  const path = mkdtempSync(join(tmpdir(), 'swarm-suite-'));
  dirs.push(path);
  const db = new Store(path);
  stores.push(db);
  return db;
}
afterEach(() => {
  for (const db of stores.splice(0)) db.close();
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const shell = async () => ({ exit: 0, output: '75' });
function fake(): Fleet {
  return {
    guard: async () => {},
    create: async (r, j) => {
      j.cleanup = 'pending';
      j.vm = identity(r, j);
      return shell;
    },
    remove: async () => {},
    collect: async () => ({ 'result.txt': '75' }),
  };
}
const tool = {
  tool_calls: [
    {
      type: 'function' as const,
      id: 't',
      function: { name: 'bash' as const, arguments: '{"command":"cat inputs/values"}' },
    },
  ],
};
const invoke: Call = async (_m, chat, mode) => {
  if (mode === 'verdict')
    return { content: JSON.stringify({ verdict: 'pass', evidence: 'both results are 75' }) };
  if (chat.length === 2) return tool;
  return { content: '75' };
};
describe('decisions and admission', () => {
  it('rejects unsafe handoffs', () => {
    for (const name of ['../key', '.env', '/tmp/key', 'constructor', 'dir/result', 'a\n'])
      expect(filesSchema.safeParse({ [name]: 'x' }).success).toBe(false);
    expect(filesSchema.safeParse({ ok: 'x'.repeat(65536) }).success).toBe(false);
  });
  it('rejects duplicate assignments, invalid decisions and plans above budget', async () => {
    const db = store();
    await expect(plan(db, cfg, { ...example, units: ['East', 'east'] })).rejects.toMatchObject({
      code: 'duplicate',
    });
    await expect(
      plan(db, cfg, { goal: 'review' }, async () => ({
        content: '{"decision":"swarm","reason":"ok","units":[]}',
      })),
    ).rejects.toMatchObject({ code: 'format' });
    await expect(plan(db, { ...cfg, maxUsd: 0.001 }, example)).rejects.toMatchObject({ code: 'budget' });
    expect(db.list()).toHaveLength(0);
  });
  it('uses solo and never provisions', async () => {
    const db = store();
    const r = await plan(db, cfg, { goal: 'summarize' }, async () => ({
      content: '{"decision":"solo","reason":"one job","units":[]}',
    }));
    expect(r.phase).toBe('solo');
    expect(r.jobs).toEqual([]);
    await expect(execute(db, cfg, r.id)).rejects.toMatchObject({ code: 'phase' });
  });
  it('requires approval and pins policy to the plan', async () => {
    const db = store(),
      c = { ...cfg, approveAboveUsd: 0.01 };
    const r = await plan(db, c, example);
    expect(r.phase).toBe('approval');
    expect(r.estimateUsd).toBe(quote(c, 2));
    expect(() => db.claim(r.id, r.configHash)).toThrow();
    db.approve(r.id);
    expect(() => db.claim(r.id, digest(cfg))).toThrow();
    expect(db.get(r.id).phase).toBe('ready');
  });
  it('prevents duplicate launch or a second active controller', async () => {
    const db = store(),
      req = { ...example, requestId: 'same' };
    const r = await plan(db, cfg, req);
    expect((await plan(db, cfg, req)).id).toBe(r.id);
    await expect(plan(db, cfg, { ...req, goal: 'different' })).rejects.toMatchObject({ code: 'conflict' });
    const other = await plan(db, cfg, example);
    db.claim(r.id, r.configHash);
    expect(() => db.claim(r.id, r.configHash)).toThrow();
    expect(() => db.claim(other.id, other.configHash)).toThrow();
    expect(() => db.claim(r.id, r.configHash, true)).toThrow();
  });
});
describe('lifecycle', () => {
  it('stops on organization mismatch before creating machines', async () => {
    const db = store(),
      r = await plan(db, cfg, example),
      fleet = fake();
    fleet.guard = async () => {
      throw new Problem('organization', 'wrong');
    };
    const create = vi.spyOn(fleet, 'create');
    const done = await execute(db, cfg, r.id, { fleet, invoke });
    expect(done.phase).toBe('failed');
    expect(create).not.toHaveBeenCalled();
  });
  it('limits concurrency and completes all worker and verification jobs', async () => {
    const db = store(),
      c = { ...cfg, concurrency: 1 },
      r = await plan(db, c, example),
      fleet = fake();
    const removed = vi.spyOn(fleet, 'remove');
    const done = await execute(db, c, r.id, { fleet, invoke });
    expect(done.phase).toBe('completed');
    expect(removed).toHaveBeenCalledTimes(4);
    expect(done.events.filter((e) => e.message.startsWith('Started')).map((e) => e.message)).toEqual([
      'Started worker 1',
      'Started verifier 1',
      'Started worker 2',
      'Started verifier 2',
    ]);
    expect(done.jobs.every((j) => j.cleanup === 'removed')).toBe(true);
  });
  it('skips future jobs and cleans running machines on permanent provider failure', async () => {
    const db = store(),
      c = { ...cfg, concurrency: 1 },
      r = await plan(db, c, example),
      fleet = fake();
    const done = await execute(db, c, r.id, {
      fleet,
      invoke: async () => {
        throw new Problem('provider', 'down');
      },
    });
    expect(done.phase).toBe('failed');
    expect(done.jobs[0].cleanup).toBe('removed');
    expect(done.jobs.slice(1).every((j) => j.state === 'skipped')).toBe(true);
  });
  it('keeps cleanup failures visible until reconciliation, without replaying work', async () => {
    const db = store(),
      r = await plan(db, cfg, example),
      fleet = fake();
    fleet.remove = async () => {
      throw new Error();
    };
    const done = await execute(db, cfg, r.id, { fleet, invoke });
    expect(done.jobs.some((j) => j.cleanup === 'unconfirmed')).toBe(true);
    const retry = fake(),
      create = vi.spyOn(retry, 'create');
    const fixed = await execute(db, cfg, r.id, { recover: true, fleet: retry });
    expect(create).not.toHaveBeenCalled();
    expect(fixed.jobs.every((j) => !j.cleanup || j.cleanup === 'removed')).toBe(true);
  });
  it('never exposes candidate text before independent work and routes rejection to review', async () => {
    const db = store(),
      r = await plan(db, cfg, example),
      fleet = fake();
    fleet.collect = async () => ({ 'result.txt': 'fabricated 999' });
    const chats: { mode: string; text: string }[] = [];
    const judge: Call = async (...args) => {
      chats.push({ mode: args[2], text: JSON.stringify(args[1]) });
      return args[2] === 'verdict'
        ? { content: '{"verdict":"reject","evidence":"999 differs from 75"}' }
        : invoke(...args);
    };
    const done = await execute(db, cfg, r.id, { fleet, invoke: judge });
    expect(done.phase).toBe('review');
    expect(chats.filter((c) => c.mode !== 'verdict').every((c) => !c.text.includes('999'))).toBe(true);
    expect(
      chats.filter((c) => c.mode === 'verdict' && c.text.includes('999') && c.text.includes('75')),
    ).toHaveLength(2);
    expect(done.jobs[1].independentResult).toBe('75');
  });
  it('refuses to trust unsupported verdicts and repeated commands', async () => {
    const job: Job = {
      role: 'verifier',
      unit: 0,
      tools: [],
      artifacts: {},
      state: 'running',
      usage: emptyUsage(),
    };
    const run = (invoke: Call) =>
      work(cfg, job, 'goal', 'unit', {}, shell, () => {}, new AbortController().signal, invoke, {
        'result.txt': 'x',
      });
    await expect(run(async () => ({ content: 'pass' }))).rejects.toMatchObject({ code: 'evidence' });
    await expect(run(async () => tool)).rejects.toMatchObject({ code: 'loop' });
  });
});
describe('service boundaries', () => {
  const vm = {
    id: 'a',
    name: 'name',
    size: 'micro',
    hard_ttl_secs: 600,
    ttl_action: 'destroy',
    network_policy: { inbound: 'ring0-only', outbound: 'deny' },
  } as Sandbox;
  it('requires a matching VM and a destruction deadline', () => {
    if (!cfg.ring) throw new Error();
    verify(vm, 'name', cfg.ring, 600);
    for (const patch of [
      { vlan_id: 'prod' },
      { ttl_action: 'hibernate' },
      { name: 'wrong' },
      { network_policy: { outbound: 'open' } },
      { hard_ttl_secs: 0 },
    ]) {
      expect(() =>
        verify({ ...vm, ...patch } as Sandbox, 'name', cfg.ring as NonNullable<typeof cfg.ring>, 600),
      ).toThrow();
    }
  });
  it('never deletes a name mismatch or attaches to an unexpected org', async () => {
    if (!cfg.ring) throw new Error();
    const destroySandbox = vi.fn();
    const client = {
      getSandbox: async () => vm,
      destroySandbox,
      listOrgs: async () => ({ active_org_id: 'other', orgs: [] }),
    } as unknown as Ring0Client;
    const f = new RingFleet(cfg.ring, 600, client);
    await expect(f.guard()).rejects.toMatchObject({ code: 'organization' });
    const r = await plan(store(), cfg, example);
    await expect(f.remove(r, { ...r.jobs[0], vm: 'a' })).rejects.toMatchObject({ code: 'organization' });
    vi.spyOn(f, 'guard').mockResolvedValue(undefined);
    await expect(f.remove(r, { ...r.jobs[0], vm: 'a' })).rejects.toMatchObject({ code: 'identity' });
    expect(destroySandbox).not.toHaveBeenCalled();
  });
  it('reserves before a request and fails closed when usage is missing', async () => {
    const usage = emptyUsage();
    vi.stubGlobal('fetch', async () => Response.json({ choices: [] }));
    await expect(
      call(cfg.worker, [], 'tool', new AbortController().signal, usage, () => {}, 512),
    ).rejects.toMatchObject({ code: 'usage' });
    expect(usage.unconfirmed).toBeGreaterThan(0);
  });
  it('accounts for input, cached input and output, rejects an unexpected charge', async () => {
    const usage = emptyUsage();
    vi.stubGlobal('fetch', async () =>
      Response.json({
        usage: {
          prompt_tokens: 50,
          prompt_tokens_details: { cached_tokens: 5 },
          completion_tokens: 10,
          cost: 100,
        },
      }),
    );
    await expect(
      call(cfg.worker, [], 'tool', new AbortController().signal, usage, () => {}, 512),
    ).rejects.toMatchObject({ code: 'pricing' });
    expect(usage).toMatchObject({ input: 50, cachedInput: 5, output: 10, unconfirmed: 0, usd: 100 });
  });
});

it('does not pay twice when a planner reply is lost', async () => {
  const db = store();
  const lost = vi.fn(async () => {
    throw new Error('transport');
  });
  const request = { goal: 'Audit two files', requestId: 'job-321' };
  await expect(plan(db, cfg, request, lost)).rejects.toThrow('transport');
  await expect(plan(db, cfg, request, lost)).rejects.toMatchObject({ code: 'reserved' });
  expect(lost).toHaveBeenCalledTimes(1);
});
it('keeps an actual artifact when the model returns an empty closing message', async () => {
  const db = store();
  const r = await plan(db, cfg, example);
  const done = await execute(db, cfg, r.id, {
    fleet: fake(),
    invoke: async (...args) => {
      if (args[0] === cfg.worker && args[1].length > 2) return { content: null };
      return invoke(...args);
    },
  });
  expect(done.phase).toBe('completed');
  expect(done.jobs[0].result).toBe('75');
  expect(done.jobs[0].artifacts['result.txt']).toBe('75');
});
it('keeps the final tool opportunity available to save work', async () => {
  const job: Job = {
    role: 'worker',
    unit: 0,
    tools: [],
    artifacts: {},
    state: 'running',
    usage: emptyUsage(),
  };
  const seen: { mode: string; chat: string }[] = [];
  await work(
    { ...cfg, maxTurns: 3 },
    job,
    'sales',
    'audit',
    {},
    shell,
    () => {},
    new AbortController().signal,
    async (_model, chat, mode) => {
      seen.push({ mode, chat: JSON.stringify(chat) });
      if (seen.length === 3)
        return {
          ...tool,
          tool_calls: [
            {
              ...tool.tool_calls[0],
              function: {
                ...tool.tool_calls[0].function,
                arguments: JSON.stringify({ command: 'echo saved' }),
              },
            },
          ],
        };
      return tool;
    },
  );
  expect(seen.map((x) => x.mode)).toEqual(['tool', 'tool', 'tool']);
  expect(seen[2].chat).toContain('Save the deliverable now');
});

it('compacts oversized model history before the next request and keeps the latest observation', async () => {
  const job: Job = {
    role: 'worker',
    unit: 0,
    tools: [],
    artifacts: {},
    state: 'running',
    usage: emptyUsage(),
  };
  let context = '';
  await work(
    cfg,
    job,
    'sales',
    'audit',
    {},
    shell,
    () => {},
    new AbortController().signal,
    async (_model, chat) => {
      if (!job.tools.length) return { ...tool, content: 'x'.repeat(32000) };
      context = JSON.stringify(chat);
      return { content: 'done' };
    },
  );
  expect(context.length).toBeLessThan(30000);
  expect(context).toContain('75');
  expect(context).toContain('sales');
});

it('grounds commands in actual file headers and sample rows without sending whole files', () => {
  const rows = 'month,region,tickets\nMarch,East,5\nApril,West,7';
  const files = Object.fromEntries(
    Array.from({ length: 24 }, (_, i) => [`${i}.csv`, rows + 'x'.repeat(500)]),
  );
  const preview = inputManifest(files);
  expect(preview[0].preview).toBe('month,region,tickets\nMarch,East,5');
  expect(preview[0].bytes).toBe(Buffer.byteLength(files['0.csv']));
  expect(inputManifest({ 'big.csv': 'x'.repeat(8000) })[0].preview).toHaveLength(240);
});

describe('controller cleanup and cancellation', () => {
  it('still removes a confirmed VM if a checkpoint fails after creation', async () => {
    const db = store(),
      c = { ...cfg, concurrency: 1 },
      r = await plan(db, c, example),
      fleet = fake();
    const remove = vi.spyOn(fleet, 'remove');
    const save = db.save.bind(db);
    vi.spyOn(db, 'save').mockImplementation((run) => {
      if (run.jobs[0].cleanup === 'pending') throw new Error('write failed');
      save(run);
    });
    const done = await execute(db, c, r.id, { fleet, invoke });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(done.jobs[0].cleanup).toBe('removed');
    expect(done.phase).toBe('failed');
    expect(done.error?.code).toBe('persistence');
  });
  it('checks for persisted cancellation before scheduling a verifier', async () => {
    const db = store(),
      c = { ...cfg, concurrency: 1 },
      r = await plan(db, c, example),
      fleet = fake();
    const create = vi.spyOn(fleet, 'create');
    fleet.remove = async () => {
      db.cancel(r.id);
    };
    const done = await execute(db, c, r.id, { fleet, invoke });
    expect(done.phase).toBe('cancelled');
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('does not delete a VM based only on its name and size', async () => {
    if (!cfg.ring) throw new Error();
    const r = await plan(store(), cfg, example);
    const j = r.jobs[0];
    const vm = {
      id: 'unknown',
      name: identity(r, j),
      size: 'micro',
      hard_ttl_secs: 600,
      ttl_action: 'destroy',
      network_policy: { inbound: 'ring0-only', outbound: 'deny' },
    };
    const client = {
      listOrgs: async () => ({
        active_org_id: r.org,
        orgs: [{ id: r.org, auto_attach_default_vlan: false }],
      }),
      listSandboxes: async () => [vm],
      getSandbox: async () => vm,
      destroySandbox: vi.fn(),
    };
    const f = new RingFleet(cfg.ring, 600, client as unknown as Ring0Client);
    await expect(f.remove(r, j)).rejects.toMatchObject({ code: 'cleanup' });
    expect(client.destroySandbox).not.toHaveBeenCalled();
    expect(j.vm).toBeUndefined();
  });
});

describe('model response limits', () => {
  it('only retains declared provider fields in assistant and tool messages', async () => {
    const opaque = { private_metadata: 'discard me' };
    vi.stubGlobal('fetch', async () =>
      Response.json({
        usage: { prompt_tokens: 15, completion_tokens: 7 },
        choices: [{ message: { ...opaque, tool_calls: [{ ...tool.tool_calls[0], ...opaque }] } }],
      }),
    );
    const message = await call(
      cfg.worker,
      [],
      'tool',
      new AbortController().signal,
      emptyUsage(),
      () => {},
      512,
    );
    expect(message).toEqual(tool);
  });
  it('rejects impossible cached token counts and keeps the reservation', async () => {
    const usage = emptyUsage();
    vi.stubGlobal('fetch', async () =>
      Response.json({
        usage: { prompt_tokens: 1, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 20 } },
        choices: [{ message: { content: 'text' } }],
      }),
    );
    await expect(
      call(cfg.worker, [], 'tool', new AbortController().signal, usage, () => {}, 512),
    ).rejects.toMatchObject({ code: 'usage' });
    expect(usage.unconfirmed).toBeGreaterThan(0);
  });
  it('rejects oversized provider responses before parsing', async () => {
    const usage = emptyUsage();
    vi.stubGlobal('fetch', async () => new Response(' '.repeat(524289)));
    await expect(
      call(cfg.worker, [], 'answer', new AbortController().signal, usage, () => {}, 512),
    ).rejects.toMatchObject({ code: 'provider' });
    expect(usage.unconfirmed).toBeGreaterThan(0);
  });
});

describe('ledger ownership', () => {
  it('gives a recorded cancellation precedence over a concurrent completion', async () => {
    const db = store(),
      p = await plan(db, cfg, example);
    const current = db.claim(p.id, p.configHash);
    current.phase = 'completed';
    db.cancel(p.id);
    db.finish(current);
    expect(db.get(p.id).phase).toBe('cancelled');
    expect(db.signals(p.id).pid).toBe(0);
  });
  it('fences stale claims even when a new controller has the same process ID', async () => {
    const db = store(),
      p = await plan(db, cfg, example);
    const stale = db.claim(p.id, p.configHash);
    const disk = new DatabaseSync(join(dirs.at(-1) as string, 'runs.sqlite'));
    try {
      disk.prepare('UPDATE claims SET birth=? WHERE id=?').run('prior process', p.id);
    } finally {
      disk.close();
    }
    expect(db.signals(p.id).alive).toBe(false);
    const next = db.claim(p.id, p.configHash, true);
    expect(() => db.save(stale)).toThrow(/no longer owns/);
    expect(() => db.finish(stale)).toThrow(/no longer owns/);
    expect(db.signals(p.id).alive).toBe(true);
    next.phase = 'failed';
    db.finish(next);
  });
  it('stops dispatch on a poll error without leaking database details', async () => {
    const db = store(),
      p = await plan(db, cfg, example),
      fleet = fake();
    const create = vi.spyOn(fleet, 'create');
    vi.spyOn(db, 'cancelled').mockImplementationOnce(() => {
      throw new Error('synthetic private detail');
    });
    const done = await execute(db, cfg, p.id, { fleet, invoke });
    expect(done.phase).toBe('failed');
    expect(done.error?.code).toBe('persistence');
    expect(JSON.stringify(done)).not.toContain('synthetic private detail');
    expect(create).not.toHaveBeenCalled();
  });
  it('checks active organization, exact ID, name and policy before deletion', async () => {
    if (!cfg.ring) throw new Error();
    const r = await plan(store(), cfg, example);
    const j = { ...r.jobs[0], vm: 'test-machine' };
    const vm = {
      id: j.vm,
      name: identity(r, j),
      size: 'micro',
      hard_ttl_secs: 600,
      ttl_action: 'destroy',
      network_policy: { inbound: 'ring0-only', outbound: 'deny' },
    };
    const client = {
      listOrgs: vi.fn(async () => ({
        active_org_id: r.org,
        orgs: [{ id: r.org, auto_attach_default_vlan: false }],
      })),
      getSandbox: vi.fn(async () => vm),
      destroySandbox: vi.fn(),
    };
    const fleet = new RingFleet(cfg.ring, 600, client as unknown as Ring0Client);
    await fleet.remove(r, j);
    expect(client.destroySandbox).toHaveBeenCalledExactlyOnceWith(j.vm);
    client.getSandbox.mockResolvedValueOnce({ ...vm, id: 'different' });
    await expect(fleet.remove(r, j)).rejects.toMatchObject({ code: 'identity' });
    client.getSandbox.mockResolvedValueOnce({
      ...vm,
      network_policy: { inbound: 'ring0-only', outbound: 'open' },
    });
    await expect(fleet.remove(r, j)).rejects.toMatchObject({ code: 'isolation' });
    expect(client.listOrgs).toHaveBeenCalledTimes(3);
    expect(client.destroySandbox).toHaveBeenCalledTimes(1);
  });
});

it('limits tool logs in UTF-8 bytes, including the truncation marker', () => {
  const text = '東'.repeat(2000);
  expect(Buffer.byteLength(toolOutput(text, false))).toBeLessThanOrEqual(4096);
  expect(toolOutput(text, false)).not.toContain('\uFFFD');
  expect(toolOutput('a'.repeat(4096), false)).toHaveLength(4096);
  expect(toolOutput('a'.repeat(4096), true)).toHaveLength(4096);
  expect(toolOutput('short', true)).toContain('[truncated]');
});

it('passes only configured credentials and required runtime variables to the runner', () => {
  vi.stubEnv('SWARM_TEST_ONLY', 'test-value').stubEnv('UNRELATED_TEST_SECRET', 'excluded');
  const c = defaults('org-test', { env: 'SWARM_TEST_ONLY' });
  const env = controllerEnv('/tmp/demo', c);
  expect(env.SWARM_TEST_ONLY).toBe('test-value');
  expect(env.UNRELATED_TEST_SECRET).toBeUndefined();
  expect(env.SWARM_HOME).toBe('/tmp/demo');
});

it('compares against complete inputs or metadata, never a partial file', async () => {
  for (const padding of [0, 5000]) {
    const job: Job = {
      role: 'verifier',
      unit: 0,
      tools: [],
      artifacts: {},
      state: 'running',
      usage: emptyUsage(),
    };
    const inputs = { 'data.csv': `tickets\n2\n3\n${' '.repeat(padding)}` };
    let comparison: Record<string, unknown> = {};
    await work(
      cfg,
      job,
      'total tickets',
      'compute tickets',
      inputs,
      shell,
      () => {},
      new AbortController().signal,
      async (...args) => {
        if (args[2] === 'verdict') comparison = JSON.parse((args[1][1] as { content: string }).content);
        return invoke(...args);
      },
      { 'result.txt': '5' },
    );
    expect(JSON.stringify(comparison)).not.toContain('preview');
    if (padding === 0) expect(comparison.completeInputs).toEqual(inputs);
    else expect(comparison.completeInputs).toBeUndefined();
  }
});

it('checks failure thresholds before provisioning a verifier for the last settled worker', async () => {
  const db = store(),
    c = { ...cfg, concurrency: 1, approveAboveUsd: 2 };
  const r = await plan(db, c, { goal: 'Audit', units: ['one', 'two', 'three', 'four', 'five'] });
  const fleet = fake(),
    launch = vi.spyOn(fleet, 'create');
  fleet.collect = async (job) => {
    if (job.unit < 2) throw new Problem('artifact', 'no artifact');
    return { 'result.txt': '75' };
  };
  const result = await execute(db, c, r.id, { fleet, invoke });
  expect(result.phase).toBe('failed');
  expect(launch.mock.calls.map(([, j]) => [j.unit, j.role])).toEqual([
    [0, 'worker'],
    [1, 'worker'],
    [2, 'worker'],
    [2, 'verifier'],
    [3, 'worker'],
  ]);
});

it('rechecks completion if a controller exits during the liveness check', async () => {
  const db = store(),
    p = await plan(db, cfg, example);
  const current = db.claim(p.id, p.configHash);
  const check = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    current.phase = 'completed';
    db.finish(current);
    throw Object.assign(new Error('exited'), { code: 'ESRCH' });
  });
  try {
    expect(db.snapshot(p.id).r.phase).toBe('completed');
  } finally {
    check.mockRestore();
  }
});
