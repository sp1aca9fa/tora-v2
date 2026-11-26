'use server';

import {
  NOTICE_LEVELS,
  NOTICE_TYPES,
  type NoticeLevel,
  type NoticeLevels,
  typesOf,
  type Taxonomy,
  resolveTaxonomy,
  categoryOfType,
  collects,
  type ProductClass,
  type RateSetting,
  ROTATE_SECONDS,
  inClassOrder,
  identityChoices,
  type MarketSettings,
  marketsOf,
  SOURCE_ROLES,
  type SourceRole,
  SUMMARY_PANELS,
  type SummaryPanel,
  baseCurrency,
} from '@tora/core';
import {
  clearAllBucketValues,
  refreshBucketValues,
  runSnapshots,
  loadSourceRegistry,
  setNoticeLevels,
  setPreferences,
  setRateSetting,
  changeBaseCurrency,
  changeTimeZone,
  setCollectWindow,
  setRowsReadBudget,
  setMarketSettings,
  setLanguageSettings,
  categoryUsage,
  saveTaxonomy,
  sentTaxonomyRefusals,
  taxonomyChange,
  setSourceOrder,
  setSourceRoles,
  recordAdminChange,
  saveOpeningRates,
  clearOpeningRates,
  setOpeningFee,
  saveSetLineList,
} from '@tora/db';
import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { cookies } from 'next/headers';
import { isLocale } from '@/i18n/locale';
import { OPENING_PACKS_MAX } from '@/lib/app-numbers';
import { AMOUNTS_COOKIE } from '@/lib/amounts';
import { authed } from '@/lib/auth/guard';
import { type FormState, runDomain } from '@/lib/form';
import en from '../../../../messages/en.json';

export type NoticeLevelsState = { saved?: boolean };

/** Saves the level picked for each notice type (Settings). */
export async function saveNoticeLevelsAction(
  _prev: NoticeLevelsState,
  formData: FormData,
): Promise<NoticeLevelsState> {
  const { db, user } = await authed();
  const chosen: NoticeLevels = {};
  for (const type of NOTICE_TYPES) {
    const level = String(formData.get(type) ?? '');
    if ((NOTICE_LEVELS as readonly string[]).includes(level)) chosen[type] = level as NoticeLevel;
  }
  await setNoticeLevels(db, user.id, chosen);
  revalidatePath('/', 'layout');
  return { saved: true };
}

export async function resetNoticeLevelsAction() {
  const { db, user } = await authed();
  await setNoticeLevels(db, user.id, null);
  revalidatePath('/', 'layout');
}

export type SummaryPrefsState = { saved?: boolean; error?: string };

/** The Portfolio Summary's insights card: rotation, its speed, and which panels (Settings). */
export async function saveSummaryPrefsAction(
  _prev: SummaryPrefsState,
  formData: FormData,
): Promise<SummaryPrefsState> {
  const { db, user } = await authed();
  const panels = SUMMARY_PANELS.filter((p) => formData.getAll('panels').includes(p));
  if (panels.length === 0) return { error: 'nonePicked' };
  const seconds = Number(formData.get('seconds'));
  await setPreferences(db, user.id, {
    summary: {
      rotate: formData.get('rotate') === 'on',
      seconds: (ROTATE_SECONDS as readonly number[]).includes(seconds) ? seconds : 8,
      panels: panels as SummaryPanel[],
    },
  });
  revalidatePath('/', 'layout');
  return { saved: true };
}

/**
 * Amounts at the start of a session: hidden (default) or always shown. This session's eye
 * button choice is dropped so the setting shows at once.
 */
export async function setAmountsVisibleAction(visible: boolean) {
  const { db, user } = await authed();
  await setPreferences(db, user.id, { amountsVisible: visible });
  (await cookies()).delete(AMOUNTS_COOKIE);
  revalidatePath('/', 'layout');
}

/**
 * A source's role for one item class (admins; the whole deployment): values, the value-over-time
 * history and the main-source notices follow it.
 */
export async function setSourceRoleAction(key: string, cls: ProductClass, role: SourceRole) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !(SOURCE_ROLES as readonly string[]).includes(role)) return;
  const registry = await loadSourceRegistry(db);
  if (!registry.sources.some((s) => s.key === key) || !typesOf(registry).includes(cls)) return;
  const before = (registry.declared ?? registry.roles)[key]?.[cls] ?? 'off';
  await setSourceRoles(db, key, { ...(registry.declared ?? registry.roles)[key], [cls]: role });
  await recordAdminChange(
    db,
    user.id,
    'sourceRole',
    { source: key, cls, from: before, to: role },
    '/settings/admin/sources',
  );
  await clearAllBucketValues(db);
  // The value-over-time history follows too (about 10 s), right after answering.
  after(async () => {
    // Values first: until they are saved again, every page works them out from the sales.
    await refreshBucketValues(db);
    await runSnapshots(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
}

/**
 * Moves a source one place up or down among its market's sources of the same role for a class
 * (admins; the whole app). It is the order values try sources sharing a role, so values are
 * rebuilt as for a role change.
 */
export async function moveSourceAction(key: string, cls: ProductClass, step: -1 | 1) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || (step !== -1 && step !== 1)) return;
  const registry = await loadSourceRegistry(db);
  if (!typesOf(registry).includes(cls)) return;
  const roles = registry.declared ?? registry.roles;
  const me = registry.sources.find((s) => s.key === key);
  if (!me) return;
  const all = inClassOrder(registry, cls, registry.sources);
  // The same list Settings shows: this market's priced sources with the same role.
  const role = (k: string) => roles[k]?.[cls] ?? 'off';
  const category = categoryOfType(cls);
  const group = all.filter(
    (s) =>
      s.market === me.market && !s.shopOnly && collects(s, category) && role(s.key) === role(key),
  );
  const other = group[group.findIndex((s) => s.key === key) + step];
  if (!other) return;
  const keys = all.map((s) => s.key);
  const [a, b] = [keys.indexOf(key), keys.indexOf(other.key)];
  [keys[a], keys[b]] = [keys[b]!, keys[a]!];
  await setSourceOrder(db, cls, keys);
  await recordAdminChange(
    db,
    user.id,
    'sourceOrder',
    { source: key, cls, step, other: other.key },
    '/settings/admin/sources',
  );
  await clearAllBucketValues(db);
  after(async () => {
    // Values first: until they are saved again, every page works them out from the sales.
    await refreshBucketValues(db);
    await runSnapshots(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
}

/**
 * The primary and secondary markets (admins; the whole app, S11): the value counts the primary
 * market's sources, so values and their history are rebuilt as for a role change.
 */
export async function setMarketsAction(primary: string, secondary: string | null) {
  const { db, user } = await authed();
  if (user.role !== 'admin') return;
  const registry = await loadSourceRegistry(db);
  const all = marketsOf(registry.sources);
  if (!all.includes(primary) || (secondary !== null && !all.includes(secondary))) return;
  await setMarketSettings(db, {
    ...registry.markets,
    primary,
    secondary: secondary === primary ? null : secondary,
  });
  await recordAdminChange(
    db,
    user.id,
    'markets',
    {
      from: [registry.markets?.primary ?? null, registry.markets?.secondary ?? null],
      to: [primary, secondary === primary ? null : secondary],
    },
    '/settings/admin/markets',
  );
  await clearAllBucketValues(db);
  after(async () => {
    // Values first: until they are saved again, every page works them out from the sales.
    await refreshBucketValues(db);
    await runSnapshots(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
}

/** A built-in category's or kind's English name from the app's texts (retired with its key). */
const englishBuiltInName = (scope: 'category' | 'kind', key: string): string | undefined =>
  (en[scope] as Record<string, string> | undefined)?.[key];

export interface CategoriesState {
  /** Problems that stop the save (codes). */
  blocked?: string[];
  /** Registered items the change touches, asked about before saving. */
  touched?: { code: string; name: string; count: number }[];
  /** What was saved (new entries got keys from their names). */
  saved?: Taxonomy;
}

/**
 * The admin's categories and condition lists (S16). A change that touches registered items
 * returns them first; saved with `confirmed`, the values are rebuilt after answering.
 */
export async function saveCategoriesAction(
  next: Taxonomy,
  confirmed: boolean,
  /** The `taxonomyVersion` of the taxonomy the form loaded: a save over a newer one is refused. */
  loaded: string,
): Promise<CategoriesState> {
  const { db, user } = await authed();
  if (user.role !== 'admin') return {};
  const taxonomy: Taxonomy = {
    categories: Array.isArray(next?.categories) ? next.categories : [],
    lists: Array.isArray(next?.lists) ? next.lists.filter((l) => !l.builtIn) : [],
  };
  const prev = (await loadSourceRegistry(db)).taxonomy!;
  const refused = sentTaxonomyRefusals(prev, taxonomy.lists, loaded);
  if (refused.length) return { blocked: refused };
  const full = resolveTaxonomy(taxonomy);
  const check = taxonomyChange(prev, full, await categoryUsage(db));
  if (check.blocked.length) return { blocked: check.blocked };
  const change = await saveTaxonomy(db, full, confirmed, loaded, englishBuiltInName);
  if (change.blocked.length) return { blocked: change.blocked };
  if (change.touched.length && !confirmed) return { touched: change.touched };
  await recordAdminChange(
    db,
    user.id,
    'categories',
    { categories: full.categories.length, touched: change.touched.length },
    '/settings/admin/categories',
  );
  await clearAllBucketValues(db);
  after(async () => {
    // Values first: until they are saved again, every page works them out from the sales.
    await refreshBucketValues(db);
    await runSnapshots(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
  return { saved: change.saved ?? full };
}

/** The app's primary and secondary language (admins, S16), from the installed ones. */
export async function setLanguagesAction(primary: string, secondary: string | null) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !isLocale(primary) || (secondary !== null && !isLocale(secondary)))
    return;
  const before = (await loadSourceRegistry(db)).languages;
  await setLanguageSettings(db, { primary, secondary: secondary === primary ? null : secondary });
  await recordAdminChange(
    db,
    user.id,
    'languages',
    {
      from: [before?.primary ?? null, before?.secondary ?? null],
      to: [primary, secondary === primary ? null : secondary],
    },
    '/settings/admin/languages',
  );
  revalidatePath('/', 'layout');
}

/** A market's identity source for an item class (admins; null: none asked for). */
export async function setIdentitySourceAction(
  market: string,
  cls: ProductClass,
  key: string | null,
) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !typesOf(await loadSourceRegistry(db)).includes(cls)) return;
  const registry = await loadSourceRegistry(db);
  const markets = registry.markets;
  if (!markets || (key !== null && !identityChoices(registry, market).includes(key))) return;
  await setMarketSettings(db, {
    ...markets,
    identity: { ...markets.identity, [market]: { ...markets.identity?.[market], [cls]: key } },
  });
  await recordAdminChange(
    db,
    user.id,
    'identity',
    { market, cls, from: markets.identity?.[market]?.[cls] ?? null, to: key },
    '/settings/admin/identity',
  );
  // Saved values carry the settings' date: saved again so pages keep using them.
  after(async () => {
    await refreshBucketValues(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
}

/**
 * Market settings that leave values as they are (admins, S16): what item pages compare, and the
 * cost above which other items are expected to have their identity link (base currency).
 */
export async function setMarketOptionsAction(
  options: Partial<Pick<MarketSettings, 'compare' | 'identityMinCost'>>,
) {
  const { db, user } = await authed();
  if (user.role !== 'admin') return;
  const markets = (await loadSourceRegistry(db)).markets;
  if (!markets) return;
  const { compare, identityMinCost: min } = options;
  if (compare !== undefined && compare !== 'secondary' && compare !== 'all') return;
  if (min !== undefined && !(Number.isSafeInteger(min) && min >= 0)) return;
  await setMarketSettings(db, {
    ...markets,
    ...(compare !== undefined && { compare }),
    ...(min !== undefined && { identityMinCost: min }),
  });
  await recordAdminChange(db, user.id, 'marketOptions', options, '/settings/admin/markets');
  // Saved values carry the settings' date: saved again so pages keep using them.
  after(async () => {
    await refreshBucketValues(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
}

/** The nightly collect's time window in hours (admins, S16), for the run time warning. */
export async function setCollectWindowAction(hours: number) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !Number.isInteger(hours) || hours < 1 || hours > 24) return;
  await setCollectWindow(db, hours);
  await recordAdminChange(db, user.id, 'collectWindow', { to: hours }, '/settings/collectors');
  revalidatePath('/settings/collectors');
}

/** Rows read a month before admins are alerted (admins, S19), in millions. */
export async function setDbBudgetAction(millions: number) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !Number.isInteger(millions) || millions < 1 || millions > 500)
    return;
  await setRowsReadBudget(db, millions * 1_000_000);
  await recordAdminChange(db, user.id, 'dbBudget', { to: millions }, '/settings/admin/database');
  revalidatePath('/settings/admin/database');
}

/** The set lines group studies can use (admins, S9). */
export async function saveSetLinesAction(lines: string[]) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !Array.isArray(lines)) return;
  await saveSetLineList(db, lines.map(String));
  await recordAdminChange(db, user.id, 'setLines', {}, '/settings/admin/categories');
  revalidatePath('/settings/admin/categories');
}

/** Where a currency's exchange rate comes from (admins, S16): a rate plug-in or a typed rate. */
export async function setRateAction(code: string, setting: RateSetting | null) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !/^[A-Z]{3}$/.test(code)) return;
  if (setting && 'manual' in setting && !(Number.isFinite(setting.manual) && setting.manual > 0)) {
    return;
  }
  await setRateSetting(db, code, setting);
  await recordAdminChange(
    db,
    user.id,
    'rate',
    { currency: code, to: setting ? ('manual' in setting ? setting.manual : 'plugin') : null },
    '/settings/admin/markets',
  );
  revalidatePath('/', 'layout');
}

/**
 * Makes another currency the base (admins, S16): every stored amount is converted with the rate
 * of its date, then the saved values are rebuilt after answering.
 */
export async function changeBaseAction(code: string): Promise<FormState> {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !/^[A-Z]{3}$/.test(code)) return {};
  const from = baseCurrency(await loadSourceRegistry(db));
  const result = await runDomain(() => changeBaseCurrency(db, code));
  if (!result.ok) return result.state;
  await recordAdminChange(db, user.id, 'currency', { from, to: code }, '/settings/admin/markets');
  await clearAllBucketValues(db);
  after(async () => {
    await refreshBucketValues(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
  return {};
}

/**
 * Makes another zone the app's time zone (admins, S16 part 5): every stored time is rewritten in
 * it, then the saved values and the daily snapshots are rebuilt after answering.
 */
export async function changeTimeZoneAction(name: string): Promise<FormState> {
  const { db, user } = await authed();
  if (user.role !== 'admin' || typeof name !== 'string') return {};
  const from = (await loadSourceRegistry(db)).timeZone;
  const result = await runDomain(() => changeTimeZone(db, name));
  if (!result.ok) return result.state;
  await recordAdminChange(db, user.id, 'timeZone', { from, to: name }, '/settings/admin/time-zone');
  await clearAllBucketValues(db);
  after(async () => {
    await refreshBucketValues(db);
    await runSnapshots(db);
    revalidatePath('/', 'layout');
  });
  revalidatePath('/', 'layout');
  return {};
}

/** "1/6", "0.2" or "3" as a number of hits a box; null when not one. */
function perBox(text: string): number | null {
  const t = text.normalize('NFKC').trim();
  const frac = t.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  const n = frac ? Number(frac[1]) / Number(frac[2]) : Number(t);
  return t && Number.isFinite(n) && n > 0 && n <= 100 ? n : null;
}

/** A set's pull rates for the box opening value (admins, S20). */
export async function saveOpeningRatesAction(
  setId: string,
  input: {
    code: string;
    packsPerBox: string;
    tiers: { rarity: string; perBox: string; match: string }[];
    source: string;
  },
): Promise<{ error: 'code' | 'packs' | 'tiers' } | undefined> {
  const { db, user } = await authed();
  if (user.role !== 'admin') return;
  const code = input.code.normalize('NFKC').trim();
  if (!/^[A-Za-z0-9-]{1,12}$/.test(code)) return { error: 'code' };
  const packs = Number(input.packsPerBox);
  if (!Number.isInteger(packs) || packs < 1 || packs > OPENING_PACKS_MAX) return { error: 'packs' };
  const tiers = input.tiers
    .filter((t) => t.rarity.trim() || t.perBox.trim())
    .map((t) => ({
      rarity: t.rarity.normalize('NFKC').trim().toUpperCase(),
      perBox: perBox(t.perBox),
      match: t.match.normalize('NFKC').trim() || null,
    }));
  if (!tiers.length || tiers.some((t) => !/^[A-Z+]{1,6}$/.test(t.rarity) || t.perBox === null)) {
    return { error: 'tiers' };
  }
  await saveOpeningRates(
    db,
    setId,
    {
      code,
      packsPerBox: packs,
      tiers: tiers.map((t) => ({
        rarity: t.rarity,
        perBox: t.perBox!,
        ...(t.match ? { match: t.match } : {}),
      })),
      source: input.source.trim() || null,
    },
    user.id,
  );
  await recordAdminChange(db, user.id, 'openingRates', { set: setId }, '/settings/admin/opening');
  revalidatePath('/settings/admin/opening');
}

/** Back to the suggested rates, or none (admins, S20). */
export async function clearOpeningRatesAction(setId: string) {
  const { db, user } = await authed();
  if (user.role !== 'admin') return;
  await clearOpeningRates(db, setId);
  await recordAdminChange(
    db,
    user.id,
    'openingRates',
    { set: setId, to: null },
    '/settings/admin/opening',
  );
  revalidatePath('/settings/admin/opening');
}

/** The selling fee taken off every card's price (admins, S20), in percent. */
export async function setOpeningFeeAction(percent: number) {
  const { db, user } = await authed();
  if (user.role !== 'admin' || !Number.isInteger(percent) || percent < 0 || percent > 50) return;
  await setOpeningFee(db, percent / 100);
  await recordAdminChange(db, user.id, 'openingFee', { to: percent }, '/settings/admin/opening');
  revalidatePath('/settings/admin/opening');
}
