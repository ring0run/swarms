import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ring0Client } from '@ring0/sdk';
import { expect, it } from 'vitest';
import { defaults, emptyUsage } from '../src/domain.js';
import { RingFleet } from '../src/fleet.js';

// This exercises the guest's Python runtime on developer machines and CI hosts.
it.skipIf(spawnSync('python3', ['--version']).status === null)(
  'validates and closes the opened artifact descriptor even if its type changes',
  async () => {
    const ring = defaults('org-test').ring;
    if (!ring) throw new Error();
    const dir = mkdtempSync(join(tmpdir(), 'artifact-test-'));
    try {
      writeFileSync(join(dir, 'result.txt'), 'test');
      let cmd = '';
      const client = {
        exec: async (_id: string, request: { cmd: string }) => {
          cmd = request.cmd;
          return { stdout: '{"result.txt":"test"}', exit_code: 0 };
        },
      };
      const fleet = new RingFleet(ring, 600, client as unknown as Ring0Client);
      await fleet.collect(
        { role: 'worker', unit: 0, state: 'done', usage: emptyUsage(), tools: [], artifacts: {}, vm: 'test' },
        new AbortController().signal,
      );
      const script = cmd
        .slice(cmd.indexOf("'") + 1, cmd.lastIndexOf("'"))
        .replace('/workspace/artifacts', dir);
      const test = spawnSync(
        'python3',
        [
          '-I',
          '-c',
          `
import os, stat, types
original_fstat = os.fstat
checked = []
def different_type(fd):
    checked.append(fd)
    return types.SimpleNamespace(st_mode=stat.S_IFIFO)
os.fstat = different_type
try:
    exec(${JSON.stringify(script)})
except ValueError:
    pass
else:
    raise AssertionError("nonregular file accepted")
assert checked
try:
    original_fstat(checked[-1])
except OSError:
    pass
else:
    raise AssertionError("file descriptor left open")
`,
        ],
        { encoding: 'utf8', timeout: 3000 },
      );
      expect(test.status, test.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
