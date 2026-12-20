import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, it } from 'vitest';

let dir: string;
const entry = resolve('dist/cli.js');
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    env: { SWARM_HOME: dir, PATH: process.env.PATH },
    timeout: 10000,
  });
  expect(r.error).toBeUndefined();
  const out = JSON.parse(r.stdout);
  expect(r.status).toBe(out.error && !out.id ? 1 : 0);
  return out;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'swarm-cli-'));
  expect(cli('init').mode).toBe('simulation');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it('preserves a profile and gives machine-readable errors', () => {
  expect(cli('init').error.code).toBe('profile');
  expect(cli('status', '../other').error.code).toBe('invalid');
  expect(cli('capabilities').mode).toBe('simulation');
  expect(cli('wat').error.code).toBe('usage');
});
it('handles repeated explicit units and input files, rejects symlinks', () => {
  const p = cli(
    'plan',
    'Sales audit',
    '--input',
    'examples/east.csv',
    '--unit',
    'Audit East',
    '--input',
    'examples/west.csv',
    '--unit',
    'Audit West',
  );
  expect(p.inputs).toEqual(['east.csv', 'west.csv']);
  expect(p.units).toEqual(['Audit East', 'Audit West']);
  symlinkSync(resolve('examples/east.csv'), join(dir, 'link'));
  expect(cli('plan', 'audit', '--input', join(dir, 'link')).error.code).toBe('input');
  expect(cli('cancel', p.id).phase).toBe('cancelled');
  expect(cli('run', p.id).phase).toBe('cancelled');
});
it('reconnects from another process, handles repeat launch and exports escaped evidence', () => {
  const p = cli('plan', '<script>bad()</script>', '--unit', 'East', '--unit', 'West');
  expect(cli('run', p.id).phase).toBe('running');
  expect(['running', 'completed']).toContain(cli('run', p.id).phase);
  expect(cli('wait', p.id).phase).toBe('completed');
  expect(cli('inspect', p.id).jobs).toHaveLength(4);
  expect(cli('list')[0].id).toBe(p.id);
  const file = join(dir, 'report.html');
  expect(cli('dashboard', p.id, '--out', file).file).toBe(file);
  const report = readFileSync(file, 'utf8');
  expect(report).toContain('&lt;script&gt;');
  expect(report).not.toContain('<script>');
  expect(cli('dashboard', p.id, '--out', file).error.code).toBe('output');
}, 15000);
it('cancels a running simulation and waits for cleanup', () => {
  const p = cli('plan', '--example');
  cli('run', p.id);
  expect(cli('cancel', p.id).cancelRequested).toBe(true);
  expect(cli('wait', p.id).phase).toBe('cancelled');
});
it('detects a dead owner and never relaunches work on recovery', () => {
  const p = cli('plan', '--example');
  const db = new DatabaseSync(join(dir, 'runs.sqlite'));
  db.exec("UPDATE runs SET owner=2000000000,data=json_set(data,'$.phase','running')");
  db.close();
  expect(cli('status', p.id).next).toBe('recover');
  expect(cli('recover', p.id).error.code).toBe('interrupted');
  expect(cli('run', p.id).phase).toBe('failed');
});
it('serves discovery, planning and completion over real MCP stdio without shell or approval tools', async () => {
  const client = new Client({ name: 'agent', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, 'mcp'],
    env: { SWARM_HOME: dir },
  });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('swarm_plan');
    expect(tools).not.toContain('swarm_approve');
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name: `swarm_${name}`, arguments: args });
      expect(reply.isError).toBeFalsy();
      return JSON.parse((reply.content as { text: string }[])[0].text);
    };
    expect((await invoke('capabilities', {})).mode).toBe('simulation');
    const { id } = await invoke('plan', {
      goal: 'Reconcile both regions',
      units: ['Audit East', 'Audit West'],
      inputs: { 'totals.txt': 'east,1' },
    });
    expect((await invoke('run', { id })).phase).toBe('running');
    expect((await invoke('wait', { id })).phase).toBe('completed');
    expect((await invoke('inspect', { id })).jobs[0].artifacts['result.txt']).toContain('Simulation');
  } finally {
    await client.close();
  }
}, 15000);

it('requires an owner-only config at the profile path', () => {
  const profile = join(dir, 'config.json');
  chmodSync(profile, 0o644);
  expect(cli('capabilities').error?.code).toBe('profile');
  chmodSync(profile, 0o600);
  renameSync(profile, `${profile}.old`);
  symlinkSync(`${profile}.old`, profile);
  expect(cli('capabilities').error?.code).toBe('profile');
});

it('never changes permissions through a ledger link', () => {
  const other = join(dir, 'other');
  writeFileSync(other, '', { mode: 0o640 });
  chmodSync(other, 0o640);
  const before = statSync(other).mode;
  symlinkSync(other, join(dir, 'runs.sqlite'));
  expect(cli('list').error?.code).toBe('profile');
  expect(statSync(other).mode).toBe(before);
  expect(statSync(other).size).toBe(0);
});

it('keeps configured key files out of submitted inputs, including aliases', () => {
  const profile = join(dir, 'config.json'),
    file = join(dir, 'api.key');
  const config = JSON.parse(readFileSync(profile, 'utf8'));
  config.worker.key = { file };
  writeFileSync(profile, JSON.stringify(config));
  writeFileSync(file, 'synthetic-test-value', { mode: 0o600 });
  const alias = join(dir, 'input.csv');
  linkSync(file, alias);
  for (const input of [file, alias]) {
    const result = cli('plan', 'audit', '--unit', 'east', '--unit', 'west', '--input', input);
    expect(result.error?.code).toBe('input');
    expect(JSON.stringify(result)).not.toContain('synthetic-test-value');
  }
  expect(cli('list')).toEqual([]);
});

it.skipIf(spawnSync('python3', ['--version']).status === null)(
  'permits recovery after an exited controller is waiting to be reaped',
  () => {
    const p = cli('plan', '--example');
    // The parent holds the exited child until status and recovery have both run.
    const test = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        `
import os, sys, time, sqlite3, subprocess, json
pid=os.fork()
if pid==0:
    os._exit(0)
try:
    def state():
        if sys.platform=="linux":
            with open("/proc/%s/stat" % pid) as f:
                return f.read().rsplit(")",1)[1].strip()[0]
        return subprocess.check_output(["/bin/ps","-p",str(pid),"-o","state="]).strip().decode()[0]
    for i in range(100):
        if state()=="Z":
            break
        time.sleep(.01)
    assert state()=="Z"
    with sqlite3.connect(os.path.join(os.environ["SWARM_HOME"],"runs.sqlite")) as db:
        db.execute("UPDATE runs SET owner=?, data=json_set(data,'$.phase','running')",(pid,))
    def run(command):
        return json.loads(subprocess.check_output([sys.argv[1],sys.argv[2],command,sys.argv[3]]))
    status=run("status")
    assert status["interrupted"] and status["next"]=="recover", status
    assert run("recover")["phase"]=="failed"
finally:
    os.waitpid(pid,0)
`,
        process.execPath,
        entry,
        p.id,
      ],
      { env: { PATH: process.env.PATH, SWARM_HOME: dir }, timeout: 6000, encoding: 'utf8' },
    );
    expect(test.status, test.stderr).toBe(0);
  },
  10000,
);

it('releases an interrupted recovery even when its last cleanup already succeeded', () => {
  const p = cli('plan', '--example');
  const db = new DatabaseSync(join(dir, 'runs.sqlite'));
  db.exec(
    `UPDATE runs SET owner=2000000000,data=json_set(data,'$.phase','failed','$.jobs[0].cleanup','removed')`,
  );
  db.close();
  expect(cli('status', p.id).next).toBe('recover');
  expect(cli('recover', p.id).phase).toBe('failed');
  expect(cli('status', p.id).interrupted).toBe(false);
  const next = cli('plan', '--example');
  expect(cli('run', next.id, '--wait').phase).toBe('completed');
});
