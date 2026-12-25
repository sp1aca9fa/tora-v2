// Backups of the whole database (requirements S6): a dated, compressed SQLite copy on the home PC
// after the daily collect, and a restore into an empty database. Not exported from the package
// index: the web app never needs it.
import {
  type Client,
  type InStatement,
  type ResultSet,
  type Row,
  createClient,
} from '@libsql/client';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

/** Rows read (and written) per request. */
const PAGE = 2000;
/** Rows per request for tables holding files (pictures of up to a few MB each). */
export const BLOB_PAGE = 10;

/** The backups folder: `BACKUP_DIR`, else `~/.local/share/tora/backups`. */
export function backupDir(env: Record<string, string | undefined> = process.env): string {
  const data = env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share');
  return env.BACKUP_DIR?.trim() || join(data, 'tora', 'backups');
}

export const backupName = (day: string) => `tora-${day}.db.gz`;

/**
 * The analysis copy (S19): the latest backup, unpacked, for Claude Code's heavy queries (the MCP
 * `query_sql` tool, analysis scripts), so they never read Turso. `TORA_ANALYSIS_DB`, else
 * `~/.local/share/tora/analysis/tora.db`.
 */
export function analysisCopyPath(env: Record<string, string | undefined> = process.env): string {
  const data = env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share');
  return env.TORA_ANALYSIS_DB?.trim() || join(data, 'tora', 'analysis', 'tora.db');
}
const NAME = /^tora-(\d{4}-\d{2}-\d{2})\.db\.gz$/;

/**
 * A copy kept under a name of its own (`pnpm backup --keep <name>`), or null for a name that cannot
 * be one. Outside `NAME`, so neither pruning nor the analysis copy ever reads it.
 */
export function keptBackupName(name: string): string | null {
  const file = `${name}.db.gz`;
  return /^[a-z0-9-]+$/.test(name) && !NAME.test(file) ? file : null;
}

interface SchemaEntry {
  type: string;
  name: string;
  sql: string;
}

/** The database's tables (parents before the tables pointing at them), then its indexes, triggers and views. */
async function schemaOf(c: Client): Promise<{ tables: SchemaEntry[]; rest: SchemaEntry[] }> {
  const rs = await c.execute(`SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      AND name NOT LIKE 'libsql\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream%' ESCAPE '\\'
    ORDER BY rowid`);
  const entries = rs.rows.map((r) => ({
    type: String(r.type),
    name: String(r.name),
    sql: String(r.sql),
  }));
  const tables = entries.filter((e) => e.type === 'table');
  const parents = new Map<string, string[]>();
  for (const t of tables) {
    const fk = await c.execute({
      sql: 'SELECT DISTINCT "table" AS parent FROM pragma_foreign_key_list(?)',
      args: [t.name],
    });
    parents.set(
      t.name,
      fk.rows.map((r) => String(r.parent)).filter((p) => p !== t.name),
    );
  }
  const ordered: SchemaEntry[] = [];
  const seen = new Set<string>();
  const visit = (t: SchemaEntry, path: Set<string>) => {
    if (seen.has(t.name) || path.has(t.name)) return;
    path.add(t.name);
    for (const p of parents.get(t.name) ?? []) {
      const parent = tables.find((x) => x.name === p);
      if (parent) visit(parent, path);
    }
    seen.add(t.name);
    ordered.push(t);
  };
  for (const t of tables) visit(t, new Set());
  return { tables: ordered, rest: entries.filter((e) => e.type !== 'table') };
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function count(c: Client, table: string): Promise<number> {
  const rs = await c.execute(`SELECT count(*) AS n FROM ${quote(table)}`);
  return Number(rs.rows[0]?.n ?? 0);
}

/**
 * The file behind a local client, opened with Node's own SQLite to write the rows, or null for a
 * hosted database. The libsql client prepares a statement for every row and frees none of them
 * while the copy runs: about 11 KB a row, which took a million rows past 5 GB (measured
 * 2026-12-25). Here one statement is prepared per table. The two connections take turns: neither
 * holds a transaction while the other works. Loaded only here: the collect and the MCP server also
 * read this module, and Node before 22.13 has no SQLite of its own (null: the client writes the rows).
 */
async function openLocalFile(to: Client): Promise<DatabaseSync | null> {
  if (to.protocol !== 'file') return null;
  const list = await to.execute('PRAGMA database_list');
  const file = String(list.rows.find((r) => r.name === 'main')?.file ?? '');
  if (!file) return null;
  const { rows } = await to.execute('PRAGMA foreign_keys');
  const sqlite = await import('node:sqlite').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    console.warn('This Node has no SQLite of its own: copying a large database takes much memory.');
    return null;
  });
  if (!sqlite) return null;
  return new sqlite.DatabaseSync(file, { enableForeignKeyConstraints: Number(rows[0]?.[0]) === 1 });
}

/** An empty blob, as a view on a byte: Node's SQLite writes one with no memory behind it as NULL. */
const EMPTY_BLOB = new Uint8Array(new ArrayBuffer(1), 0, 0);

function sqlValue(v: Row[number] | undefined): SQLInputValue {
  if (v instanceof ArrayBuffer) return v.byteLength > 0 ? new Uint8Array(v) : EMPTY_BLOB;
  return (v ?? null) as SQLInputValue;
}

/** Copies a table's rows in pages, oldest first (a lot before the lots split from it). */
async function copyRows(
  from: Client,
  to: Client,
  local: DatabaseSync | null,
  table: string,
  page = PAGE,
): Promise<number> {
  let prepared: ReturnType<DatabaseSync['prepare']> | undefined;
  let last: number | null = null;
  let copied = 0;
  for (;;) {
    const rs: ResultSet = await from.execute({
      sql: `SELECT rowid AS "__rowid", * FROM ${quote(table)}
        ${last === null ? '' : 'WHERE rowid > ?'} ORDER BY rowid LIMIT ${page}`,
      args: last === null ? [] : [last],
    });
    if (rs.rows.length === 0) return copied;
    const columns = rs.columns.slice(1);
    const insert = `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})`;
    // References are checked at the end of each page, not row by row.
    if (local) {
      prepared ??= local.prepare(insert);
      local.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
      for (const r of rs.rows) prepared.run(...columns.map((_, i) => sqlValue(r[i + 1])));
      local.exec('COMMIT');
    } else {
      const statements: InStatement[] = rs.rows.map((r) => ({
        sql: insert,
        args: columns.map((_, i) => r[i + 1] ?? null),
      }));
      await to.batch(['PRAGMA defer_foreign_keys = ON', ...statements], 'write');
    }
    copied += rs.rows.length;
    last = Number(rs.rows[rs.rows.length - 1]![0]);
    if (rs.rows.length < page) return copied;
  }
}

/** Copies every table, then indexes, triggers and views; checks each table's row count. */
async function copyDatabase(from: Client, to: Client): Promise<{ tables: number; rows: number }> {
  const { tables, rest } = await schemaOf(from);
  let rows = 0;
  const local = await openLocalFile(to);
  try {
    for (const t of tables) {
      await to.execute(t.sql);
      const page = /\bblob\b/i.test(t.sql) ? BLOB_PAGE : PAGE;
      const copied = await copyRows(from, to, local, t.name, page);
      const expected = await count(from, t.name);
      const now = await count(to, t.name);
      if (copied !== expected || now !== expected) {
        throw new Error(`${t.name}: ${now} of ${expected} rows copied`);
      }
      rows += copied;
    }
  } finally {
    // Also undoes a page an error cut short.
    local?.close();
  }
  for (const e of rest) await to.execute(e.sql);
  return { tables: tables.length, rows };
}

export interface BackupResult {
  file: string;
  bytes: number;
  tables: number;
  rows: number;
  /** Rows dropped from the copy because the row they point at was not copied. */
  orphans: number;
}

/**
 * Deletes the copy's rows whose parent is missing (a child written while the tables were copied
 * one by one, its parent after that table was done): the copy becomes a consistent, slightly
 * earlier state, which a database enforcing references accepts on restore. Repeats until none are
 * left (a dropped lot leaves its events orphaned). The copy has references off: no cascades.
 *
 * Only rows created during the copy are dropped: a row from before it whose parent is missing
 * was re-pointed mid-copy (say, merged into a product created after its table was copied), and
 * dropping it would lose real data from the backup. Then (or when the table has no time column
 * to tell) the backup fails, and the next run tries again (requirements S6).
 */
async function dropOrphans(c: Client, startedAt: Date): Promise<number> {
  let dropped = 0;
  for (;;) {
    const rs = await c.execute('PRAGMA foreign_key_check');
    if (rs.rows.length === 0) return dropped;
    const byTable = new Map<string, Set<number>>();
    for (const r of rs.rows) {
      const ids = byTable.get(String(r[0])) ?? new Set<number>();
      ids.add(Number(r[1]));
      byTable.set(String(r[0]), ids);
    }
    for (const [table, ids] of byTable) await checkWrittenDuringCopy(c, table, ids, startedAt);
    const statements: InStatement[] = [];
    for (const [table, ids] of byTable) {
      for (const id of ids) {
        statements.push({ sql: `DELETE FROM ${quote(table)} WHERE rowid = ?`, args: [id] });
      }
    }
    await c.batch(statements, 'write');
    dropped += statements.length;
  }
}

/**
 * When a row was written: `created_at`, else the column tables without one stamp on insert (feed
 * posts are received, notices and messages sent, box cards read, lottery marks set).
 */
const WRITTEN_AT = ['created_at', 'received_at', 'sent_at', 'read_at', 'updated_at'];

/** Throws unless every one of these rows of `table` was written at or after `startedAt`. */
async function checkWrittenDuringCopy(
  c: Client,
  table: string,
  ids: Set<number>,
  startedAt: Date,
): Promise<void> {
  const fail = (why: string) => {
    throw new Error(
      `${table}: ${why} points at a row missing from the copy (changed during the backup); ` +
        'try again',
    );
  };
  const columns = await c.execute({
    sql: 'SELECT name FROM pragma_table_info(?)',
    args: [table],
  });
  const names = new Set(columns.rows.map((r) => String(r[0])));
  const column = WRITTEN_AT.find((n) => names.has(n));
  if (!column) fail('a row with no creation time');
  const list = [...ids];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const rs = await c.execute({
      sql: `SELECT rowid, ${quote(column!)} FROM ${quote(table)}
        WHERE rowid IN (${chunk.map(() => '?').join(', ')})`,
      args: chunk,
    });
    const created = new Map(rs.rows.map((r) => [Number(r[0]), r[1]]));
    for (const id of chunk) {
      const at = created.get(id);
      const ms = typeof at === 'string' ? Date.parse(at) : NaN;
      // Unknown stays unknown: a row whose creation time cannot be read is not taken as new.
      if (Number.isNaN(ms) || ms < startedAt.getTime()) fail('a row from before the backup');
    }
  }
}

const WORK = 'tora-backup-';
/** Well past the longest backup, so one still running keeps its folder. */
const WORK_KEEP_MS = 6 * 3_600_000;

/** A killed run cannot remove its own folder, which holds the whole database uncompressed. */
async function removeOldWork(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    // The name `mkdtemp` gives: the prefix and six characters.
    if (!name.startsWith(WORK) || !/^[A-Za-z0-9]{6}$/.test(name.slice(WORK.length))) continue;
    const old = join(folder, name);
    const made = await stat(old).catch(() => null);
    if (!made?.isDirectory() || Date.now() - made.mtimeMs <= WORK_KEEP_MS) continue;
    await rm(old, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Writes a compressed SQLite copy of the database to `file` (the whole file appears at once: a
 * copy cut short never looks complete).
 */
export async function backupDatabase(
  source: Client,
  file: string,
  startedAt = new Date(),
): Promise<BackupResult> {
  await removeOldWork(tmpdir());
  const work = await mkdtemp(join(tmpdir(), WORK));
  try {
    const copy = join(work, 'tora.db');
    const target = createClient({ url: `file:${copy}` });
    // References off while copying (libsql turns them on): a row written mid-copy without its
    // parent would otherwise fail the whole backup. dropOrphans then removes such rows (only
    // those created since `startedAt`).
    await target.execute('PRAGMA foreign_keys = OFF');
    let result: { tables: number; rows: number; orphans: number };
    try {
      const copied = await copyDatabase(source, target);
      const orphans = await dropOrphans(target, startedAt);
      result = { tables: copied.tables, rows: copied.rows - orphans, orphans };
      const check = await target.execute('PRAGMA integrity_check');
      if (String(check.rows[0]?.[0]) !== 'ok') throw new Error('the copy failed its check');
    } finally {
      target.close();
    }
    const part = `${file}.part`;
    await pipeline(createReadStream(copy), createGzip({ level: 9 }), createWriteStream(part));
    await rename(part, file);
    return { file, bytes: (await stat(file)).size, ...result };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Loads a backup (`.db.gz`, or a plain SQLite file) into `target`, which must be empty (no tables):
 * a restore never overwrites data.
 */
export async function restoreDatabase(
  file: string,
  target: Client,
): Promise<{ tables: number; rows: number }> {
  const existing = await target.execute(`SELECT count(*) AS n FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      AND name NOT LIKE 'libsql\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream%' ESCAPE '\\'`);
  if (Number(existing.rows[0]?.n ?? 0) > 0) {
    throw new Error(
      'The target database is not empty. Restore into a new, empty database (see docs/backups.md).',
    );
  }
  const work = await mkdtemp(join(tmpdir(), 'tora-restore-'));
  try {
    let copy = file;
    if (file.endsWith('.gz')) {
      copy = join(work, 'tora.db');
      await pipeline(createReadStream(file), createGunzip(), createWriteStream(copy));
    }
    // Whole numbers read exactly, however large.
    const source = createClient({ url: `file:${copy}`, intMode: 'bigint' });
    try {
      return await copyDatabase(source, target);
    } finally {
      source.close();
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Day arithmetic on `YYYY-MM-DD`. */
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Backups kept: every one of these last days, and the first of each of these last months. */
export const BACKUP_KEEP_DAYS = 30;
export const BACKUP_KEEP_MONTHS = 12;

/**
 * The backups kept on `today`: the last 30 days, plus the first of each month for 12 months
 * (this month included).
 */
export function backupsToKeep(days: string[], today: string): Set<string> {
  const keep = new Set(days.filter((d) => d > addDays(today, -BACKUP_KEEP_DAYS) && d <= today));
  const [y, m] = today.split('-').map(Number) as [number, number];
  const oldestMonth = new Date(Date.UTC(y, m - BACKUP_KEEP_MONTHS, 1)).toISOString().slice(0, 7);
  const firstOfMonth = new Map<string, string>();
  for (const d of [...days].sort()) {
    const month = d.slice(0, 7);
    if (month >= oldestMonth && d <= today && !firstOfMonth.has(month)) firstOfMonth.set(month, d);
  }
  for (const d of firstOfMonth.values()) keep.add(d);
  return keep;
}

/** Day of each backup in the folder. */
export async function listBackups(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.flatMap((n) => n.match(NAME)?.[1] ?? []).sort();
}

/** Deletes the backups no longer kept; returns how many. */
export async function pruneBackups(dir: string, today: string): Promise<number> {
  const days = await listBackups(dir);
  const keep = backupsToKeep(days, today);
  let removed = 0;
  for (const d of days) {
    if (keep.has(d)) continue;
    await rm(join(dir, backupName(d)), { force: true });
    removed++;
  }
  return removed;
}

/** Takes the sources kept from AI models out of a fresh analysis copy (scripts read it directly). */
async function scrubAnalysisCopy(file: string): Promise<void> {
  const script = await readFile(
    join(import.meta.dirname, '../../../ops/scrub-analysis.sql'),
    'utf8',
  );
  const client = createClient({ url: `file:${file}` });
  try {
    await client.executeMultiple(script);
    const { rows } = await client.execute('pragma integrity_check');
    if (rows[0]?.[0] !== 'ok') throw new Error('the scrubbed copy fails its integrity check');
  } finally {
    client.close();
  }
}

/** An interrupted run's file holds everything, so it does not stay, whether or not a refresh is due. */
async function removeOldParts(target: string): Promise<void> {
  const folder = dirname(target);
  const stem = `${basename(target)}.part`;
  for (const name of await readdir(folder).catch(() => [])) {
    if (!name.startsWith(stem)) continue;
    const old = join(folder, name);
    const file = await stat(old).catch(() => null);
    if (file && Date.now() - file.mtimeMs > 3_600_000) await rm(old, { force: true });
  }
}

/**
 * Unpacks the latest backup to `target` when it is newer than the copy there, without the sources
 * kept from AI models (the file is replaced whole, or not at all when that fails). Returns the
 * backup's day, or null when there is no backup.
 */
export async function refreshAnalysisCopy(dir: string, target: string): Promise<string | null> {
  await removeOldParts(target);
  const day = (await listBackups(dir)).at(-1);
  if (!day) return null;
  const file = join(dir, backupName(day));
  const [backup, copy] = await Promise.all([stat(file), stat(target).catch(() => null)]);
  if (copy && copy.mtimeMs >= backup.mtimeMs) return day;
  await mkdir(dirname(target), { recursive: true });
  // Its own file, so a run publishes only what it scrubbed itself (ops/copy-backups.sh also refreshes
  // the copy).
  const part = `${target}.part.${process.pid}`;
  const leftovers = () => Promise.all(['', '-journal'].map((e) => rm(part + e, { force: true })));
  await leftovers();
  try {
    await pipeline(createReadStream(file), createGunzip(), createWriteStream(part));
    await scrubAnalysisCopy(part);
  } catch (error) {
    await leftovers();
    throw error;
  }
  await rename(part, target);
  return day;
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}
