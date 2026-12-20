import { randomBytes } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, event, idSchema, type Run, stamp } from './domain.js';

// One controller per profile. Keep cancellation separate from controller checkpoints.
export class Store {
  private db: DatabaseSync;
  constructor(dir: string) {
    const file = join(dir, 'runs.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request TEXT UNIQUE, data TEXT NOT NULL,
        owner INTEGER, cancel INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS planning (key TEXT PRIMARY KEY);
      CREATE UNIQUE INDEX IF NOT EXISTS active ON runs((1)) WHERE owner IS NOT NULL;`);
  }
  close() {
    this.db.close();
  }
  private atomic<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  get(id: string): Run {
    const row = this.db.prepare('SELECT data FROM runs WHERE id=?').get(idSchema.parse(id));
    check(row, 'not_found', 'Unknown run ID. See swarm list.');
    return JSON.parse(String(row.data));
  }
  byKey(key: string) {
    const row = this.db.prepare('SELECT id FROM runs WHERE request=?').get(key);
    return row ? this.get(String(row.id)) : undefined;
  }
  list() {
    return this.db
      .prepare(
        `SELECT id, json_extract(data,'$.phase') AS phase, json_extract(data,'$.goal') AS goal, json_extract(data,'$.created') AS created FROM runs ORDER BY rowid DESC LIMIT 100`,
      )
      .all();
  }
  // Claim the key before a billable planner request. A lost response must not trigger a second charge.
  reservePlan(key: string) {
    this.atomic(() => {
      check(
        !this.byKey(key) &&
          this.db.prepare('INSERT OR IGNORE INTO planning(key) VALUES(?)').run(key).changes === 1,
        'reserved',
        'Planner request already submitted. Check existing plans before using a new request ID.',
      );
    });
  }
  insert(run: Run, key?: string) {
    this.atomic(() => {
      check(!key || !this.byKey(key), 'duplicate', 'Request ID already used. Retrieve the existing plan.');
      if (key) {
        if (!run.planner.requests)
          check(
            !this.db.prepare('SELECT 1 FROM planning WHERE key=?').get(key),
            'reserved',
            'Planner request already submitted.',
          );
        this.db.prepare('DELETE FROM planning WHERE key=?').run(key);
      }
      this.db
        .prepare('INSERT INTO runs(id,request,data) VALUES(?,?,?)')
        .run(run.id, key ?? null, JSON.stringify(run));
    });
  }
  signals(id: string) {
    const row = this.db.prepare('SELECT owner,cancel FROM runs WHERE id=?').get(id);
    check(row, 'not_found', 'Unknown run.');
    const pid = Number(row.owner);
    let alive = pid > 0;
    if (pid)
      try {
        process.kill(pid, 0);
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    return { cancel: !!row.cancel, alive, pid };
  }
  approve(id: string) {
    return this.atomic(() => {
      const r = this.get(id);
      check(r.phase === 'approval', 'phase', 'This run does not require approval.');
      r.phase = 'ready';
      r.approved = stamp();
      event(r, 'Approved in the interactive CLI');
      this.replace(r);
      return r;
    });
  }
  cancel(id: string) {
    return this.atomic(() => {
      const r = this.get(id);
      if (r.phase === 'running') this.db.prepare('UPDATE runs SET cancel=1 WHERE id=?').run(id);
      if (r.phase === 'approval' || r.phase === 'ready') {
        r.phase = 'cancelled';
        r.ended = stamp();
        event(r, 'Cancelled before launch');
        this.replace(r);
      }
      return r;
    });
  }
  claim(id: string, hash: string, recover = false) {
    return this.atomic(() => {
      const r = this.get(id);
      if (recover) {
        check(
          !this.signals(id).alive &&
            (r.phase === 'running' || r.jobs.some((j) => j.cleanup === 'unconfirmed')),
          'phase',
          'No interrupted controller or unfinished cleanup.',
        );
      } else {
        check(r.phase === 'ready', 'phase', 'Only a ready plan can start. Check status before retrying.');
        check(r.configHash === hash, 'changed', 'Profile changed. Create a fresh plan.');
        r.phase = 'running';
        r.started = stamp();
        event(r, 'Controller started');
      }
      check(
        !this.db.prepare('SELECT 1 FROM runs WHERE owner IS NOT NULL AND id<>?').get(id),
        'busy',
        'Another run owns this profile. Wait for completion or recover an interrupted run.',
      );
      this.db.prepare('UPDATE runs SET data=?,owner=? WHERE id=?').run(JSON.stringify(r), process.pid, id);
      return r;
    });
  }
  private replace(r: Run) {
    this.db.prepare('UPDATE runs SET data=? WHERE id=?').run(JSON.stringify(r), r.id);
  }
  save(r: Run, release = false) {
    const result = this.db
      .prepare('UPDATE runs SET data=?,owner=? WHERE id=? AND owner=?')
      .run(JSON.stringify(r), release ? null : process.pid, r.id, process.pid);
    check(result.changes === 1, 'ownership', 'Controller no longer owns run.');
  }
}
export const newId = () => randomBytes(10).toString('hex');
