// What a collect leaves out before it starts, and what it records of a refusal (the parts of
// `pnpm collect` that can be tested).
import {
  type ProductClass,
  type SourceRegistry,
  identitySources,
  roleOf,
  sourceInfo,
  localDate,
  typesOf,
} from '@tora/core';
import { type Db, blockedOn, finishRun, markRunRefused, startRun } from '@tora/db';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '../http';
import { stateDir } from '../lock';
import { replayMarketStamps } from '../market-jobs';

/**
 * Whether a source's data is used nowhere: its role is `off` for every item type (Settings >
 * Admin > Sources) and it is no type's identity source in its market. Its collector, rankings and
 * set cards are then not collected (requirements S8: roles say what a source is used for). A
 * source the registry does not describe is kept: unknown is not off.
 */
export function offEverywhere(registry: SourceRegistry, key: string): boolean {
  const info = sourceInfo(registry, key);
  if (!info) return false;
  // Every type of the admin's categories, and any other type the source has a role for.
  const classes = new Set<ProductClass>([
    ...typesOf(registry),
    ...Object.keys(registry.roles[key] ?? {}),
  ]);
  for (const cls of classes) {
    if (roleOf(registry, key, cls) !== 'off') return false;
    // null, not undefined: the source's own market (undefined would mean the primary one).
    if (identitySources(registry, cls, info.market ?? null).includes(key)) return false;
  }
  return true;
}

/** What a collect did with one source, for the activity log and the alert after the run. */
export interface SourceResult {
  source: string;
  status: string;
  requests: number;
  observations: number;
}

/**
 * A site refusing Tora outside a collector's run (the owner, 2026-11-07: alerts like a refused
 * collector). In the run's results, so it goes the way a refused collector does: a failed entry in
 * the activity log, sent to admins after the run. Its status has its own text (`status_blocked_*`
 * in the alert texts). The site is left alone for the rest of the day (`blockedOn`), so it comes
 * once a day per site. Requests are not counted: the step's client is shared by its sites.
 */
export type RefusedStep = 'rankings' | 'opening' | 'links' | 'pictures' | 'rates';

export const refusedResult = (source: string, step: RefusedStep): SourceResult => ({
  source,
  status: `blocked_${step}`,
  requests: 0,
  observations: 0,
});

/** Whether a collect's activity entry is a failure, which admins are sent. */
export const runFailed = (results: SourceResult[]) =>
  results.some((r) => r.status === 'failed' || r.status.startsWith('blocked'));

/** The steps of a collect that read a site outside a collector's run, in the log's words. */
export const READING: Record<RefusedStep, string> = {
  links: 'purchase links',
  rankings: 'rankings',
  opening: 'box opening cards',
  pictures: 'pictures',
  rates: 'exchange rates',
};

/**
 * The sites refused today, before a collect reads any site ("Refusals", "The rest of the day"):
 * the daytime runner's stamps are replayed first (a refusal the database lost in a restore counts
 * again), then the day's blocked runs and marketplace refusals are read (`blockedOn`), for the
 * app's day of `now`. `--refresh` tries every site again, so nothing is read. An unreadable stamp
 * is logged and the other stamps are still replayed; its site (from the file name) counts as
 * refused while the file is younger than the wait (its time stands for the refusal's).
 */
export async function refusedSites(
  db: Db,
  run: { refresh?: boolean; timeZone: string; now?: Date; stateDir?: string },
  log: (line: string) => void = () => {},
): Promise<Set<string>> {
  if (run.refresh) return new Set();
  const unreadable = new Set<string>();
  try {
    await replayMarketStamps(db, {
      stateDir: run.stateDir,
      log: (m) => log(`[daytime refusals] ${m}`),
      unreadable: (file, source) => {
        unreadable.add(source);
        log(`daytime refusals: ${file} not readable, ${source} counted as refused today`);
      },
    });
  } catch (error) {
    log(`daytime refusals: not replayed (${errorText(error)})`);
  }
  const refused = await blockedOn(db, localDate(run.now ?? new Date(), run.timeZone));
  for (const source of unreadable) refused.add(source);
  return refused;
}

/**
 * What a collect leaves alone, from the sites refused today: `blocked` for the collectors,
 * rankings and box opening cards (a run naming a source or an item tries them again), `leave`
 * for the reads of every site (exchange rates, purchase links, pictures: only the source named
 * tries again). A refusal in the run adds its site to both (`addRefused`).
 */
export function leftAlone(
  refusedToday: ReadonlySet<string>,
  run: { source?: string; product?: string },
): { blocked: Set<string>; leave: Set<string> } {
  return {
    blocked: run.source || run.product ? new Set() : new Set(refusedToday),
    leave: new Set([...refusedToday].filter((s) => s !== run.source)),
  };
}

export function addRefused(sets: { blocked: Set<string>; leave: Set<string> }, source: string) {
  sets.blocked.add(source);
  sets.leave.add(source);
}

/**
 * A refusal outside a collector's run (exchange rates, purchase links, rankings, box opening
 * cards, pictures): a blocked run of the site is recorded with the refusal's time, so the day's
 * later collects leave it alone (`blockedOn`), and its result tells admins after the run
 * (`refusedResult`). `at` unknown (the step's client has none): now.
 */
export async function recordRefusedRead(
  db: Db,
  source: string,
  step: RefusedStep,
  at: Date | null = null,
): Promise<SourceResult> {
  const reading = READING[step];
  const run = await startRun(db, source);
  await markRunRefused(db, run, at ?? new Date());
  await finishRun(db, run, {
    status: 'blocked',
    requests: 0,
    observationsAdded: 0,
    error: `${reading}: the site refused (see the collect log)`,
  });
  return refusedResult(source, step);
}

/**
 * How long a refused picture host is left alone ("Refusals", "Pictures"): the rest of the app's
 * day the refusal came, as a refused site. The one place this length is kept.
 */
export const pictureHostWaits = (at: Date, now: Date, timeZone: string) =>
  localDate(at, timeZone) === localDate(now, timeZone);

/**
 * Refused picture hosts, kept in the state folder as `<refusal time, ISO 8601 UTC> <host>` lines:
 * every picture refusal keeps its host, also when it names a site. No database row: a host is no
 * site, and no site's blocked run can stand for a refusal that names none.
 */
export const PICTURE_STAMP = 'pictures-refused';

function readPictureStamp(dir: string) {
  let text: string;
  try {
    text = readFileSync(join(dir, PICTURE_STAMP), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], broken: 0 };
    throw error;
  }
  const lines: { at: Date; host: string }[] = [];
  let broken = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const [when = '', host = '', extra] = line.trim().split(/\s+/);
    const at = new Date(when);
    if (!host || extra !== undefined || Number.isNaN(at.getTime())) broken++;
    else lines.push({ at, host: host.toLowerCase() });
  }
  return { lines, broken };
}

/**
 * The picture hosts refused today (`pictureHostWaits`), whose pictures wait. `--refresh` tries
 * them again (nothing is read); naming a source does not, since a shared host's refusal is no one
 * site's. A stamp that cannot be read (a line, or the file) is logged and leaves every picture
 * waiting while the file was written today (its own time stands for the refusal's): `all`.
 */
export function refusedPictureHosts(
  run: { refresh?: boolean; timeZone: string; now?: Date; stateDir?: string },
  log: (line: string) => void = () => {},
): { hosts: Set<string>; all: boolean } {
  if (run.refresh) return { hosts: new Set(), all: false };
  const dir = run.stateDir ?? stateDir();
  const now = run.now ?? new Date();
  const unreadable = () => {
    let written: Date | null = null;
    try {
      written = statSync(join(dir, PICTURE_STAMP)).mtime;
    } catch {
      // Gone since: nothing to count.
    }
    if (written && pictureHostWaits(written, now, run.timeZone)) {
      log(`pictures: ${PICTURE_STAMP} not readable, every picture waits today`);
      return true;
    }
    log(`pictures: ${PICTURE_STAMP} not readable and not from today, not counted`);
    return false;
  };
  let read: ReturnType<typeof readPictureStamp>;
  try {
    read = readPictureStamp(dir);
  } catch (error) {
    log(`pictures: ${PICTURE_STAMP} not read (${errorText(error)})`);
    return { hosts: new Set(), all: unreadable() };
  }
  const hosts = new Set(
    read.lines.filter((l) => pictureHostWaits(l.at, now, run.timeZone)).map((l) => l.host),
  );
  return { hosts, all: read.broken > 0 && unreadable() };
}

/**
 * Whether a picture host waits, the file read again at each call (`refusedPictureHosts`), so a
 * host another collect refused since this one started waits too. A line logged once per run.
 */
export function pictureHostCheck(
  run: { refresh?: boolean; timeZone: string; stateDir?: string },
  log: (line: string) => void = () => {},
): (host: string) => boolean {
  const logged = new Set<string>();
  const once = (line: string) => {
    if (!logged.has(line)) log(line);
    logged.add(line);
  };
  return (host) => {
    const read = refusedPictureHosts({ ...run, now: new Date() }, once);
    return read.all || read.hosts.has(host.toLowerCase());
  };
}

/**
 * Keeps a picture host's refusal (`at`: the refusal's time) for the rest of that day. Lines of
 * days before the one it is written (`now`), and unreadable ones (counted until now, by the
 * file's time), are dropped; written whole or not at all (a temporary file renamed).
 */
export function stampPictureHost(
  host: string,
  at: Date,
  run: { timeZone: string; stateDir?: string; now?: Date },
): void {
  const dir = run.stateDir ?? stateDir();
  let kept: { at: Date; host: string }[] = [];
  // Lines of days before today (the day it is written, app time) go; today's and later ones stay,
  // so a refusal from 23:59:59 written at 00:00:02 keeps a line the new day wrote at 00:00:01.
  const today = localDate(run.now ?? new Date(), run.timeZone);
  try {
    kept = readPictureStamp(dir).lines.filter((l) => localDate(l.at, run.timeZone) >= today);
  } catch {
    // Not readable: replaced by this refusal.
  }
  kept.push({ at, host: host.toLowerCase() });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, PICTURE_STAMP);
  // Its own temporary file per process: two collects writing at once never share one. The later
  // rename still wins, so a host the other one stamped in between can be lost (asked again).
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, kept.map((l) => `${l.at.toISOString()} ${l.host}\n`).join(''));
  renameSync(tmp, file);
}

/**
 * What the collect does with a refused picture (`downloadProductImages`' result): the host is
 * kept first (`stamp`, a file: it holds even when the database write after it fails, as a
 * daytime job's stamp does), then the site named is recorded as refused (`refused`). A refusal
 * naming no site tells admins with the host in place of the site (`push`), and, when the host
 * could not be kept, that it may be asked again today. `at` unknown: now.
 */
export async function afterPictureRefusal(
  images: { blocked: string | null; blockedHost: string | null },
  at: Date | null,
  run: {
    stamp: (host: string, at: Date) => void;
    refused: (source: string, at: Date) => Promise<void>;
    push: (result: SourceResult) => void;
    log: (line: string) => void;
  },
): Promise<void> {
  const when = at ?? new Date();
  let kept = true;
  if (images.blockedHost) {
    const host = images.blockedHost;
    try {
      run.stamp(host, when);
      run.log(`images: ${host} refused, its pictures left alone until tomorrow`);
    } catch (error) {
      kept = false;
      // A site named keeps every picture on the host waiting through its blocked run.
      run.log(
        images.blocked
          ? `pictures: ${host} refused but not kept (${errorText(error)})`
          : `pictures: ${host} refused but not kept (${errorText(error)}), it may be asked again today`,
      );
    }
  }
  if (images.blocked) await run.refused(images.blocked, when);
  else if (images.blockedHost) {
    const result = refusedResult(images.blockedHost, 'pictures');
    run.push(kept ? result : { ...result, status: 'blocked_pictures_unkept' });
  }
}
