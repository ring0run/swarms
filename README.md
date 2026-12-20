# Swarms

Give your agent a workforce.

Swarms lets an existing agent decide when to split a task, hire disposable [Ring0](https://ring0.run) microVMs and bring back evidence for review. The originating agent keeps its memory, user relationship and responsibility for the final answer. Use the CLI, a TypeScript client or the stdio MCP server.

## Try it offline

Use Node 24 and pnpm 12.11.2 on macOS or Linux. The package is private. Build it from this checkout.

```sh
pnpm install --frozen-lockfile
pnpm check
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dist/cli.js" "$HOME/.local/bin/swarm"
export PATH="$HOME/.local/bin:$PATH"
export SWARM_HOME="$(mktemp -d)"
swarm init
swarm doctor
id=$(swarm plan --example | jq -r .id)
swarm run "$id" --wait
swarm inspect "$id"
swarm dashboard "$id"
```

Open the printed loopback URL. Ctrl-C stops the viewer. Use `swarm dashboard "$id" --out report.html` to save an offline snapshot. Reports include commands, outputs and artifacts. Keep them private.

Simulation checks orchestration, persistence and cancellation using placeholder results. It makes zero network calls. The shell snippets use jq to extract IDs. The CLI itself only needs Node and its installed packages.

## Run live

Pick a dedicated test organization and a new, private profile directory. Keep automatic VLAN attachment disabled. Supply `RING0_API_KEY` and `OPENROUTER_API_KEY` through your secret manager, or use `--key-file /absolute/path` for an owner-only Ring0 key. The controller checks the exact active organization before provisioning.

```sh
export SWARM_HOME="$HOME/.config/swarms-test"
swarm init --org "$RING0_TEST_ORG"
swarm doctor
swarm capabilities
swarm plan "Write a short thank-you note"
swarm plan "Reconcile March ticket counts and revenue independently by region. Include route subtotals and show your checks." \
  --input examples/east.csv --input examples/west.csv --request-id march-audit
```

Live planning without explicit units sends the goal, file names and egress policy to the planner once. A simple goal should return `solo`. Review assignments and the reservation before calling `run`. To supply the decomposition yourself and skip paid planning, repeat `--unit` or try the fixed synthetic example.

```sh
swarm plan --example --request-id sales-demo
swarm run <id>
swarm status <id>
swarm wait <id> --seconds 30
swarm inspect <id>
```

Replace `<id>` with the returned ID. For the files under `examples/`, the March reconciliation should produce 89 tickets and 1,035 revenue for East, 97 tickets and 1,270 for West. The smaller built-in example has different data. It should yield East 5 / 75 and West 4 / 80.

## Agent contract

Results are JSON on stdout. Invalid invocations and immediate errors return a nonzero exit code and an `error` with `code` and `message`. A successful status read can describe a failed run. Always examine `phase`, `next`, and `cleanupUnconfirmed`.

| Phase | Action |
| --- | --- |
| `solo` | Have the original agent do the work directly. No VMs launch. |
| `approval` | Ask the operator to review and type the ID in `swarm approve <id>` on a terminal. |
| `ready` | Start exactly this plan with `swarm run <id>`. |
| `running` | Continue other work. Call `wait` with a bounded timeout, or `status` on reconnect. |
| `completed` | Inspect the results, artifacts, tool traces and verification evidence. Check the mode. |
| `review` | A verifier rejected the work or could not establish correctness. Reconcile before acting. |
| `failed` or `cancelled` | Inspect job errors, remaining evidence and outstanding cleanup. |

The host keeps a private SQLite ledger in `SWARM_HOME` (default `~/.config/swarms`). `swarm list` returns the latest 100 plans. Give retries the same request ID and identical parameters. A lost automatic planning response reserves its key to prevent duplicate charges. Check the ledger before starting over with a new key. Calling `run` again on a running or terminal ID returns its status. A profile admits one active run, with parallelism inside that run. A policy change requires a new plan.

The detached controller survives a client disconnect. It needs a running host. `swarm cancel <id>` signals it to stop dispatch, abort model calls and remove machines. Use `wait` to check for cleanup. If the controller died, or cleanup was unconfirmed, use `swarm recover <id>`. Recovery checks the active organization, recorded VM ID, name and isolation policy before removal. A missing ID or mismatch leaves cleanup unconfirmed. Check the original test organization and the hard deadline. It never retries prior agent actions. Ring0 also gets a hard destruction deadline per VM.

### MCP and SDK

For a local MCP client, use the absolute installed executable, arguments `["mcp"]`, and the controller's environment. The server exposes `swarm_capabilities`, `swarm_doctor`, `swarm_plan`, `swarm_run`, `swarm_wait`, `swarm_inspect`, `swarm_list`, `swarm_status`, `swarm_cancel` and `swarm_recover`. It accepts literal input text keyed by file name. It cannot read arbitrary host paths or approve a plan. For agents with shell access, the optional [skill](skills/swarm/SKILL.md) covers when to delegate and how to reconnect. No framework plugin is required.

```ts
import { Swarms } from './dist/index.js'

const swarms = new Swarms()
try {
  const plan = await swarms.plan({
    goal: 'Reconcile the two regions',
    inputs: { 'orders.csv': 'region,count\nEast,4\nWest,9' },
    units: ['Total East orders', 'Total West orders'],
    requestId: 'orders-march-v1'
  })
  if (plan.phase === 'ready') await swarms.run(plan.id)
  console.log(await swarms.wait(plan.id, 30))
} finally {
  swarms.close()
}
```

## Execution and trust

- Each worker gets a fresh microVM with root Bash under `/workspace`. The model runs through a controller-side OpenAI-compatible Chat Completions endpoint. Only the controller holds provider and Ring0 credentials. There is no cloned Slack adapter, Courier identity, shared disk or automatic recursive delegation.
- Supply up to 24 flat UTF-8 inputs per plan, at most 64 KiB of serialized JSON. Every job gets the same copies in `inputs/`. Only send data authorized for the compute and inference providers. Worker and verifier prompts include bounded previews of approved files. Tool output can reach the model. Egress defaults to `deny` inside the VM. An operator can set `ring.egress` to an array of allowed domains or explicitly choose `open`.
- Workers save `artifacts/result.txt` plus optional text files. The verifier solves the assignment on a fresh VM before seeing the candidate. The comparison sees full inputs up to 4 KiB serialized, otherwise only file names and sizes alongside the independent result. Then a tool-free comparison receives its independent result and the full candidate artifacts. Candidates over 14,000 serialized bytes require manual review. A model verdict is evidence, never authority to perform an external action.
- Inputs, output text, commands and traces remain in the profile until the operator removes them. No private chain of thought is collected by the CLI. Keep the profile directory private (0700) and its configuration, ledger and key files owner-only (0600). Use regular files. The CLI rejects configured key files as inputs, including hard links. Terminal approval is a workflow step for trusted local users. An agent with unrestricted access to the controller's account can change local policy. For stronger separation, expose only MCP from a dedicated account.
- Cancellation cannot undo completed external actions. Use disposable data, narrow egress and provider-level quotas.

## Cost and scheduling

Edit the generated `config.json` before planning. Each of `planner`, `worker` and `verifier` accepts a model name, base URL, credential reference (`{"env":"NAME"}` or `{"file":"/absolute/path"}`) and input/output USD per million tokens. Set `verifier` to `null` to skip verification. The defaults pair DeepSeek V4.1 Flash 1214 with GPT-4.1 mini for planning and verification. Model responses must fit within 512 KiB. Check the rates for your provider, especially custom endpoints. The models need token usage, tool calls and JSON output support.

Defaults allow 12 units, four concurrent lanes, six model turns per VM and 600 seconds per run. Each lane cleans up its worker before provisioning the verifier. The scheduler stops dispatching on provider, isolation or cleanup failures and after at least half of four or more settled workers fail. Individual commands time out after 30 seconds. Tool output is clipped to 4 KiB. Repeating the same command a third time stops that job.

`estimateUsd` reserves the planner cost, all potential model turns at configured rates and full VM lifetimes at the assumed micro rate of $0.0000025 per second. The default automatic approval threshold is $0.50 and the per-plan admission limit is $2. Requests are bounded by serialized input size and output tokens. Missing usage stops dispatch and retains the unconfirmed reservation. Inference accounting uses reported cost when available and falls back to configured rates. Cached tokens are a subset of input. Provider charges, tokenization and compute rates can differ from estimates. Enforce any absolute billing ceiling separately with the provider. These controls apply per plan.

## Verification

`pnpm check` typechecks, lints, builds and runs the offline suites, including subprocess, SQLite, VM policy, budget, blind review and MCP tests. CI also builds the Docker image. To run a containerized controller, mount a persistent private profile owned by the container user and keep the container running through completion. Use `run <id> --wait` for one-shot containers.

## License

[MIT](LICENSE) © 2026 ring0.run
