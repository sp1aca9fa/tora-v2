import { type SourceRegistry, localDate } from '@tora/core';
import { type Db, blockedOn, createDb, schema } from '@tora/db';
import { migrateDb } from '@tora/db/migrate';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addRefused,
  leftAlone,
  PICTURE_STAMP,
  afterPictureRefusal,
  offEverywhere,
  pictureHostWaits,
  recordRefusedRead,
  refusedPictureHosts,
  refusedResult,
  refusedSites,
  runFailed,
  stampPictureHost,
} from './collect-plan';

const registry = (r: Partial<SourceRegistry>): SourceRegistry => ({
  sources: [
    { key: 'megastore', label: 'Megastore', market: 'jp' },
    {
      key: 'arcade',
      label: 'Arcade',
      market: 'jp',
      identity: ['game'],
      links: [{ pattern: 'x', url: 'y' }],
    },
  ],
  roles: {},
  markets: { primary: 'jp', secondary: null },
  ...r,
});

describe('sources left out of the collect', () => {
  it('leaves out a source off for every item type', () => {
    expect(
      offEverywhere(registry({ roles: { megastore: { card: 'off', game: 'off' } } }), 'megastore'),
    ).toBe(true);
    // No role at all is off too.
    expect(offEverywhere(registry({}), 'megastore')).toBe(true);
  });

  it('keeps a source used for any type, even only for comparison', () => {
    expect(
      offEverywhere(
        registry({ roles: { megastore: { card: 'off', game: 'comparison' } } }),
        'megastore',
      ),
    ).toBe(false);
    expect(
      offEverywhere(registry({ roles: { megastore: { sealed: 'supporting' } } }), 'megastore'),
    ).toBe(false);
  });

  it('keeps an identity source whose roles are all off', () => {
    expect(offEverywhere(registry({ roles: { arcade: { game: 'off' } } }), 'arcade')).toBe(false);
    // The admin chose no identity source for games in its market: then it is off.
    const none = registry({
      roles: { arcade: { game: 'off' } },
      markets: { primary: 'jp', secondary: null, identity: { jp: { game: null } } },
    });
    expect(offEverywhere(none, 'arcade')).toBe(true);
  });

  it('keeps a source the registry does not describe (unknown is not off)', () => {
    expect(offEverywhere(registry({}), 'myboard')).toBe(false);
  });
});

describe('a site refusing outside a collector', () => {
  const fine = { source: 'arcade', status: 'ok', requests: 3, observations: 1 };

  it('makes the run a failure, as a refused collector does', () => {
    expect(runFailed([fine])).toBe(false);
    expect(runFailed([])).toBe(false);
    expect(runFailed([{ ...fine, status: 'partial' }])).toBe(false);
    expect(runFailed([{ ...fine, status: 'blocked' }])).toBe(true);
    expect(runFailed([fine, refusedResult('megastore', 'rankings')])).toBe(true);
    expect(runFailed([fine, refusedResult('megastore', 'opening')])).toBe(true);
  });

  it('counts no requests and has a status with its own text', () => {
    expect(refusedResult('megastore', 'opening')).toEqual({
      source: 'megastore',
      status: 'blocked_opening',
      requests: 0,
      observations: 0,
    });
  });
});

describe('sites left alone after a refusal today (Refusals)', () => {
  const today = new Set(['shopa', 'shopb']);

  it('leaves every site refused today out of a full run', () => {
    const sets = leftAlone(today, {});
    expect([...sets.blocked].sort()).toEqual(['shopa', 'shopb']);
    expect([...sets.leave].sort()).toEqual(['shopa', 'shopb']);
  });

  it('tries a named source again, in its run and in the reads of every site', () => {
    const sets = leftAlone(today, { source: 'shopa' });
    expect(sets.blocked.size).toBe(0);
    // Exchange rates, purchase links and pictures leave the other refused site alone.
    expect([...sets.leave]).toEqual(['shopb']);
  });

  it('tries the collectors again for a named item, never the reads of every site', () => {
    const sets = leftAlone(today, { product: 'p1' });
    expect(sets.blocked.size).toBe(0);
    expect([...sets.leave].sort()).toEqual(['shopa', 'shopb']);
  });

  it('adds a refusal in the run to both', () => {
    const sets = leftAlone(new Set(), { source: 'shopc' });
    addRefused(sets, 'shopc');
    expect([...sets.blocked]).toEqual(['shopc']);
    expect([...sets.leave]).toEqual(['shopc']);
  });
});

describe('refusals read and recorded by the collect', () => {
  const setup = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tora-plan-'));
    const db: Db = createDb({ url: `file:${join(dir, 'test.db')}` });
    await migrateDb(db);
    const state = join(dir, 'state');
    mkdirSync(state);
    return { db, state, done: () => rm(dir, { recursive: true, force: true }) };
  };

  it('replays a daytime stamp the database lost before reading the day (restore)', async () => {
    const { db, state, done } = await setup();
    try {
      const now = new Date();
      // A daytime refusal kept in its stamp; the database (restored) does not have it.
      writeFileSync(join(state, 'market-refused-marketa'), `${now.toISOString()} marketa\n`);
      const log: string[] = [];
      const run = { timeZone: 'Asia/Tokyo', now, stateDir: state };
      expect([...(await refusedSites(db, run, (m) => log.push(m)))]).toEqual(['marketa']);
      expect(log.join('\n')).toContain('recorded now');
      // --refresh tries every site again.
      expect((await refusedSites(db, { ...run, refresh: true })).size).toBe(0);
      // An unreadable stamp is logged; its site counts as refused, the database's refusals too.
      writeFileSync(join(state, 'market-refused-broken'), 'not a stamp\n');
      const later: string[] = [];
      expect([...(await refusedSites(db, run, (m) => later.push(m)))].sort()).toEqual([
        'broken',
        'marketa',
      ]);
      expect(later.join('\n')).toContain('market-refused-broken not readable');
    } finally {
      await done();
    }
  });

  it('replays the stamps after an unreadable one (restore)', async () => {
    const { db, state, done } = await setup();
    try {
      const now = new Date();
      // Read in name order: the broken stamp comes before marketa's; the database has neither.
      writeFileSync(join(state, 'market-refused-broken'), 'not a stamp\n');
      writeFileSync(join(state, 'market-refused-marketa'), `${now.toISOString()} marketa\n`);
      const log: string[] = [];
      const run = { timeZone: 'Asia/Tokyo', now, stateDir: state };
      expect([...(await refusedSites(db, run, (m) => log.push(m)))].sort()).toEqual([
        'broken',
        'marketa',
      ]);
      expect(log.join('\n')).toContain('marketa: its refusal at');
      // marketa's refusal is in the database now; the broken stamp is kept, still counted.
      expect([...(await blockedOn(db, localDate(now, 'Asia/Tokyo')))]).toEqual(['marketa']);
      // Once the file is older than the wait, it no longer counts (logged so it can be removed).
      const old = new Date(now.getTime() - 73 * 3_600_000);
      utimesSync(join(state, 'market-refused-broken'), old, old);
      const later: string[] = [];
      expect([...(await refusedSites(db, run, (m) => later.push(m)))]).toEqual(['marketa']);
      expect(later.join('\n')).toContain('older than its wait, not counted');
    } finally {
      await done();
    }
  });

  it("records a read's refusal as a blocked run on the day it came", async () => {
    const { db, done } = await setup();
    try {
      // Refused at 23:58 (app time) while reading pictures; recorded after midnight.
      const at = new Date('2026-11-01T23:58:00+09:00');
      expect(await recordRefusedRead(db, 'shopa', 'pictures', at)).toEqual(
        refusedResult('shopa', 'pictures'),
      );
      const [row] = await db.select().from(schema.collectorRuns);
      expect(row).toMatchObject({ source: 'shopa', status: 'blocked', requests: 0 });
      expect(row?.error).toContain('pictures');
      expect(Date.parse(row!.refusedAt!)).toBe(at.getTime());
      expect([...(await blockedOn(db, '2026-11-01'))]).toEqual(['shopa']);
      // A read with no refusal time: now.
      await recordRefusedRead(db, 'shopb', 'rates');
      const runs = await db.select().from(schema.collectorRuns);
      expect(runs.find((r) => r.source === 'shopb')?.refusedAt).toBeTruthy();
    } finally {
      await done();
    }
  });
});

describe('picture hosts refused with no site named (Refusals, Pictures)', () => {
  const tz = 'Asia/Tokyo';
  const setup = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tora-pics-'));
    return { state: join(dir, 'state'), done: () => rm(dir, { recursive: true, force: true }) };
  };

  it('leaves a host alone for the rest of the day the refusal came, app time', () => {
    const at = new Date('2026-11-01T23:58:00+09:00');
    expect(pictureHostWaits(at, new Date('2026-11-01T23:59:00+09:00'), tz)).toBe(true);
    expect(pictureHostWaits(at, new Date('2026-11-02T00:05:00+09:00'), tz)).toBe(false);
  });

  it('keeps a refused host for its day, and --refresh tries it again', async () => {
    const { state, done } = await setup();
    try {
      // No stamp yet (no state folder): nothing is left alone.
      const now = new Date('2026-11-01T12:00:00+09:00');
      const run = { timeZone: tz, now, stateDir: state };
      expect(refusedPictureHosts(run)).toEqual({ hosts: new Set(), all: false });
      stampPictureHost('IMG.Platform.example:8443', new Date('2026-11-01T01:30:00+09:00'), run);
      stampPictureHost('unknown.example', new Date('2026-11-01T11:00:00+09:00'), run);
      expect(refusedPictureHosts(run)).toEqual({
        hosts: new Set(['img.platform.example:8443', 'unknown.example']),
        all: false,
      });
      expect(refusedPictureHosts({ ...run, refresh: true }).hosts.size).toBe(0);
      // The next day: neither counts; a refusal that day drops the old lines.
      const next = { ...run, now: new Date('2026-11-02T00:10:00+09:00') };
      expect(refusedPictureHosts(next).hosts.size).toBe(0);
      stampPictureHost('unknown.example', new Date('2026-11-02T00:05:00+09:00'), next);
      expect(readFileSync(join(state, PICTURE_STAMP), 'utf8')).toBe(
        '2026-11-01T15:05:00.000Z unknown.example\n',
      );
      expect(refusedPictureHosts(next).hosts).toEqual(new Set(['unknown.example']));
    } finally {
      await done();
    }
  });

  it("keeps a new day's line when a refusal of the day before is written after midnight", async () => {
    const { state, done } = await setup();
    try {
      const now = new Date('2026-11-02T00:00:02+09:00');
      // Written at 00:00:01 by one collect: a refusal of the new day.
      stampPictureHost('new.example', new Date('2026-11-02T00:00:01+09:00'), {
        timeZone: tz,
        stateDir: state,
        now: new Date('2026-11-02T00:00:01+09:00'),
      });
      // Then another writes its refusal from 23:59:59 the day before: the new day's line stays.
      stampPictureHost('old.example', new Date('2026-11-01T23:59:59+09:00'), {
        timeZone: tz,
        stateDir: state,
        now,
      });
      expect(refusedPictureHosts({ timeZone: tz, now, stateDir: state }).hosts).toEqual(
        new Set(['new.example']),
      );
      expect(readFileSync(join(state, PICTURE_STAMP), 'utf8').split('\n')).toHaveLength(3);
      // The next write after that day drops both.
      stampPictureHost('x.example', new Date('2026-11-03T08:00:00+09:00'), {
        timeZone: tz,
        stateDir: state,
        now: new Date('2026-11-03T08:00:00+09:00'),
      });
      expect(readFileSync(join(state, PICTURE_STAMP), 'utf8')).toBe(
        '2026-11-02T23:00:00.000Z x.example\n',
      );
    } finally {
      await done();
    }
  });

  it('keeps the host before recording the site, and tells admins only of a refusal naming none', async () => {
    const calls: string[] = [];
    const pushed: { source: string; status: string }[] = [];
    const log: string[] = [];
    const at = new Date('2026-11-01T10:00:00+09:00');
    const run = {
      stamp: (host: string) => void calls.push(`stamp ${host}`),
      refused: async (source: string) => {
        calls.push(`refused ${source}`);
        throw new Error('database down');
      },
      push: (r: { source: string; status: string }) => void pushed.push(r),
      log: (m: string) => void log.push(m),
    };
    // The database write fails: the host was kept before it.
    await expect(
      afterPictureRefusal({ blocked: 'shopb', blockedHost: 'img.platform.example' }, at, run),
    ).rejects.toThrow('database down');
    expect(calls).toEqual(['stamp img.platform.example', 'refused shopb']);
    expect(pushed).toEqual([]);
    // No site named, the host not kept: admins are told it may be asked again today.
    calls.length = 0;
    await afterPictureRefusal({ blocked: null, blockedHost: 'unknown.example' }, at, {
      ...run,
      stamp: () => {
        throw new Error('read-only');
      },
    });
    expect(calls).toEqual([]);
    expect(pushed).toEqual([
      { ...refusedResult('unknown.example', 'pictures'), status: 'blocked_pictures_unkept' },
    ]);
    expect(log.at(-1)).toContain('may be asked again today');
    // A site named, the host not kept: no "asked again" (its blocked run keeps the host waiting).
    await afterPictureRefusal({ blocked: 'shopa', blockedHost: 'img.shopa.example' }, at, {
      ...run,
      refused: async () => {},
      stamp: () => {
        throw new Error('read-only');
      },
    });
    expect(log.at(-1)).not.toContain('asked again');
    expect(pushed).toHaveLength(1);
  });

  it('leaves every picture waiting while an unreadable stamp is from today', async () => {
    const { state, done } = await setup();
    try {
      mkdirSync(state);
      const file = join(state, PICTURE_STAMP);
      writeFileSync(file, '2026-11-01T01:00:00.000Z a.example\nnot a stamp\n');
      const now = new Date();
      const log: string[] = [];
      expect(
        refusedPictureHosts({ timeZone: tz, now, stateDir: state }, (m) => log.push(m)),
      ).toEqual({ hosts: new Set(), all: true });
      expect(log.join('\n')).toContain('every picture waits today');
      // Written on an earlier day: not counted, logged.
      const old = new Date(now.getTime() - 48 * 3_600_000);
      utimesSync(file, old, old);
      const later: string[] = [];
      expect(
        refusedPictureHosts({ timeZone: tz, now, stateDir: state }, (m) => later.push(m)).all,
      ).toBe(false);
      expect(later.join('\n')).toContain('not from today, not counted');
      // A refusal replaces the unreadable lines.
      stampPictureHost('b.example', now, { timeZone: tz, stateDir: state });
      expect(refusedPictureHosts({ timeZone: tz, now, stateDir: state })).toEqual({
        hosts: new Set(['b.example']),
        all: false,
      });
    } finally {
      await done();
    }
  });
});
