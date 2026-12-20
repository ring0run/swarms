import { isDeepStrictEqual } from 'node:util';
import { Ring0Client, Ring0Error, type Sandbox } from '@ring0/sdk';
import {
  type Config,
  check,
  type Files,
  filesSchema,
  type Job,
  Problem,
  type Run,
  secret,
} from './domain.js';
import type { Shell } from './models.js';

type Ring = NonNullable<Config['ring']>;
export function identity(r: Run, j: Job) {
  return `swarm-${r.id}-${j.unit}-${j.role}`;
}
export function verify(vm: Sandbox, name: string, ring: Ring, seconds: number) {
  const p = vm.network_policy;
  const allow = Array.isArray(ring.egress);
  check(
    vm.id &&
      vm.name === name &&
      vm.size === 'micro' &&
      !vm.vlan_id &&
      !vm.vlan_ip &&
      !vm.vlan_slug &&
      !vm.attached_volumes?.length &&
      vm.hard_ttl_secs > 0 &&
      vm.hard_ttl_secs <= seconds &&
      vm.ttl_action === 'destroy' &&
      p?.inbound === 'ring0-only' &&
      p.outbound === (allow ? 'allow' : ring.egress) &&
      !p.credentials?.length &&
      (!allow || isDeepStrictEqual([...(p.allow_domains ?? [])].sort(), [...ring.egress].sort())),
    'isolation',
    'Ring0 returned unexpected VM identity, networking, storage or lifetime.',
  );
}

const prepare = `python3 -I -c '
import json, pathlib, os, sys
assert os.getuid() == 0
root=pathlib.Path("/workspace")
root.mkdir(mode=0o700,exist_ok=True)
for folder, files in json.load(sys.stdin).items():
    target=root/folder
    target.mkdir(mode=0o700)
    for name, text in files.items():
        (target/name).write_text(text)
print("ready")
'`;
const collect = `python3 -I -c '
import os, stat, json
d=os.open("/workspace/artifacts", os.O_DIRECTORY | os.O_NOFOLLOW)
files={}
size=0
for name in os.listdir(d):
    if not stat.S_ISREG(os.stat(name,dir_fd=d,follow_symlinks=False).st_mode):
        raise ValueError("regular files only")
    f=os.open(name,os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW,dir_fd=d)
    try:
        if not stat.S_ISREG(os.fstat(f).st_mode):
            raise ValueError("regular files only")
        with os.fdopen(f,"rb",closefd=False) as fh:
            data=fh.read(65537)
    finally:
        os.close(f)
    size+=len(data)
    if len(files)>=24 or size>65536:
        raise ValueError("artifact limit")
    files[name]=data.decode("utf-8")
print(json.dumps(files,ensure_ascii=False))
'`;
export function toolOutput(text: string, truncated: boolean) {
  const bytes = Buffer.from(text);
  if (!truncated && bytes.length <= 4096) return text;
  const marker = ' [truncated]';
  const end = 4096 - Buffer.byteLength(marker);
  // Streaming decode leaves an incomplete trailing character out of the preview.
  return new TextDecoder().decode(bytes.subarray(0, end), { stream: true }) + marker;
}
export interface Fleet {
  guard(): Promise<void>;
  create(run: Run, job: Job, save: () => void, signal: AbortSignal): Promise<Shell>;
  collect(job: Job, signal: AbortSignal): Promise<Files>;
  remove(run: Run, job: Job): Promise<void>;
}
export class RingFleet implements Fleet {
  private client: Ring0Client;
  constructor(
    private ring: Ring,
    private seconds: number,
    client?: Ring0Client,
  ) {
    this.client =
      client ??
      new Ring0Client({
        apiUrl: 'https://api.ring0.run',
        apiKey: secret(ring.key),
        timeoutMs: 90000,
        retryAttempts: 1,
      });
  }
  async guard() {
    const r = await this.client.listOrgs();
    check(
      r.active_org_id === this.ring.org &&
        r.orgs.find((o) => o.id === this.ring.org)?.auto_attach_default_vlan === false,
      'organization',
      'Expected the configured active Ring0 organization with automatic VLAN attachment disabled.',
    );
  }
  async create(r: Run, j: Job, save: () => void, signal: AbortSignal): Promise<Shell> {
    signal.throwIfAborted();
    const name = identity(r, j);
    const egress = this.ring.egress;
    j.cleanup = 'pending';
    save();
    // Never interrupt the creating POST. Record its identity even if cancellation arrived in flight.
    const vm = await this.client.createSandbox({
      size: 'micro',
      name,
      idempotency_key: name,
      hard_ttl_secs: this.seconds,
      ttl_action: 'destroy',
      network_policy: {
        inbound: 'ring0-only',
        ...(Array.isArray(egress) ? { outbound: 'allow', allow_domains: egress } : { outbound: egress }),
      },
    });
    check(vm.name === name && vm.id, 'identity', 'Unexpected sandbox name.');
    j.vm = vm.id;
    save();
    verify(vm, name, this.ring, this.seconds);
    signal.throwIfAborted();
    const result = await this.client.exec(
      vm.id,
      {
        cmd: prepare,
        stdin: JSON.stringify({ inputs: r.inputs, artifacts: {} }),
        timeout_secs: 20,
      },
      signal,
    );
    check(
      !result.exit_code && result.stdout.trim() === 'ready',
      'workspace',
      'Could not stage the isolated root workspace.',
    );
    return async (command) => {
      const out = await this.client.exec(
        vm.id,
        {
          cmd: 'bash -s',
          cwd: '/workspace',
          stdin: `${command}\n`,
          timeout_secs: 30,
          max_output_bytes: 4096,
        },
        signal,
      );
      return {
        exit: out.exit_code,
        output: toolOutput(out.stdout + out.stderr, out.truncated),
      };
    };
  }
  async collect(j: Job, signal: AbortSignal) {
    check(j.vm, 'identity', 'Missing sandbox.');
    const out = await this.client.exec(
      j.vm,
      { cmd: collect, timeout_secs: 10, max_output_bytes: 100000 },
      signal,
    );
    check(!out.exit_code && !out.truncated, 'artifact', 'Provide flat UTF-8 files up to 64 KiB total.');
    let raw: unknown;
    try {
      raw = JSON.parse(out.stdout);
    } catch {
      throw new Problem('artifact', 'Malformed artifact response.');
    }
    const files = filesSchema.parse(raw);
    check(files['result.txt']?.trim(), 'artifact', 'Worker did not save a result.txt deliverable.');
    return files;
  }
  async remove(r: Run, j: Job) {
    const name = identity(r, j);
    check(r.org === this.ring.org, 'organization', 'Wrong cleanup organization.');
    check(
      j.vm,
      'cleanup',
      'Missing recorded VM ID. Reconcile with Ring0 or wait for its hard deletion deadline.',
    );
    await this.guard();
    try {
      const vm = await this.client.getSandbox(j.vm);
      check(vm.id === j.vm && vm.name === name, 'identity', 'Refusing to delete an unrelated VM.');
      verify(vm, name, this.ring, this.seconds);
      await this.client.destroySandbox(j.vm);
    } catch (e) {
      if (!(e instanceof Ring0Error && e.status === 404)) throw e;
    }
  }
}
