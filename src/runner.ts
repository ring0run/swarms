import { execute } from './controller.js';
import { diagnostic, home, load } from './domain.js';
import { Store } from './store.js';

const abort = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => abort.abort());
try {
  const dir = home();
  const cfg = load(dir);
  const db = new Store(dir);
  try {
    await execute(db, cfg, process.argv[2], {
      signal: abort.signal,
      started: (r) => process.send?.({ id: r.id }),
    });
  } finally {
    db.close();
  }
} catch (e) {
  if (process.connected) process.send?.({ error: diagnostic(e) });
  process.exitCode = 1;
}
