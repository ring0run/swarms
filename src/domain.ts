import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Ring0Error } from '@ring0/sdk';
import { z } from 'zod';

export class Problem extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function check(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new Problem(code, message);
}
export function diagnostic(error: unknown) {
  if (error instanceof Problem) return { code: error.code, message: error.message };
  if (error instanceof Ring0Error)
    return {
      code: 'ring0',
      message: `Ring0 returned ${error.status || 'a transport error'}. Check permissions, capacity and connectivity.`,
    };
  if (error instanceof z.ZodError)
    return {
      code: 'invalid',
      message: `Invalid fields: ${error.issues.map((i) => i.path.join('.') || 'root').join(', ')}`,
    };
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
    return { code: 'timeout', message: 'Request timed out or was cancelled.' };
  return { code: 'internal', message: 'Operation failed. Check the profile, permissions and connectivity.' };
}
export const credential = z.union([
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  z.strictObject({ file: z.string().refine(isAbsolute) }),
]);
export type Key = z.infer<typeof credential>;
// Validate and read the same descriptor. Never follow a final symlink or block on a pipe.
function readText(path: string, limit: number, ownerOnly: boolean, excluded: string[] = []) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit || (ownerOnly && (st.uid !== process.getuid?.() || st.mode & 0o077)))
      throw new Error('Invalid file');
    for (const file of excluded) {
      const key = statSync(file, { throwIfNoEntry: false });
      if (key && st.dev === key.dev && st.ino === key.ino) throw new Error('Private file');
    }
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > limit) throw new Error('File exceeds limit');
    return new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}
export function configuredKeys(cfg: Config) {
  return [cfg.ring?.key, cfg.worker.key, cfg.verifier?.key, cfg.planner.key].filter(
    (ref): ref is Key => !!ref,
  );
}
export function readInput(file: string, cfg: Config) {
  const excluded = configuredKeys(cfg).flatMap((ref) => ('file' in ref ? [ref.file] : []));
  try {
    return readText(file, 65536, false, excluded);
  } catch {
    throw new Problem(
      'input',
      'Use a regular UTF-8 file under 64 KiB. Configured credentials cannot be inputs.',
    );
  }
}
export function secret(ref: Key) {
  if ('env' in ref) {
    const value = process.env[ref.env]?.trim();
    check(value, 'credential', `Set ${ref.env} on the controller.`);
    return value;
  }
  try {
    const value = readText(ref.file, 16383, true).trim();
    if (value) return value;
  } catch {}
  throw new Problem('credential', 'Use a nonempty, owner-only key file with mode 0600.');
}

const model = z.strictObject({
  name: z.string().min(1).max(160),
  baseUrl: z.url().refine((raw) => {
    const url = new URL(raw);
    return (
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  }),
  key: credential.optional(),
  inputPerMillion: z.number().positive(),
  outputPerMillion: z.number().positive(),
  reasoning: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
});
export type Model = z.infer<typeof model>;
const ring = z.strictObject({
  org: z.string().regex(/^org-[\w-]+$/),
  key: credential,
  egress: z.union([z.enum(['deny', 'open']), z.array(z.string().regex(/^[a-z0-9.-]+$/)).min(1)]),
});
export const configSchema = z.strictObject({
  ring: ring.nullable(),
  worker: model,
  verifier: model.nullable(),
  planner: model,
  maxWorkers: z.int().min(2).max(128),
  concurrency: z.int().positive(),
  seconds: z.int().min(60).max(86400),
  maxUsd: z.number().positive(),
  approveAboveUsd: z.number().nonnegative(),
  maxTurns: z.int().min(3).max(32),
  maxOutputTokens: z.int().min(256).max(8192),
});
export type Config = z.infer<typeof configSchema>;
export const home = () => process.env.SWARM_HOME || join(homedir(), '.config', 'swarms');
export function defaults(org?: string, key: Key = { env: 'RING0_API_KEY' }): Config {
  const endpoint = { baseUrl: 'https://openrouter.ai/api/v1', key: { env: 'OPENROUTER_API_KEY' } };
  const lead = { ...endpoint, name: 'openai/gpt-4.1-mini', inputPerMillion: 0.4, outputPerMillion: 1.6 };
  return configSchema.parse({
    ring: org ? { org, key, egress: 'deny' } : null,
    worker: {
      ...endpoint,
      name: 'deepseek/deepseek-v4.1-flash-1214',
      inputPerMillion: 0.034,
      outputPerMillion: 0.6,
    },
    planner: lead,
    verifier: lead,
    maxWorkers: 12,
    concurrency: 4,
    seconds: 600,
    maxUsd: 2,
    approveAboveUsd: 0.5,
    maxTurns: 6,
    maxOutputTokens: 4096,
  });
}
export function init(dir: string, cfg: Config) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'config.json');
  check(
    lstatSync(dir).isDirectory() &&
      lstatSync(dir).uid === process.getuid?.() &&
      !(lstatSync(dir).mode & 0o077),
    'profile',
    'Use your own private profile directory.',
  );
  try {
    writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    throw new Problem(
      'profile',
      'Cannot create profile. Choose a new SWARM_HOME or use your existing profile.',
    );
  }

  return { profile: path, mode: cfg.ring ? 'ring0' : 'simulation', next: 'swarm doctor' };
}
export function load(dir: string) {
  let raw: unknown;
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) throw new Error();
    raw = JSON.parse(readText(join(dir, 'config.json'), 262144, true));
  } catch {
    throw new Problem(
      'profile',
      'Run swarm init first. Use a private directory (0700) containing a regular owner-only config.json (0600).',
    );
  }
  return configSchema.parse(raw);
}
export const digest = (obj: unknown) => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
export const idSchema = z.string().regex(/^[a-f0-9]{20}$/);
export const filename = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/)
  .refine((n) => !['__proto__', 'constructor', 'prototype'].includes(n));
export const filesSchema = z
  .record(filename, z.string())
  .refine((f) => Object.keys(f).length <= 24 && Buffer.byteLength(JSON.stringify(f)) <= 65536);
export const requestSchema = z.strictObject({
  goal: z.string().trim().min(3).max(5000),
  units: z.array(z.string().trim().min(3).max(1200)).max(128).optional(),
  inputs: filesSchema.optional(),
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
});
export type Request = z.infer<typeof requestSchema>;
export type Files = Record<string, string>;
export type Usage = {
  requests: number;
  input: number;
  cachedInput: number | null;
  output: number;
  usd: number;
  unconfirmed: number;
};
export const emptyUsage = (): Usage => ({
  requests: 0,
  input: 0,
  cachedInput: 0,
  output: 0,
  usd: 0,
  unconfirmed: 0,
});
export type Phase =
  'solo' | 'approval' | 'ready' | 'running' | 'completed' | 'review' | 'failed' | 'cancelled';
export type Job = {
  role: 'worker' | 'verifier';
  unit: number;
  state: 'queued' | 'running' | 'done' | 'failed' | 'skipped';
  vm?: string;
  cleanup?: 'pending' | 'removed' | 'unconfirmed';
  result?: string;
  artifacts: Files;
  independentResult?: string;
  verdict?: 'pass' | 'reject' | 'inconclusive';
  usage: Usage;
  error?: ReturnType<typeof diagnostic>;
  tools: { command: string; exit: number; output: string }[];
};
export type Run = {
  id: string;
  mode: 'simulation' | 'ring0';
  org?: string;
  models?: { planner: string; worker: string; verifier: string | null };
  configHash: string;
  requestHash: string;
  goal: string;
  inputs: Files;
  units: string[];
  reason: string;
  phase: Phase;
  planner: Usage;
  created: string;
  started?: string;
  ended?: string;
  approved?: string;
  limitUsd: number;
  estimateUsd: number;
  jobs: Job[];
  events: { at: string; message: string }[];
  error?: ReturnType<typeof diagnostic>;
};
export const stamp = () => new Date().toISOString();
export function event(run: Run, message: string) {
  run.events.push({ at: stamp(), message });
}
export const terminal = (p: Phase) => ['solo', 'completed', 'review', 'failed', 'cancelled'].includes(p);
export const round = (v: number) => Math.ceil(v * 1e6) / 1e6;
export const usages = (r: Run) => [r.planner, ...r.jobs.map((j) => j.usage)];
export const inference = (r: Run) => round(usages(r).reduce((s, u) => s + u.usd + u.unconfirmed, 0));
