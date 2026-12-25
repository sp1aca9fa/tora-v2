import { createClient } from '@libsql/client';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { beforeEach, expect, it } from 'vitest';
import {
  BLOB_PAGE,
  backupDatabase,
  backupName,
  backupsToKeep,
  listBackups,
  pruneBackups,
  refreshAnalysisCopy,
  restoreDatabase,
} from './backup';
import { type Db, createDb } from './client';
import { migrateDb } from './migrate';
import { seedCollection } from './seed';
import { insertObservations } from './sources';
import { createUser } from './users';
import { portfolioValuation } from './valuation';

let dir: string;
let db: Db;
let userId: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tora-backup-test-'));
  db = createDb({ url: `file:${join(dir, 'live.db')}` });
  await migrateDb(db);
  userId = (
    await createUser(db, 'a', { passwordHash: 'x', totpSecretEnc: 'y', backupCodeHashes: [] })
  ).user.id;
  return () => rm(dir, { recursive: true, force: true });
});

/** Every row of every table, in order. */
async function contents(d: Db) {
  const tables = await d.all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  );
  const out: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    out[name] = await d.all(sql.raw(`SELECT * FROM "${name}" ORDER BY rowid`));
  }
  return out;
}

it('restores a backup into an empty database exactly (scenario 8)', async () => {
  // Lots with history and pulls from a box (a lot pointing at another), and a collected price.
  await seedCollection(db, userId);
  const [lot] = await db.all<{ product_id: string }>(sql`SELECT product_id FROM holdings LIMIT 1`);
  await insertObservations(db, [
    {
      productId: lot!.product_id,
      source: 'shop',
      observationType: 'sold',
      bucket: null,
      priceBase: 21_000,
      priceOriginal: 21_000,
      currency: 'JPY',
      observedAt: '2026-10-01T12:00:00.000+09:00',
      fetchedAt: '2026-10-01T12:00:00.000+09:00',
      externalRef: 'a',
      raw: { title: 'ﾃｽﾄ "quoted"', n: 1.5 },
    },
  ]);
  // Pictures, over more than one page of rows holding files.
  const at = '2026-10-01T12:00:00.000+09:00';
  await db.run(sql`INSERT INTO stores (id, source, source_key, chain, name, codes, created_at, updated_at)
    VALUES ('s', 'board', 'k', 'megastore', 'Megastore', '[]', ${at}, ${at})`);
  await db.run(sql`INSERT INTO store_posts (id, source, external_id, text, posted_at, received_at, store_ids)
    VALUES ('p', 'board', '1', 'In stock', ${at}, ${at}, '["s"]')`);
  for (let i = 0; i < BLOB_PAGE * 2 + 1; i++) {
    await db.run(sql`INSERT INTO store_post_images (id, post_id, position, bytes, content_type, created_at)
      VALUES (${`i${i}`}, 'p', ${i}, ${Buffer.from([0xff, 0xd8, i])}, 'image/jpeg', ${at})`);
  }
  const file = join(dir, backupName('2026-10-16'));
  const backup = await backupDatabase(createClient({ url: `file:${join(dir, 'live.db')}` }), file);
  expect(backup.rows).toBeGreaterThan(10);
  expect(backup.bytes).toBeGreaterThan(0);

  const target = createClient({ url: `file:${join(dir, 'restored.db')}` });
  // As on Turso: references are enforced.
  await target.execute('PRAGMA foreign_keys = ON');
  const restored = await restoreDatabase(file, target);
  expect(restored).toEqual({ tables: backup.tables, rows: backup.rows });
  const copy = createDb({ url: `file:${join(dir, 'restored.db')}` });
  expect(await contents(copy)).toEqual(await contents(db));
  expect((await portfolioValuation(copy, userId)).totals).toEqual(
    (await portfolioValuation(db, userId)).totals,
  );
  // Indexes came along; nothing is pending for the restored database.
  const indexes = sql`SELECT count(*) AS n FROM sqlite_master WHERE type = 'index'`;
  expect(await copy.all(indexes)).toEqual(await db.all(indexes));

  await expect(
    target.execute(
      "INSERT INTO holdings (id, user_id, product_id, acquired_at, created_at, updated_at) VALUES ('x', 'no', 'no', '', '', '')",
    ),
  ).rejects.toThrow(/FOREIGN KEY/);

  // A database with data is never overwritten.
  await expect(restoreDatabase(file, target)).rejects.toThrow(/not empty/);
}, 20_000); // a full backup and restore; slow when the whole suite runs in parallel

it('leaves out rows whose parent was not copied, so a restore with references on works', async () => {
  await seedCollection(db, userId);
  // As if written mid-copy: a lot whose owner and product are not in the copy, its event, and a
  // picture of a post that is not there either (references off on this connection).
  const live = createClient({ url: `file:${join(dir, 'live.db')}` });
  const at = '2026-10-01T12:00:00.000+09:00';
  await live.execute('PRAGMA foreign_keys = OFF');
  await live.batch(
    [
      `INSERT INTO holdings (id, user_id, product_id, acquired_at, created_at, updated_at)
        VALUES ('orphan', 'gone', 'gone', '${at}', '${at}', '${at}')`,
      `INSERT INTO holding_events (id, holding_id, type, occurred_at, created_at, updated_at)
        VALUES ('orphan-e', 'orphan', 'acquired', '${at}', '${at}', '${at}')`,
      `INSERT INTO store_post_images (id, post_id, position, bytes, content_type, created_at)
        VALUES ('orphan-i', 'gone', 0, x'ff', 'image/jpeg', '${at}')`,
    ],
    'write',
  );
  const file = join(dir, backupName('2026-10-18'));
  // The copy started an hour before those rows were written.
  const backup = await backupDatabase(live, file, new Date('2026-10-01T11:00:00.000+09:00'));
  expect(backup.orphans).toBe(3);

  const target = createClient({ url: `file:${join(dir, 'restored.db')}` });
  await target.execute('PRAGMA foreign_keys = ON');
  const restored = await restoreDatabase(file, target);
  expect(restored.rows).toBe(backup.rows);
  const copy = createDb({ url: `file:${join(dir, 'restored.db')}` });
  const ids = (t: string) => sql.raw(`SELECT id FROM ${t} WHERE id LIKE 'orphan%'`);
  expect(await copy.all(ids('holdings'))).toEqual([]);
  expect(await copy.all(ids('holding_events'))).toEqual([]);
  expect(await copy.all(ids('store_post_images'))).toEqual([]);
  // The rest came along.
  const lots = sql`SELECT count(*) AS n FROM holdings`;
  expect((await copy.all<{ n: number }>(lots))[0]!.n).toBe(
    (await db.all<{ n: number }>(lots))[0]!.n - 1,
  );
});

it('fails instead of dropping a row from before the copy whose parent is missing', async () => {
  await seedCollection(db, userId);
  // As if re-pointed mid-copy: an existing lot merged into a product created after the products
  // table was copied. Dropping it would lose the lot from the backup.
  const live = createClient({ url: `file:${join(dir, 'live.db')}` });
  await live.execute('PRAGMA foreign_keys = OFF');
  const [lot] = (await live.execute('SELECT id, created_at FROM holdings LIMIT 1')).rows;
  await live.execute({
    sql: `UPDATE holdings SET product_id = 'new-product' WHERE id = ?`,
    args: [lot![0]!],
  });
  const file = join(dir, backupName('2026-10-18'));
  const startedAt = new Date(Date.parse(String(lot![1])) + 60_000);
  await expect(backupDatabase(live, file, startedAt)).rejects.toThrow(
    /holdings: a row from before the backup/,
  );
  // No copy is left that looks complete; the next run tries again.
  expect(await listBackups(dir)).toEqual([]);
});

it('copies every kind of value as it is, over more than one page', async () => {
  const live = createClient({ url: `file:${join(dir, 'kinds.db')}`, intMode: 'bigint' });
  await live.execute('CREATE TABLE kinds (id INTEGER PRIMARY KEY, v)');
  await live.batch(
    [
      `INSERT INTO kinds (v) VALUES (NULL), (1), (9007199254740993), (1.0), (1.5), (''), ('日本 "q"'),
        ('12'), (x''), (x'00ff'), (zeroblob(300000))`,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4500)
        INSERT INTO kinds (v) SELECT 'row ' || i FROM n`,
    ],
    'write',
  );
  const all = 'SELECT id, typeof(v) AS t, quote(v) AS q FROM kinds ORDER BY id';
  const file = join(dir, backupName('2026-10-16'));
  expect((await backupDatabase(live, file)).rows).toBe(4511);
  const rows = (await live.execute(all)).rows;
  // A file: past the libsql client, which keeps a statement in memory for every row (D48).
  const target = createClient({ url: `file:${join(dir, 'kinds-restored.db')}`, intMode: 'bigint' });
  target.batch = () => Promise.reject(new Error('a row went through the libsql client'));
  expect((await restoreDatabase(file, target)).rows).toBe(4511);
  expect((await target.execute(all)).rows).toEqual(rows);
  // A hosted database: through the client, in batches.
  const real = createClient({ url: `file:${join(dir, 'kinds-hosted.db')}`, intMode: 'bigint' });
  let batches = 0;
  const hosted = new Proxy(real, {
    get(c, key) {
      if (key === 'protocol') return 'http';
      if (key === 'batch') batches++;
      const value: unknown = Reflect.get(c, key, c);
      return typeof value === 'function' ? value.bind(c) : value;
    },
  });
  expect((await restoreDatabase(file, hosted)).rows).toBe(4511);
  expect(batches).toBe(3);
  expect((await real.execute(all)).rows).toEqual(rows);
});

it('stops a restore whose rows break a reference, when the target enforces them', async () => {
  const live = createClient({ url: `file:${join(dir, 'broken.db')}` });
  await live.execute('PRAGMA foreign_keys = OFF');
  await live.execute('CREATE TABLE a (id INTEGER PRIMARY KEY)');
  await live.execute('CREATE TABLE b (id INTEGER PRIMARY KEY, a INTEGER REFERENCES a(id))');
  await live.execute('INSERT INTO b VALUES (1, 99)');
  const target = createClient({ url: `file:${join(dir, 'broken-restored.db')}` });
  await target.execute('PRAGMA foreign_keys = ON');
  await expect(restoreDatabase(join(dir, 'broken.db'), target)).rejects.toThrow(/FOREIGN KEY/);
  expect((await target.execute('SELECT count(*) FROM b')).rows[0]![0]).toBe(0);
});

it('removes the folders killed backups left, and nothing else', async () => {
  const made = async (name: string, hours: number) => {
    const at = join(tmpdir(), name);
    await mkdir(at, { recursive: true });
    await writeFile(join(at, 'tora.db'), 'x');
    const when = new Date(Date.now() - hours * 3_600_000);
    await utimes(at, when, when);
    return at;
  };
  const old = await made('tora-backup-zZold1', 7);
  const others = [
    await made('tora-backup-zZnew1', 5),
    await made('tora-restore-zZold1', 7),
    await made('tora-backup-kept-zZold1', 7),
  ];
  try {
    await backupDatabase(
      createClient({ url: `file:${join(dir, 'live.db')}` }),
      join(dir, backupName('2026-10-16')),
    );
    expect(existsSync(old)).toBe(false);
    for (const o of others) expect(existsSync(join(o, 'tora.db')), o).toBe(true);
  } finally {
    for (const o of [old, ...others]) await rm(o, { recursive: true, force: true });
  }
});

it('unpacks the latest backup as the analysis copy, only when newer', async () => {
  const backups = join(dir, 'backups');
  const target = join(dir, 'analysis', 'tora.db');
  expect(await refreshAnalysisCopy(backups, target)).toBeNull();
  await mkdir(backups);
  const live = createClient({ url: `file:${join(dir, 'live.db')}` });
  await backupDatabase(live, join(backups, backupName('2026-10-17')));
  expect(await refreshAnalysisCopy(backups, target)).toBe('2026-10-17');
  const copy = createDb({ url: `file:${target}` });
  // The same data, without what signs a person in (ops/scrub-analysis.sql).
  const source = await contents(db);
  expect(await contents(copy)).toEqual({
    ...source,
    users: source.users!.map((u) => ({
      ...(u as object),
      password_hash: null,
      totp_secret_enc: null,
    })),
  });
  copy.$client.close();
  // Up to date: left alone.
  const before = (await stat(target)).mtimeMs;
  expect(await refreshAnalysisCopy(backups, target)).toBe('2026-10-17');
  expect((await stat(target)).mtimeMs).toBe(before);
});

it('takes the sources kept from AI out of the analysis copy, or leaves the old copy', async () => {
  const backups = join(dir, 'backups');
  const target = join(dir, 'analysis', 'tora.db');
  await mkdir(backups);
  const live = createClient({ url: `file:${join(dir, 'live.db')}` });
  const run = (source: string) =>
    live.execute({
      sql: `insert into collector_runs (id, source, status, started_at, created_at, updated_at)
            values (?, ?, 'ok', 'x', 'x', 'x')`,
      args: [source, source],
    });
  await live.execute(`insert into sources (key, info, created_at, updated_at) values
    ('ebay', '{"noAi":true}', 'x', 'x'), ('mercari', '{}', 'x', 'x')`);
  await run('ebay');
  await run('mercari');
  await backupDatabase(live, join(backups, backupName('2026-10-17')));
  await refreshAnalysisCopy(backups, target);
  const read = async () => {
    const copy = createClient({ url: `file:${target}` });
    const { rows } = await copy.execute('select source from collector_runs');
    copy.close();
    return rows.map((r) => r.source);
  };
  expect(await read()).toEqual(['mercari']);

  // A later backup it cannot be taken out of: the old copy stays, with nothing left beside it.
  await live.execute('drop table supply');
  await backupDatabase(live, join(backups, backupName('2026-10-18')));
  // An interrupted run's full file: gone once it is old, and another run's is left alone.
  const old = new Date(Date.now() - 2 * 3_600_000);
  await writeFile(`${target}.part.1`, 'full');
  await utimes(`${target}.part.1`, old, old);
  await writeFile(`${target}.part.2`, 'another run');
  await expect(refreshAnalysisCopy(backups, target)).rejects.toThrow();
  expect(await read()).toEqual(['mercari']);
  expect((await readdir(join(dir, 'analysis'))).sort()).toEqual(['tora.db', 'tora.db.part.2']);
  // Also when no refresh is due: drop the failing backup, so the copy is current.
  await rm(join(backups, backupName('2026-10-18')));
  await writeFile(`${target}.part.3`, 'full');
  await utimes(`${target}.part.3`, old, old);
  await refreshAnalysisCopy(backups, target);
  expect(existsSync(`${target}.part.3`)).toBe(false);
});

it('keeps the last 30 days and the first backup of each month for a year', async () => {
  const days: string[] = [];
  for (let t = Date.parse('2025-06-01'); t <= Date.parse('2026-10-16'); t += 86_400_000) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  const keep = backupsToKeep(days, '2026-10-16');
  const monthly = [...keep].filter((d) => d < '2026-09-17');
  expect(monthly).toEqual([
    '2025-11-01',
    '2025-12-01',
    '2026-01-01',
    '2026-02-01',
    '2026-03-01',
    '2026-04-01',
    '2026-05-01',
    '2026-06-01',
    '2026-07-01',
    '2026-08-01',
    '2026-09-01',
  ]);
  expect([...keep].filter((d) => d >= '2026-09-17')).toHaveLength(30);

  // Gaps (the PC was off): the month's first copy is whichever came first.
  await writeFile(join(dir, backupName('2026-03-05')), '');
  await writeFile(join(dir, backupName('2026-03-20')), '');
  await writeFile(join(dir, backupName('2024-01-01')), '');
  await writeFile(join(dir, 'notes.txt'), '');
  expect(await pruneBackups(dir, '2026-10-16')).toBe(2);
  expect(await listBackups(dir)).toEqual(['2026-03-05']);
});

it(
  '--keep writes a copy no second call replaces, and pruning and the analysis copy never read',
  { timeout: 60_000 },
  async () => {
    const backups = join(dir, 'kept');
    const analysis = join(dir, 'analysis.db');
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          new URL('../../../node_modules/tsx/dist/esm/index.mjs', import.meta.url).href,
          new URL('./scripts/backup.ts', import.meta.url).pathname,
          ...args,
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            DATABASE_URL: `file:${join(dir, 'live.db')}`,
            BACKUP_DIR: backups,
            TORA_ANALYSIS_DB: analysis,
          },
        },
      );
    const file = join(backups, 'pre-recheck.db.gz');
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');

    const first = run('--keep', 'pre-recheck');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('pre-recheck.db.gz');
    const once = hash();

    const second = run('--keep', 'pre-recheck');
    expect(second.status).toBe(1);
    // Its date and size: the owner reads from them whether it is the copy they meant to keep.
    expect(second.stderr).toMatch(
      /already there \(made \d{4}-\d{2}-\d{2} \d{2}:\d{2}, \d+\.\d MB\)/,
    );
    expect(hash()).toBe(once);

    // Not a dated copy: pruning and the analysis copy do not see it.
    expect(await listBackups(backups)).toEqual([]);
    expect(await pruneBackups(backups, '2030-01-01')).toBe(0);
    expect(hash()).toBe(once);
    expect(await refreshAnalysisCopy(backups, analysis)).toBeNull();
    expect(existsSync(analysis)).toBe(false);

    for (const bad of [['--keep'], ['--keep', 'tora-2026-01-01'], ['--keep', '../out']]) {
      expect(run(...bad).status, bad.join(' ')).toBe(1);
    }
    expect(existsSync(join(backups, 'tora-2026-01-01.db.gz'))).toBe(false);
  },
);
