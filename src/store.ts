import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, event, idSchema, Problem, type Run, stamp } from './domain.js';

// A PID may refer to a new process, or to an exited child awaiting reaping.
// Unknown process metadata falls back to the OS liveness check.
function processInfo(pid: number): { exited: boolean; birth: string | null } | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (['Z', 'X', 'x'].includes(fields[0])) return { exited: true, birth: null };
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return { exited: false, birth: fields[19] ? `${boot}:${fields[19]}` : null };
    }
    if (process.platform === 'darwin') {
      const info = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'state=', '-o', 'lstart='], {
        env: { LC_ALL: 'C', TZ: 'UTC' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      }).trim();
      return { exited: info.startsWith('Z'), birth: info.replace(/^\S+\s*/, '') || null };
    }
  } catch {}
}

// One controller per profile. Keep cancellation separate from controller checkpoints.
export class Store {
  private db: DatabaseSync;
  private claims = new WeakMap<Run, string>();
  constructor(dir: string) {
    const file = join(dir, 'runs.sqlite');
    // Create with private permissions from the start. Never chmod an existing path.
    try {
      const fd = openSync(
        file,
        constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
      );
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077)
          throw new Error('Invalid ledger');
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Problem(
        'profile',
        'Use a regular owner-only runs.sqlite (0600) inside your private profile.',
      );
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request TEXT UNIQUE, data TEXT NOT NULL,
        owner INTEGER, cancel INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, token TEXT NOT NULL, birth TEXT);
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
    return this.snapshot(id).s;
  }
  snapshot(id: string) {
    const query = this.db.prepare(
      'SELECT data,owner,cancel,birth FROM runs LEFT JOIN claims USING(id) WHERE id=?',
    );
    const row = query.get(idSchema.parse(id));
    check(row, 'not_found', 'Unknown run.');
    const pid = Number(row.owner);
    let alive = pid > 0;
    if (pid)
      try {
        process.kill(pid, 0);
      } catch (error) {
        alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    if (alive) {
      const info = processInfo(pid);
      if (info?.exited || (info?.birth && row.birth && info.birth !== row.birth)) alive = false;
    }
    // A controller may have committed its final transaction while we checked the PID.
    const current = pid && !alive ? query.get(id) : row;
    check(current, 'not_found', 'Unknown run.');
    return {
      r: JSON.parse(String(current.data)) as Run,
      s: {
        cancel: !!current.cancel,
        alive: current.owner !== row.owner ? !!current.owner : alive,
        pid: Number(current.owner),
      },
    };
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
        const owner = this.signals(id);
        // A recovering controller can exit after its final removal but before releasing the slot.
        check(
          !owner.alive &&
            (owner.pid > 0 || r.phase === 'running' || r.jobs.some((j) => j.cleanup === 'unconfirmed')),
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
      const token = newId();
      this.db
        .prepare('INSERT OR REPLACE INTO claims(id,token,birth) VALUES(?,?,?)')
        .run(id, token, processInfo(process.pid)?.birth ?? null);
      this.claims.set(r, token);
      return r;
    });
  }
  private replace(r: Run) {
    this.db.prepare('UPDATE runs SET data=? WHERE id=?').run(JSON.stringify(r), r.id);
  }
  private token(r: Run) {
    const token = this.claims.get(r);
    check(token, 'ownership', 'Missing controller claim.');
    return token;
  }
  cancelled(r: Run) {
    const row = this.db
      .prepare('SELECT cancel FROM runs JOIN claims USING(id) WHERE id=? AND owner=? AND token=?')
      .get(r.id, process.pid, this.token(r));
    check(row, 'ownership', 'Controller no longer owns run.');
    return !!row.cancel;
  }
  save(r: Run) {
    const result = this.db
      .prepare(
        'UPDATE runs SET data=? WHERE id=? AND owner=? AND id IN (SELECT id FROM claims WHERE token=?)',
      )
      .run(JSON.stringify(r), r.id, process.pid, this.token(r));
    check(result.changes === 1, 'ownership', 'Controller no longer owns run.');
  }
  finish(r: Run, interrupted = false, recover = false) {
    this.atomic(() => {
      if (this.cancelled(r) || interrupted) r.phase = 'cancelled';
      r.ended = stamp();
      event(r, recover ? 'Recovery finished' : `Run ${r.phase}`);
      this.db.prepare('UPDATE runs SET data=?,owner=NULL WHERE id=?').run(JSON.stringify(r), r.id);
      this.db.prepare('DELETE FROM claims WHERE id=?').run(r.id);
    });
    this.claims.delete(r);
  }
}
export const newId = () => randomBytes(10).toString('hex');
