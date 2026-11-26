// `pnpm collect [--market us] [--source x] [--product id] [--match-only] [--collect-only] [--refresh] [--review]`
// --market / --source: one market's or one source's collectors (S16: spread across the night).
// Listings already collected today are left out (a retry does only what is left) unless --refresh
// or --product; a site another collect is running is skipped (never two runs for one site), and
// one that blocked a run today is left until tomorrow. Exit codes: 0 done, 1 a failure (or a
// site locked by another run), 2 a collector stopped at its request cap with listings left; the
// schedule tries again after any of them (scripts/collect-cron.sh).
// Runs collectors from the home PC (never on Vercel/CI). Jitter for cron lives in
// scripts/collect-cron.sh.
import {
  checkSourceQuality,
  pruneSourceDetails,
  clearAllBucketValues,
  createDb,
  inferLotSizes,
  linkSets,
  listUsers,
  recordActivity,
  refreshBucketValues,
  checkItemSales,
  getProduct,
  refreshItemSales,
  refreshOpportunities,
  refreshPopularity,
  refreshRuleTests,
  refreshSignals,
  refreshTradeCounts,
  runSnapshots,
  rankingsSavedOn,
  readSetting,
  saveSetting,
  saveUsage,
  loadTimeZone,
  loadSourceRegistry,
  queueTrackedReads,
  queueWeeklyReads,
  saveJobKinds,
} from '@tora/db';
import { INSIGHT_PERIODS, localDate, marketsInUse } from '@tora/core';
import { dbConfigFromEnv, isRemoteUrl, loadRootEnv } from '@tora/db/env';
import { exitIfUnmigrated } from '@tora/db/migrate';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { PoliteHttp, errorText } from '../http';
import { downloadProductImages } from '../images';
import { importPurchaseLinks } from '../links';
import { staleRates, updateRates } from '../rates';
import { syncCatalogs } from '../catalog';
import { loadAndRegister } from '../registry';
import { defaultLockDir, lockSourceWaiting } from '../lock';
import { readOpeningCards } from '../opening';
import { readRankings } from '../rankings';
import { runCollector } from '../runner';
import { applyItemRules } from '../game-rules';
import { dropUncoveredSpans } from '../job-search';
import { refreshWishLevels } from '../wish-levels';
import { readWaitingUploads } from '../ai-import-run';
import { askClaude, claudeJudge } from '../claude';
import {
  READING,
  type RefusedStep,
  type SourceResult,
  addRefused,
  leftAlone,
  offEverywhere,
  recordRefusedRead,
  refusedPictureHosts,
  refusedResult,
  refusedSites,
  runFailed,
  stampPictureHost,
} from './collect-plan';
import { Progress } from './progress';
import { reviewUsers } from './review-run';

/** The day the closing steps last finished (app setting). */
const CLOSED_KEY = 'closingStepsDay';

const { values } = parseArgs({
  options: {
    market: { type: 'string' },
    source: { type: 'string' },
    product: { type: 'string' },
    'match-only': { type: 'boolean', default: false },
    'collect-only': { type: 'boolean', default: false },
    /** Collect listings again even if already collected today. */
    refresh: { type: 'boolean', default: false },
    /** Then the automated data review (S4d), also when TORA_REVIEW=1. */
    review: { type: 'boolean', default: false },
  },
});

if (process.env.VERCEL || process.env.CI) {
  console.error('Collectors run only from the home PC (residential IP), not on Vercel/CI.');
  process.exit(1);
}

loadRootEnv();
const config = dbConfigFromEnv();
console.log(`Database: ${isRemoteUrl(config.url) ? config.url : 'local file'}`);
const db = createDb(config);
await exitIfUnmigrated(db);
// Times written follow the admin's time zone (S16 part 5).
const timeZone = await loadTimeZone(db);
// The schedule's daily stamp counts days in the app's zone too (scripts/collect-cron.sh).
try {
  const state = dirname(defaultLockDir());
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'time-zone'), `${timeZone}\n`);
} catch {
  // Without it the schedule counts days on the PC's clock.
}
// The plug-ins' source descriptions are saved first: the app reads them.
const {
  collectors,
  importers,
  rates,
  sources,
  setCards,
  rankings,
  catalogs,
  signals,
  reprintHints,
  missing,
} = await loadAndRegister(db);
// The plug-ins' set lists, when they or the admin's categories changed (S10).
try {
  const synced = await syncCatalogs(db, catalogs);
  if (synced)
    console.log(
      `set catalog: ${synced.sets} sets in use loaded, ${synced.removed} no longer listed removed`,
    );
} catch (e) {
  console.log(`set catalog: not loaded (${errorText(e)})`);
}
for (const dir of missing) console.log(`Collector package not present: ${dir}/ (skipped)`);
// The job kinds each plug-in reads (S36 B3): the web and the closing step read them.
await saveJobKinds(db, Object.fromEntries(collectors.map((c) => [c.source, c.jobKinds ?? []])));
const marketOf = new Map(sources.map((s) => [s.key, s.market]));
// Only the markets the admin uses, unless a market or source is asked for by name (S10).
const registry = await loadSourceRegistry(db);
const inUse = marketsInUse(sources, registry.markets);
const used = (source: string) => {
  const market = marketOf.get(source);
  return !!values.market || !!values.source || !market || inUse.has(market);
};
const unused = collectors.filter((c) => !used(c.source)).map((c) => c.source);
if (unused.length)
  console.log(
    `Not collected (their market is not in use, Settings > Markets): ${unused.join(', ')}`,
  );
// A source off for every item type and no type's identity source is used nowhere (S8): its
// collector, rankings and set cards are left out, unless it is asked for by name.
const off = (source: string) => source !== values.source && offEverywhere(registry, source);
const offSources = [
  ...new Set([...collectors, ...rankings, ...setCards].map((c) => c.source)),
].filter((source) => used(source) && off(source));
if (offSources.length)
  console.log(
    `Not collected (off for every item type, Settings > Admin > Sources): ${offSources.join(', ')}`,
  );
const asked = collectors.filter(
  (c) =>
    used(c.source) &&
    (!values.source || c.source === values.source) &&
    (!values.market || marketOf.get(c.source) === values.market),
);
const selected = asked.filter((c) => !off(c.source));
const usedRankings = rankings.filter((r) => used(r.source) && !off(r.source));
const usedSetCards = setCards.filter((s) => !off(s.source));
// A market whose collectors are all off is not an error (the schedule would retry it all day).
if (values.market && asked.length === 0) {
  const known = [...new Set(sources.map((s) => s.market).filter(Boolean))].join(', ');
  console.error(`No collectors for market "${values.market}" (markets: ${known || 'none'}).`);
  process.exit(1);
}
let exitCode = 0;
// Each collector's result, for the activity log (S17).
const results: SourceResult[] = [];
// Listings set aside tonight (their page gone night after night): admins are told (S10).
const setAside: { source: string; productId: string; name: string; error: string }[] = [];
const withLinks = !values.product && importers.some((i) => i.readLink);
// A run per market keeps the rates, purchase links and uploads (each does only what is waiting).
const withRates = !values.product && !values.source && rates.length > 0;
// The box opening value's cards (S20): each set once a week, in any full or per-market run.
const withOpening = !values.product && !values.source && usedSetCards.length > 0;
// Rankings (S13): before the collectors, so new candidates are collected the same night.
const withRankings = !values.product && !values.source && usedRankings.length > 0;
// Steps: exchange rates, purchase links, each collector, box opening cards, then pictures + lot
// sizes + snapshots.
const progress = new Progress(
  (withRates ? 1 : 0) +
    (withLinks ? 1 : 0) +
    (withRankings ? 1 : 0) +
    selected.length +
    (withOpening ? 1 : 0) +
    1,
);
const log = progress.log;
// A site refused today (a collect's run or read, or a daytime job, its stamps replayed first) is
// left alone until tomorrow ("Refusals"), unless asked for by name or with --refresh; its admins
// were told after that refusal. Known before the exchange rates, the first read of a site; a
// refusal in this run adds the site for the steps after it.
const refusedToday = await refusedSites(db, { refresh: values.refresh, timeZone }, log);
const left = leftAlone(refusedToday, { source: values.source, product: values.product });
// The collectors, rankings and box opening cards: a source or item named tries again.
const { blocked } = left;
// Exchange rates, purchase links and pictures read every site: only the one named tries again.
const { leave } = left;
/** A source's lock for a read of the collect (a daytime job's is waited for); null: held. */
const sourceLock = async (source: string) => {
  const lock = await lockSourceWaiting(source);
  return 'heldBy' in lock ? null : lock;
};
/**
 * A refusal outside a collector's run (exchange rates, purchase links, rankings, box opening
 * cards, pictures): the site is left alone for the rest of this run, and a blocked run is recorded
 * with the refusal's time (`recordRefusedRead`).
 */
async function refused(source: string, step: RefusedStep, at: Date | null = null) {
  addRefused(left, source);
  log(`${source}: refused while reading ${READING[step]}, left alone until tomorrow`);
  results.push(await recordRefusedRead(db, source, step, at));
}
// Exchange rates first: foreign prices collected in this run are converted with today's rate.
if (withRates) {
  progress.next('exchange rates');
  try {
    // One client per rate site, each with its own cap: one site refusing leaves the others read.
    const http = new PoliteHttp({ maxRequests: 10 });
    const httpFor = () => new PoliteHttp({ maxRequests: 10 });
    for (const r of await updateRates(db, rates, http, new Date(), {
      leave,
      lock: sourceLock,
      httpFor,
    })) {
      if (r.waits === 'refused') await refused(r.source!, 'rates', r.refusedAt);
      log(
        r.waits === 'left'
          ? `exchange rates: ${r.pair} not read, ${r.source} refused today (tried again tomorrow)`
          : r.waits === 'locked'
            ? `exchange rates: ${r.pair} not read, another run is reading ${r.source}`
            : r.waits === 'refused'
              ? `exchange rates: ${r.pair} not read, ${r.source} refused`
              : r.waits === 'stopped'
                ? `exchange rates: ${r.pair} not read, its client was stopped by another site's refusal`
                : r.source
                  ? `exchange rates: ${r.pair} ${r.saved} day(s) saved, latest ${r.latest ?? 'none'}`
                  : `exchange rates: ${r.pair} has no rate plug-in (Settings > Markets: pick one or type a rate)`,
      );
    }
  } catch (error) {
    log(`exchange rates: stopped (${errorText(error)})`);
  }
  // Old rates keep converting prices (S16): said here, whether or not the fetch above worked.
  try {
    for (const r of await staleRates(db, rates)) {
      log(`exchange rates: ${r.from}/${r.to} last rate ${r.latest}, ${r.days} days old`);
    }
  } catch (error) {
    log(`exchange rates: age check stopped (${errorText(error)})`);
  }
}
// Purchase links pasted in the app go first, so new products get searched in this run.
if (withLinks) {
  progress.next('purchase links');
  const http = new PoliteHttp({ maxRequests: 200 });
  const links = await importPurchaseLinks(
    db,
    importers,
    collectors,
    http,
    (m) => log(`[purchase links] ${m}`),
    (p) => progress.update('purchase links', p.fraction, `${p.done}/${p.total}`),
    { leave, lock: sourceLock },
  );
  if (links.blocked) await refused(links.blocked, 'links', http.refusal?.at);
  const { imported, matched, duplicate, skipped, failed } = links.counts;
  if (links.read + failed + links.left > 0) {
    log(
      `purchase links: ${imported} imported (see Review import), ${matched} matched, ${duplicate} already registered, ${skipped} skipped, ${failed} failed${links.left ? `, ${links.left} left for next time` : ''}`,
    );
  }
}
// Purchase files uploaded in the app and not read yet (no Claude API key on the app).
if (!values.product && !values.source) {
  try {
    const read = await readWaitingUploads(db, askClaude, { log: (m) => log(`[uploads] ${m}`) });
    if (read) log(`uploads: ${read} batch(es) read (see Imports > Review)`);
  } catch (error) {
    log(`uploads: stopped (${errorText(error)})`);
  }
}
if (withRankings) {
  progress.next('rankings');
  const notBlocked = usedRankings.filter((r) => !blocked.has(r.source));
  // Each ranking is read once a day (S13): a retry of the night's run (exit 2, a failed
  // collector) leaves those saved today alone, unless asked with --refresh.
  const savedToday = values.refresh
    ? new Set<string>()
    : await rankingsSavedOn(
        db,
        notBlocked.map((r) => r.key),
      ).catch((error: unknown) => {
        log(`rankings: today's check stopped (${errorText(error)}), all read`);
        return new Set<string>();
      });
  const readable = notBlocked.filter((r) => !savedToday.has(r.key));
  // A daytime job's lock (one request) is waited for, up to a minute (S36 B4).
  const locks = await Promise.all(readable.map((r) => lockSourceWaiting(r.source)));
  try {
    if (notBlocked.length === 0) {
      log('rankings: skipped, their sites blocked an earlier run today (tried again tomorrow)');
    } else if (readable.length === 0) {
      log('rankings: skipped, already read today');
    } else if (locks.some((l) => 'heldBy' in l)) {
      log('rankings: skipped, another collect is reading the same site');
    } else {
      const http = new PoliteHttp({ maxRequests: 20 });
      const read = await readRankings(db, readable, http, {
        log: (m) => log(`[rankings] ${m}`),
      });
      log(
        `rankings: ${read.read} read, ${read.candidates} new candidate(s), ${read.failed} failed`,
      );
      if (read.blocked) await refused(read.blocked, 'rankings', http.refusal?.at);
    }
  } catch (error) {
    log(`rankings: stopped (${errorText(error)})`);
  } finally {
    for (const l of locks) if (!('heldBy' in l)) l.release();
  }
}
if (selected.length === 0) console.log('No collectors registered.');
for (const collector of selected) {
  progress.next(collector.source);
  if (blocked.has(collector.source)) {
    log(`${collector.source}: skipped, it blocked an earlier run today (tried again tomorrow)`);
    continue;
  }
  const lock = await lockSourceWaiting(collector.source);
  if ('heldBy' in lock) {
    // Not a success: the schedule tries again later, when the other run is done.
    log(`${collector.source}: skipped, another collect is running it (process ${lock.heldBy})`);
    results.push({ source: collector.source, status: 'locked', requests: 0, observations: 0 });
    exitCode = 1;
    continue;
  }
  let s;
  try {
    s = await runCollector(db, collector, {
      productId: values.product,
      matchOnly: values['match-only'],
      collectOnly: values['collect-only'],
      skipCollectedToday: !values.refresh && !values.product,
      exclusive: true,
      log: (m) => log(`[${collector.source}] ${m}`),
      onProgress: (p) => progress.update(collector.source, p.fraction, `${p.done}/${p.total}`),
    });
  } finally {
    lock.release();
  }
  log(
    `${s.source}: ${s.status}, ${s.requests} requests, ${s.candidates} new candidates, ${s.observationsAdded} new observations`,
  );
  if (s.status === 'blocked') addRefused(left, s.source);
  if (s.status === 'failed' || s.status === 'blocked') exitCode = 1;
  // Stopped at its request cap with listings left: not done for the day, so the schedule's next
  // try continues it (listings collected today are left out then).
  else if (s.capReached && exitCode === 0) exitCode = 2;
  results.push({
    source: s.source,
    status: s.status,
    requests: s.requests,
    observations: s.observationsAdded,
  });
  for (const l of s.setAside) setAside.push({ source: s.source, ...l });
}
if (withOpening) {
  progress.next('box opening cards');
  const readable = usedSetCards.filter((s) => !blocked.has(s.source));
  const locks = await Promise.all(readable.map((s) => lockSourceWaiting(s.source)));
  try {
    if (readable.length === 0) {
      log('box opening cards: skipped, their sites blocked a run today (tried again tomorrow)');
    } else if (locks.some((l) => 'heldBy' in l)) {
      log('box opening cards: skipped, another collect is reading the same site');
    } else {
      const http = new PoliteHttp({ maxRequests: 400 });
      const read = await readOpeningCards(db, readable, http, {
        log: (m) => log(`[box opening] ${m}`),
      });
      if (read.sets || read.failed) {
        log(
          `box opening cards: ${read.sets} set(s) read, ${read.cards} card(s), ${read.failed} failed`,
        );
      }
      if (read.blocked) await refused(read.blocked, 'opening', http.refusal?.at);
    }
  } catch (error) {
    log(`box opening cards: stopped (${errorText(error)})`);
  } finally {
    for (const l of locks) if (!('heldBy' in l)) l.release();
  }
}
// Product pictures not stored yet (separate polite client: the collectors' cap is spent).
progress.next('pictures, lot sizes, chart');
try {
  // A picture host refused today with no site named is left alone too (`stampPictureHost`).
  const hosts = refusedPictureHosts({ refresh: values.refresh, timeZone }, log);
  if (hosts.all) {
    log('images: skipped, the refused picture hosts are not known today');
  } else {
    const http = new PoliteHttp({ maxRequests: 40 });
    const images = await downloadProductImages(db, http, {
      log: (m) => log(`[images] ${m}`),
      isVariant: (source, title) =>
        !!title && !!collectors.find((c) => c.source === source)?.variantListing?.(title),
      leave,
      leaveHosts: hosts.hosts,
      lock: sourceLock,
    });
    log(`images: ${images.saved} saved, ${images.failed} failed`);
    if (images.blocked) await refused(images.blocked, 'pictures', http.refusal?.at);
    if (images.blockedHost) {
      const host = images.blockedHost;
      let kept = true;
      try {
        stampPictureHost(host, http.refusal?.at ?? new Date(), { timeZone });
        log(`images: ${host} refused, its pictures left alone until tomorrow`);
      } catch (error) {
        kept = false;
        log(
          `pictures: ${host} refused but not kept (${errorText(error)}), it may be asked again today`,
        );
      }
      // Admins are told as for a refused site; the host stands for the source (no site is known).
      // A refusal that could not be kept says so: it may be asked again today.
      const result = refusedResult(host, 'pictures');
      results.push(kept ? result : { ...result, status: 'blocked_pictures_unkept' });
    }
  }
} catch (error) {
  log(`images: stopped (${errorText(error)})`);
}
progress.update('pictures, lot sizes, chart', 0.3);
// The closing steps run once a day on the same data: a later run that day (a retry after a
// failure) that fetched nothing (every listing already collected today) leaves them as the
// earlier run left them. A run that fetched anything (sales, asks, recent sales) runs them.
const added = results.reduce((n, r) => n + r.observations, 0);
const fetched = results.reduce((n, r) => n + r.requests, 0);
const closedOn = await readSetting<string>(db, CLOSED_KEY);
let snap: Awaited<ReturnType<typeof runSnapshots>> | null = null;
let saved: Awaited<ReturnType<typeof refreshBucketValues>> | null = null;
let signalsSaved: { saved: number; withPattern: number; lineSuggestions: number } | null = null;
let ruleGroups = 0;
let opportunities: Awaited<ReturnType<typeof refreshOpportunities>> | null = null;
if (!values.refresh && fetched === 0 && closedOn === localDate()) {
  log('closing steps: already done today and nothing fetched since, left out');
} else {
  // Trades whose lot size the source did not report, then the snapshots for the portfolio chart.
  const lots = await inferLotSizes(db);
  log(
    `lot sizes: ${lots.checked} estimated trade(s) checked${lots.full ? ' (all)' : ''}, ${lots.updated} updated`,
  );
  // The game rules on stored sales (S36 A1): judged again where an item's rules changed, every mark
  // taken back when the admin's switch is off. Before the packed sales, which follow the marks.
  try {
    await applyItemRules(db, collectors, { log });
  } catch (error) {
    log(`game rules: stopped (${errorText(error)})`);
  }
  // Spans whose read search is narrower than the item's search now go (fix round 1, rule c); their
  // deep reads are queued again just below. No request.
  try {
    log(`deep read spans: ${await dropUncoveredSpans(db, collectors)} dropped (search changed)`);
  } catch (error) {
    log(`deep read spans: not checked (${errorText(error)})`);
  }
  // The wished games' deep reads and weekly read-backs (S36 B3): queued here, run by day; no request.
  try {
    const reads = await queueWeeklyReads(db, new Date());
    log(`deep reads: ${reads.queued} job(s) queued, ${reads.stopped} stopped`);
  } catch (error) {
    log(`deep reads: not queued (${errorText(error)})`);
  }
  // The tracked games' weekly reads and the rest's monthly pages (S36 step D): after wishes' jobs.
  try {
    const reads = await queueTrackedReads(db, new Date());
    log(`tracked reads: ${reads.queued} job(s) queued, ${reads.stopped} stopped`);
  } catch (error) {
    log(`tracked reads: not queued (${errorText(error)})`);
  }
  // Each item's packed sales, which the pages and the steps below read (the days changed by this
  // run and the lot sizes; everything once a week).
  try {
    const days = await refreshItemSales(db);
    log(`item sales: ${days.items} item(s) updated${days.full ? ' (full rebuild)' : ''}`);
  } catch (error) {
    log(`item sales: stopped (${errorText(error)})`);
  }
  // The self-check: a few items packed again from their raw sales and compared (a difference is
  // fixed and sent to admins as a failed check).
  try {
    const check = await checkItemSales(db);
    if (check.fixed.length) {
      const names = (await Promise.all(check.fixed.map((id) => getProduct(db, id)))).map(
        (p) => p?.name ?? '?',
      );
      log(
        `self-check: ${check.fixed.length} of ${check.checked} item(s) differed, fixed: ${names.join(', ')}`,
      );
      await recordActivity(db, {
        kind: 'check',
        action: 'self_check',
        level: 'failed',
        detail: { checked: check.checked, fixed: names },
        href: '/settings/activity',
      });
    } else {
      log(`self-check: ${check.checked} item(s) match their sales`);
    }
  } catch (error) {
    log(`self-check: stopped (${errorText(error)})`);
  }
  // Game wishes' levels (S36 Terms "Level", W14): rebuilt where their sales, covered days, rules or
  // added-cost settings changed since the last run. No request.
  try {
    const levels = await refreshWishLevels(db, collectors);
    log(
      `wish levels: ${levels.written} rebuilt, ${levels.unchanged} unchanged, ${levels.removed} removed`,
    );
  } catch (error) {
    log(`wish levels: stopped (${errorText(error)})`);
  }
  // Items without a catalog set: linked when sure, suggested on Actions when not (S9).
  const sets = await linkSets(db);
  if (sets.linked || sets.suggested) {
    log(
      `sets: ${sets.linked} item(s) linked to the catalog, ${sets.suggested} to confirm on Actions`,
    );
  }
  progress.update('pictures, lot sizes, chart', 0.5);
  // The quality gate first: a supporting source that disagrees with the reference is not valued.
  // Listing details some sources may keep only for a while (e.g. eBay's listing IDs).
  const pruned = await pruneSourceDetails(db);
  if (pruned) log(`listing details dropped: ${pruned} row(s)`);
  const quality = await checkSourceQuality(db);
  if (quality.length) {
    log(`source quality changed: ${quality.join(', ')}`);
    await clearAllBucketValues(db);
    // At once, not after the snapshots: until then every page works the values out from the sales.
    await refreshBucketValues(db);
  }
  snap = await runSnapshots(db);
  // Today's value of everything held, read by the pages instead of every sale.
  saved = await refreshBucketValues(db);
  // The Portfolio's trade counts, saved so its page does not scan the sales on every view.
  try {
    await refreshTradeCounts(db, INSIGHT_PERIODS);
  } catch (error) {
    console.log(`trade counts: stopped (${errorText(error)})`);
  }
  // Buy timing numbers for everything held or watched (S9), from the values just saved. A failure
  // here (e.g. the database not migrated yet) never stops the run.
  try {
    signalsSaved = await refreshSignals(db);
  } catch (error) {
    console.log(`buy timing: stopped (${errorText(error)})`);
  }
  // Rule tests on the whole history of each group of similar items (S9 part 5).
  try {
    ruleGroups = await refreshRuleTests(db);
  } catch (error) {
    console.log(`rule tests: stopped (${errorText(error)})`);
  }
  // Opportunities (S13): every item's signals and their tests on each group's history.
  try {
    opportunities = await refreshOpportunities(db, new Date(), true, signals, reprintHints);
  } catch (error) {
    console.log(`opportunities: stopped (${errorText(error)})`);
  }
  // Popular by trades on every site (S27).
  try {
    await refreshPopularity(db);
  } catch (error) {
    console.log(`popularity: stopped (${errorText(error)})`);
  }
  await saveSetting(db, CLOSED_KEY, localDate());
}
progress.done();
if (snap) {
  console.log(
    `snapshots: ${snap.days} day(s), ${snap.rows} row(s) updated, ${snap.removed} removed`,
  );
}
if (saved) console.log(`values: ${saved.values} saved, ${saved.removed} removed`);
if (signalsSaved) {
  console.log(
    `buy timing: ${signalsSaved.saved} item(s) and condition(s), ${signalsSaved.withPattern} with a new-set pattern`,
  );
  if (signalsSaved.lineSuggestions) {
    log(`set lines: ${signalsSaved.lineSuggestions} to confirm on Actions`);
  }
}
if (ruleGroups) console.log(`rule tests: ${ruleGroups} group(s) of similar items`);
if (opportunities) {
  console.log(
    `opportunities: ${opportunities.items.length} item(s), ${Object.keys(opportunities.tests).length} group(s) tested`,
  );
}
if (values.review || process.env.TORA_REVIEW === '1') {
  await reviewUsers(db, await listUsers(db), claudeJudge, { log: console.log });
}
// The activity log (S17); a failed run is sent to admins by `pnpm alerts after-run`.
const failed = runFailed(results);
await recordActivity(db, {
  kind: 'collect',
  level: failed ? 'failed' : exitCode ? 'problem' : 'ok',
  detail: {
    market: values.market ?? null,
    source: values.source ?? null,
    product: values.product ?? null,
    sources: results,
    observations: added,
    values: saved?.values ?? null,
  },
  href: '/settings/collectors',
});
if (setAside.length)
  await recordActivity(db, {
    kind: 'check',
    action: 'listings_gone',
    level: 'problem',
    detail: { listings: setAside },
    href: '/actions',
  });
await saveUsage(db);
process.exit(exitCode);
