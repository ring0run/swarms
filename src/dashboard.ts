import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Problem } from './domain.js';
import type { Swarms } from './index.js';

type Report = ReturnType<Swarms['inspect']>;
const escapeHtml = (t: string) =>
  t.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const formatSummary = (value: string) =>
  escapeHtml(value)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/\x60([^\x60\n]+)\x60/g, '<code>$1</code>');
const section = (title: string, content: string) =>
  `<details><summary>${escapeHtml(title)}</summary><pre>${escapeHtml(content)}</pre></details>`;
const pill = (label: string) => `<span class="pill ${escapeHtml(label)}">${escapeHtml(label)}</span>`;
const usd = (v: number) => `$${v.toFixed(6)}`;
const count = (v: number | null) => (v === null ? 'Unknown' : v.toLocaleString('en-US'));
const styles = `
*{box-sizing:border-box}body{background:#f6f6f1;color:#1b2d29;font:15px/1.55 system-ui,sans-serif;margin:0;overflow-wrap:anywhere}
main,header{max-width:1160px;margin:auto;padding:0 32px}header,.row{display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap}
header{padding-block:22px;border-bottom:1px solid #cbd3cd}strong{font-size:20px;letter-spacing:-.7px;display:flex;align-items:center;gap:10px}
svg{width:30px;fill:#087355}main{padding-block:36px 80px}small,time,code,.label,.pill{font:12px/1.5 ui-monospace,monospace;color:#566961}
.label,.pill{letter-spacing:1px;text-transform:uppercase;font-weight:600}.pill{border-radius:6px;background:#e5ebe8;padding:4px 9px}
.completed,.pass,.done{color:#155c44;background:#d9efdc}.running,.approval,.review,.inconclusive{color:#855208;background:#ffedc4}
.failed,.reject,.cancelled,.error{color:#992d21;background:#ffe3db}
h1{font-size:clamp(25px,4vw,40px);letter-spacing:-1.2px;line-height:1.17;max-width:910px;margin:17px 0 14px}
p{margin:10px 0;white-space:pre-wrap}h2{font-size:20px;margin:28px 0 12px;line-height:1.35;letter-spacing:-.35px}
.stats{display:grid;grid-template-columns:repeat(5,1fr);gap:1px;background:#d6ded8;border:1px solid #d6ded8;margin:24px 0 36px;border-radius:12px;overflow:hidden}
.stats div{background:#fff;padding:16px 20px}.stats b{display:block;font-size:24px;letter-spacing:-.8px;font-weight:550;font-variant-numeric:tabular-nums}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
article{border:1px solid #d5dcd7;border-radius:12px;background:#fff;padding:20px;min-width:0}
article.verifier{background:#eff5f0}article h3{display:flex;align-items:center;gap:10px;margin:0;font-size:17px}
article p{margin:16px 0}article small{display:block;margin:6px 0 12px}
summary{cursor:pointer;padding:11px 0;font-weight:550}summary:hover{color:#087355}
details{border-top:1px solid #d4ded6}pre{padding:14px;background:#18362e;color:#ebfaf3;white-space:pre-wrap;font-size:13px;border-radius:7px;margin:0 0 12px}
footer{margin-top:32px}footer div{display:flex;gap:18px;padding:5px 0}time{white-space:nowrap}
@media(max-width:760px){.grid{grid-template-columns:1fr}.stats{grid-template-columns:repeat(2,1fr)}.stats div:first-child{grid-column:1/-1}.stats div{padding:10px 14px}header,main{padding-inline:16px}article{padding:15px}}
`;
function card(r: Report, j: Report['jobs'][number]) {
  const model = r.models?.[j.role];
  return `<article class="${j.role}">
  <div class=row><h3>${j.role === 'worker' ? 'Worker' : 'Independent check'}</h3>${pill(j.verdict ?? j.state)}</div>
  <small>${model ? `${escapeHtml(model)} · ` : ''}${j.usage.requests} model calls · ${usd(j.usage.usd)}</small>
  ${j.error ? `<p class=error>${escapeHtml(j.error.message)}</p>` : ''}
  <p>${formatSummary(j.result ?? '')}</p>
  ${j.independentResult ? section('Independent finding', j.independentResult) : ''}
  ${Object.entries(j.artifacts)
    .map(([name, text]) => section(name, text))
    .join('')}
  ${j.tools.length ? section(`Tool calls (${j.tools.length})`, j.tools.map((t) => `$ ${t.command}\n${t.output}\nExit ${t.exit}`).join('\n\n')) : ''}
  ${j.vm ? `<small>${escapeHtml(j.vm)} · ${escapeHtml(j.cleanup ?? '')}</small>` : ''}
  </article>`;
}
export function render(r: Report, live = false) {
  const metrics = [
    ['Inference', usd(r.inferenceUsdIncludingUnconfirmed)],
    ['Input', count(r.tokens.input)],
    ['Cached input', count(r.tokens.cachedInput)],
    ['Output', count(r.tokens.output)],
    ['Tool calls', count(r.jobs.reduce((n, j) => n + j.tools.length, 0))],
  ];
  return `<!doctype html><html lang="en"><head><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  ${live && r.phase === 'running' && !r.interrupted ? '<meta http-equiv="refresh" content="5">' : ''}
  <title>Swarms · ${escapeHtml(r.id)}</title><style>${styles}</style></head>
  <body><header><strong><svg aria-hidden="true" viewBox="0 0 32 32"><path d="M4 5h21l-5 6H0zm7 8h21l-5 6H6zm-6 8h21l-5 6H0z"/></svg>Swarms</strong><code>${escapeHtml(r.mode)} / ${escapeHtml(r.id)}</code></header>
  <main><div class=row><span class=label>Run report · ${escapeHtml(r.created.slice(0, 16).replace('T', ' '))} UTC</span>${pill(r.phase)}</div>
  <h1>${escapeHtml(r.goal)}</h1><p>${escapeHtml(r.reason)}</p>
  ${r.error ? `<p class=error>${escapeHtml(r.error.message)}</p>` : ''}
  ${r.next === 'recover' ? '<p class=error>Recovery required. Check the controller and VM cleanup.</p>' : ''}
  <div class=stats>${metrics.map(([k, v]) => `<div><span class=label>${k}</span><b>${v}</b></div>`).join('')}</div>
  ${r.unconfirmedUsd ? `<p>Inference includes ${usd(r.unconfirmedUsd)} for unconfirmed requests.</p>` : ''}
  ${r.units
    .map(
      (unit, i) =>
        `<h2>${String(i + 1).padStart(2, '0')} &nbsp; ${escapeHtml(unit)}</h2><div class=grid>${r.jobs
          .filter((j) => j.unit === i + 1)
          .map((j) => card(r, j))
          .join('')}</div>`,
    )
    .join('')}
  <footer><details><summary>Run timeline · ${r.events.length} events</summary>${r.events.map((e) => `<div><time>${e.at.slice(11, 19)} UTC</time>${escapeHtml(e.message)}</div>`).join('')}</details>
  <small>Reserved ${usd(r.estimateUsd)} including estimated compute. Cached input is included in input. Inference excludes compute.</small></footer></main></body></html>`;
}
export async function dashboard(api: Swarms, id: string, out?: string) {
  const r = api.inspect(id);
  if (out) {
    api.close();
    try {
      writeFileSync(out, render(r), { flag: 'wx', mode: 0o600 });
    } catch {
      throw new Problem('output', 'Choose a writable new file for this private report.');
    }
    return { file: resolve(out) };
  }
  const token = `/${randomBytes(24).toString('hex')}`;
  const server = createServer((req, res) => {
    if (
      req.method !== 'GET' ||
      req.url !== token ||
      req.headers.host !== `127.0.0.1:${req.socket.localPort}`
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const page = render(api.inspect(id), true);
      res
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
        })
        .end(page);
    } catch {
      res.writeHead(503).end();
    }
  });
  return new Promise<{ url: string }>((ok, fail) => {
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      if (a && typeof a === 'object') ok({ url: `http://127.0.0.1:${a.port}${token}` });
    });
  });
}
