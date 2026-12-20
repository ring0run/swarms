#!/usr/bin/env node
import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command, CommanderError, Option } from 'commander';
import { z } from 'zod';
import { check, defaults, diagnostic, filename, home, init } from './domain.js';
import { Swarms } from './index.js';
import { example } from './plan.js';

const cli = new Command()
  .name('swarm')
  .description('Delegate independent work to disposable Ring0 microVMs. JSON by default.')
  .version('0.1.0')
  .exitOverride()
  .showHelpAfterError(false);
cli.configureOutput({ writeErr: () => {} });
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const use = async (fn: (s: Swarms) => unknown) => {
  const api = new Swarms();
  try {
    print(await fn(api));
  } finally {
    api.close();
  }
};
cli
  .command('init')
  .description('Create a private profile. Defaults to a free offline simulation.')
  .option('--org <id>', 'enable live Ring0 in this organization')
  .option('--key-file <file>', 'owner-only Ring0 key file instead of RING0_API_KEY')
  .action((o) => {
    check(!o.keyFile || o.org, 'profile', 'Specify --org with --key-file.');
    print(init(home(), defaults(o.org, o.keyFile ? { file: resolve(o.keyFile) } : undefined)));
  });
cli
  .command('capabilities')
  .description('Discover models, limits and guidance offline')
  .action(() => use((s) => s.capabilities()));
cli
  .command('doctor')
  .description('Validate profile and live Ring0 identity without provisioning')
  .action(() => use((s) => s.doctor()));
cli
  .command('list')
  .description('Find recent plan IDs')
  .action(() => use((s) => s.list()));
cli
  .command('plan [goal]')
  .description('Assess solo vs swarm. Live planning uses one model call unless units are supplied.')
  .option('--example', 'use synthetic regional sales assignments')
  .option('--unit <assignment>', 'independent unit, repeat to add more', (v: string, a: string[] = []) => [
    ...a,
    v,
  ])
  .option('--input <file>', 'explicit text file, repeat to add more', (v: string, a: string[] = []) => [
    ...a,
    v,
  ])
  .option('--request-id <key>', 'stable idempotency key for this plan')
  .action((goal, o) =>
    use((s) => {
      check(
        !o.example || (!goal && !o.unit && !o.input),
        'options',
        'Use --example alone or provide your own goal and inputs.',
      );
      if (o.example) return s.plan({ ...example, requestId: o.requestId });
      const inputs: Record<string, string> = {};
      for (const path of o.input ?? []) {
        const name = filename.parse(basename(path));
        const st = lstatSync(path);
        check(
          st.isFile() && st.size <= 65536 && !Object.hasOwn(inputs, name),
          'input',
          'Supply distinct regular text files under 64 KiB.',
        );
        inputs[name] = new TextDecoder('utf8', { fatal: true }).decode(readFileSync(path));
      }
      return s.plan({ goal, units: o.unit, inputs, requestId: o.requestId });
    }),
  );
cli
  .command('run <id>')
  .description('Start a ready plan in the background. Repeating an ID never launches more VMs.')
  .option('--wait', 'wait until the run ends')
  .action((id, o) =>
    use(async (s) => {
      const start = await s.run(id);
      return o.wait ? await s.wait(id, s.config.seconds + 180) : start;
    }),
  );
for (const [command, description] of Object.entries({
  status: 'Inspect progress and next action',
  inspect: 'Return results, tools, artifacts and verdicts',
  cancel: 'Request cancellation and cleanup',
  recover: 'Reconcile interrupted work without replaying calls',
} as const)) {
  cli
    .command(`${command} <id>`)
    .description(description)
    .action((id) => use((s) => s[command as 'status' | 'inspect' | 'cancel' | 'recover'](id)));
}
cli
  .command('wait <id>')
  .description('Bounded wait for completion')
  .addOption(new Option('--seconds <seconds>').default('30'))
  .action((id, o) => use((s) => s.wait(id, z.coerce.number().int().min(1).max(86400).parse(o.seconds))));
cli
  .command('approve <id>')
  .description('Review a pending plan interactively')
  .action((id) =>
    use(async (s) => {
      const r = s.status(id);
      check(
        r.phase === 'approval' && process.stdin.isTTY && process.stderr.isTTY,
        'approval',
        'Approval requires a pending plan and interactive terminal.',
      );
      process.stderr.write(`${JSON.stringify(r, null, 2)}\n`);
      const tty = createInterface({ input: process.stdin, output: process.stderr });
      try {
        check(
          (await tty.question('Type the full plan ID to approve: ')) === r.id,
          'approval',
          'Approval declined.',
        );
        return s.approve(r.id);
      } finally {
        tty.close();
      }
    }),
  );
cli
  .command('dashboard <id>')
  .description('Serve a private read-only run view on loopback or export a standalone HTML report')
  .option('--out <file>', 'write a self-contained snapshot instead of serving')
  .action(async (id, o) => {
    const { dashboard } = await import('./dashboard.js');
    const api = new Swarms();
    print(await dashboard(api, id, o.out));
  });
cli
  .command('mcp')
  .description('Serve agent tools over stdio')
  .action(async () => {
    const { serve } = await import('./mcp.js');
    await serve(new Swarms());
  });
try {
  await cli.parseAsync();
} catch (error) {
  if (error instanceof CommanderError && error.exitCode === 0) process.exitCode = 0;
  else {
    print({
      error:
        error instanceof CommanderError
          ? { code: 'usage', message: 'Check arguments with swarm --help.' }
          : diagnostic(error),
    });
    process.exitCode = 1;
  }
}
