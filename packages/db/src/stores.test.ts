import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDate, toLocalIso } from '@tora/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AlertContext, addDiscordChannel } from './alerts';
import { type Db, createDb } from './client';
import { migrateDb } from './migrate';
import {
  addGlossary,
  boardsToWatch,
  addStore,
  checkBoards,
  checkFeeds,
  dropOldImages,
  feedStatus,
  feedTokenUser,
  feedTracking,
  listStores,
  lotteryMarksOf,
  newFeedToken,
  postsPage,
  postImageIds,
  pruneStorePosts,
  readPush,
  receivePush,
  storesState,
  recentPosts,
  hideGlossary,
  removeGlossary,
  removeStore,
  saveGlossary,
  saveStores,
  saveTrackingHours,
  sendFeedMessages,
  sendStoreNotices,
  confirmedLotteryPosts,
  sendStartsExample,
  setLotteryMark,
  setStoreCodes,
  rematchPosts,
  storeCodes,
  storeGlossary,
  trackNow,
  trackerState,
} from './stores';
import { feedTokens, storeNotices, storePosts, users } from './schema';
import { replayMarkdown, replayNotices, replayTotals } from './stores-replay';
import { createUser, setPreferences } from './users';

const SECRET = 'x'.repeat(32);
const HOOK = 'https://discord.com/api/webhooks/1/abc';
let db: Db;
let uid: string;
let sent: string[];
const fakeFetch = (async (_url: string, init?: RequestInit) => {
  if (init?.body) {
    // A message's text and its cards (embeds) as one text.
    const body = JSON.parse(String(init.body)) as {
      content?: string;
      embeds?: { title: string; description?: string; footer?: { text: string } }[];
    };
    sent.push(
      [
        body.content,
        ...(body.embeds ?? []).flatMap((e) => [e.title, e.description, e.footer?.text]),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return new Response('{}', { status: 200 });
}) as typeof fetch;
const ctx: AlertContext = {
  secret: SECRET,
  texts: () => ({ storePosts: 'on sale' }),
  fetch: fakeFetch,
};

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tora-stores-'));
  db = createDb({ url: `file:${join(dir, 'test.db')}` });
  await migrateDb(db);
  const creds = { passwordHash: 'x', totpSecretEnc: 'y', backupCodeHashes: [] };
  uid = (await createUser(db, 'a', creds)).user.id;
  sent = [];
  await saveStores(db, 'test', [
    {
      key: 'chuo',
      chain: 'megastore',
      name: 'メガストア中央',
      codes: ['MID'],
      region: '大阪府',
      lat: 34.704,
      lon: 135.496,
    },
    {
      key: 'kita',
      chain: 'megastore',
      name: 'メガストアKita',
      codes: ['KTA'],
      region: '東京都',
      lat: 35.699,
      lon: 139.774,
    },
  ]);
  return () => rm(dir, { recursive: true, force: true });
});

const now = new Date('2026-10-19T12:00:00+09:00');
const post = (id: string, text: string, minutesAgo = 1) => ({
  id,
  text,
  postedAt: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
  url: `https://example.com/${id}`,
});

it('keeps admin codes when the plug-in lists its stores again', async () => {
  const [chuo] = await listStores(db);
  await setStoreCodes(db, chuo!.id, ['MID', ' ｕｍ ', 'um']);
  await saveStores(db, 'test', [
    { key: 'chuo', chain: 'megastore', name: 'メガストア中央', codes: ['MID', '中央'] },
  ]);
  const again = (await listStores(db)).find((s) => s.id === chuo!.id)!;
  expect([again.codes, again.extraCodes]).toEqual([['MID', '中央'], ['um']]);
  expect(storeCodes(again)).toEqual(['MID', '中央', 'um']);
  // The plug-in's code left out is removed, and stays removed.
  await setStoreCodes(db, chuo!.id, ['中央', 'um']);
  await saveStores(db, 'test', [
    { key: 'chuo', chain: 'megastore', name: 'メガストア中央', codes: ['MID', '中央'] },
  ]);
  expect(storeCodes((await listStores(db)).find((s) => s.id === chuo!.id)!)).toEqual([
    '中央',
    'um',
  ]);
});

it("matches the chain's posts again when a store's codes change", async () => {
  await newFeedToken(db, uid);
  const [chuo, kita] = await listStores(db);
  await setStoreCodes(db, kita!.id, ['KTA', '◆']);
  await receivePush(
    db,
    uid,
    { source: 'myboard', chain: 'megastore', posts: [post('1', '◆'), post('2', 'MID')] },
    now,
  );
  const ids = async () =>
    Object.fromEntries((await db.select().from(storePosts)).map((p) => [p.externalId, p.storeIds]));
  expect(await ids()).toEqual({ '1': [kita!.id], '2': [chuo!.id] });
  // ◆ meant メガストア中央 after all: moved there.
  await setStoreCodes(db, kita!.id, ['KTA']);
  await setStoreCodes(db, chuo!.id, ['MID', '◆']);
  expect(await ids()).toEqual({ '1': [chuo!.id], '2': [chuo!.id] });
  expect(await rematchPosts(db, 'megastore')).toBe(0);
});

it('knows a person by their feed token, and only the newest one', async () => {
  const old = await newFeedToken(db, uid);
  const token = await newFeedToken(db, uid);
  expect(await feedTokenUser(db, token)).toBe(uid);
  expect(await feedTokenUser(db, old)).toBeNull();
  expect(await feedTokenUser(db, 'nope')).toBeNull();
});

it('checks what a feed pushes', () => {
  expect(readPush({ source: 'Bad Key', posts: [] })).toMatch(/source/);
  expect(readPush({ source: 'myboard', posts: [{ id: '1' }] })).toMatch(/id and a text/);
  expect(
    readPush({
      source: 'myboard',
      chain: 'megastore',
      posts: [{ id: '1', text: 'x', url: 'javascript:1' }],
    }),
  ).toEqual({
    source: 'myboard',
    board: null,
    watching: null,
    offered: null,
    seen: null,
    gap: null,
    hello: null,
    chain: 'megastore',
    products: null,
    next: null,
    lagMinutes: 0,
    posts: [
      { id: '1', text: 'x', author: null, url: null, postedAt: null, chain: null, replyTo: null },
    ],
  });
  // A lag is a number of minutes up to 180; a post's staff mark only when true.
  const lagged = (lagMinutes: unknown, official: unknown = true) =>
    readPush({ source: 'myboard', lagMinutes, posts: [{ id: '1', text: 'x', official }] });
  expect(lagged(29.6)).toMatchObject({ lagMinutes: 30, posts: [{ official: true }] });
  expect(lagged(999)).toMatchObject({ lagMinutes: 180 });
  for (const bad of [-5, '30', null, Number.NaN])
    expect(lagged(bad)).toMatchObject({ lagMinutes: 0 });
  expect((lagged(0, 'yes') as { posts: object[] }).posts[0]).not.toHaveProperty('official');
  const at = '2026-10-19T03:01:00.000Z';
  expect(readPush({ source: 'myboard', posts: [], next: { board: 'b', at } })).toMatchObject({
    next: { board: 'b', at },
  });
  expect(readPush({ source: 'myboard', posts: [], next: { at: 'soon' } })).toMatchObject({
    next: null,
  });
});

it("shows the feed's last read and its next one on the Stores pages", async () => {
  await newFeedToken(db, uid);
  expect((await storesState(db, uid)).status).toBeNull();
  const next = { board: 'store-b', at: new Date(now.getTime() + 60_000).toISOString() };
  await receivePush(
    db,
    uid,
    {
      source: 'myboard',
      board: 'store-a',
      watching: ['store-a', 'store-b'],
      seen: 12,
      posts: [],
      next,
    },
    now,
  );
  expect((await storesState(db, uid)).status).toEqual({
    at: toLocalIso(now),
    source: 'myboard',
    board: 'store-a',
    posts: 12,
    next: { board: 'store-b', at: toLocalIso(new Date(next.at)) },
    watched: [
      { key: 'store-a', readAt: toLocalIso(now), at: toLocalIso(now), waits: [], next: null },
      { key: 'store-b', readAt: null, at: null, waits: null, next: null },
    ],
    count: 2,
  });
  // One tab per board: each push names only its own board, yet both were visited lately.
  await receivePush(
    db,
    uid,
    { source: 'myboard', board: 'store-b', watching: ['store-b'], posts: [], next },
    now,
  );
  expect((await storesState(db, uid, now.getTime())).status?.count).toBe(2);
  expect((await storesState(db, uid, now.getTime() + 7 * 3_600_000)).status?.count).toBe(1);
  // A push that does not say clears it.
  await receivePush(db, uid, { source: 'myboard', board: 'store-b', seen: 3, posts: [] }, now);
  expect((await storesState(db, uid)).status?.next).toBeNull();
});

it("notifies the people whose area holds a post's store, once per store for a while", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  const push = (posts: ReturnType<typeof post>[]) =>
    receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, now);
  // The first push only fills the list.
  expect(await sendStoreNotices(db, await push([post('1', 'KTA 販売中')]), ctx, now)).toBe(0);
  expect((await feedStatus(db, uid))?.lastSource).toBe('myboard');
  // Chuo is out of the area, an old post makes no notice, a post seen before is not new.
  const r = await push([
    post('1', 'KTA 販売中'),
    post('2', 'MID 販売中'),
    post('3', 'KTA 整理券', 90),
    post('4', 'KTA 30th 販売'),
  ]);
  expect(r.fresh.map((p) => p.externalId)).toEqual(['2', '3', '4']);
  expect(await sendStoreNotices(db, r, ctx, now)).toBe(1);
  // A card per location (the store alone here: no section heading), each post's time as
  // Discord shows it, its link, then the post.
  expect(sent.at(-1)).toContain('on sale\nメガストアKita\n<t:');
  expect(sent.at(-1)).toContain('· [post](https://example.com/4)\n> KTA 30th 販売');
  expect(sent.at(-1)).not.toContain('MID');
  // Another post about the same store soon after: no second notice.
  const again = await push([post('5', 'KTA まだある')]);
  expect(await sendStoreNotices(db, again, ctx, now)).toBe(0);
});

it("counts a post's age from when a lagging board shows it", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  const push = (posts: ReturnType<typeof post>[], lagMinutes?: number) =>
    receivePush(db, uid, { source: 'myboard', chain: 'megastore', lagMinutes, posts }, now);
  await push([post('1', 'KTA 販売中')]);
  // No lag: 34 minutes old is too old.
  const plain = await push([post('2', 'KTA 販売中', 34)]);
  expect(await sendStoreNotices(db, plain, ctx, now)).toBe(0);
  // Past the window even with the lag.
  const stale = await push([post('4', 'KTA 販売中', 61)], 30);
  expect(await sendStoreNotices(db, stale, ctx, now)).toBe(0);
  // The board shows posts 30 minutes late: 34 minutes old is 4 minutes on the board.
  const lagged = await push([post('3', 'KTA 30th 販売', 34)], 30);
  expect(lagged.lag).toBe(30);
  expect(await sendStoreNotices(db, lagged, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('KTA 30th 販売');
});

it("tells everyone the board staff's new posts, once, whatever their area", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  const staff = (p: ReturnType<typeof post>) => ({ ...p, official: true });
  const push = (posts: (ReturnType<typeof post> & { official?: boolean; replyTo?: string })[]) =>
    receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, now);
  // A feed's first push: nothing, staff or not.
  const first = await push([staff(post('1', 'Lottery opens today'))]);
  expect(await sendStoreNotices(db, first, ctx, now)).toBe(0);
  sent = [];
  // Naming no store, and a store outside the area: both told, as the staff's card.
  const r = await push([staff(post('2', 'Lottery opens online')), staff(post('3', 'MID 販売中'))]);
  expect(r.official?.size).toBe(2);
  expect(await sendStoreNotices(db, r, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain("news from the board's staff");
  expect(sent.at(-1)).toContain("From the board's staff");
  expect(sent.at(-1)).toContain('Lottery opens online');
  expect(sent.at(-1)).toContain('MID 販売中');
  // Not also told as an unknown store.
  expect(await sendFeedMessages(db, uid, r, ctx, now)).toBe(0);
  // Seen again: not new, not told again.
  expect(
    await sendStoreNotices(db, await push([staff(post('2', 'Lottery opens online'))]), ctx, now),
  ).toBe(0);
  // In the area: told once, under its store, not again as the staff's card.
  sent = [];
  const near = await push([staff(post('4', 'KTA 販売中'))]);
  expect(await sendStoreNotices(db, near, ctx, now)).toBe(1);
  expect(sent.at(-1)!.split('KTA 販売中').length).toBe(2);
  expect(sent.at(-1)).not.toContain("From the board's staff");
  // In the area but within the store's quiet time: still told, as the staff's card.
  const quiet = await push([staff(post('5', 'KTA 追加'))]);
  expect(await sendStoreNotices(db, quiet, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain("From the board's staff");
  // A staff reply, an old staff post: the usual rules (here none).
  const reply = await push([
    { ...staff(post('6', 'Thanks!')), replyTo: '2' },
    staff(post('7', 'Old news', 90)),
  ]);
  expect(await sendStoreNotices(db, reply, ctx, now)).toBe(0);
  // 'starts': the staff's posts as a message of their own.
  await setPreferences(db, uid, { storeNoticeMode: 'starts' });
  const starts = await push([staff(post('8', 'Lottery results tonight'))]);
  expect(await sendStoreNotices(db, starts, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('Lottery results tonight');
  // 'off': nothing; the feed's person then gets a staff post naming no store as unknown.
  await setPreferences(db, uid, { storeNoticeMode: 'off' });
  const off = await push([staff(post('9', 'More news'))]);
  expect(await sendStoreNotices(db, off, ctx, now)).toBe(0);
  expect(await sendFeedMessages(db, uid, off, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('More news');
});

it("starts a store's quiet time only when a channel took its notice", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  const push = (posts: ReturnType<typeof post>[]) =>
    receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, now);
  await push([post('1', 'KTA 販売中')]);
  const refused = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  const r = await push([post('2', 'KTA 販売中')]);
  expect(await sendStoreNotices(db, r, { ...ctx, fetch: refused }, now)).toBe(0);
  // The next post about the same store goes out: nothing was told.
  const again = await push([post('3', 'KTA まだある')]);
  expect(await sendStoreNotices(db, again, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('KTA まだある');
});

it("keeps a post's pictures a week and sends them after its notice", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  await receivePush(
    db,
    uid,
    { source: 'myboard', chain: 'megastore', posts: [post('1', 'KTA')] },
    now,
  );
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(12).fill(0)]).toString('base64');
  const read = readPush({
    source: 'myboard',
    chain: 'megastore',
    posts: [
      {
        ...post('2', 'KTA 販売中'),
        // A picture, and a page that is no picture whatever it says (left out).
        images: [
          { url: 'https://example.com/a.jpg', data: jpeg },
          { url: 'https://example.com/b.jpg', data: Buffer.from('<html>').toString('base64') },
        ],
      },
    ],
  });
  if (typeof read === 'string') throw new Error(read);
  expect(read.posts[0]!.pictures).toHaveLength(1);
  const r = await receivePush(db, uid, read, now);
  const files: string[] = [];
  const withFiles = (async (url: string, init?: RequestInit) => {
    if (init?.body instanceof FormData)
      for (const [, v] of init.body.entries()) if (v instanceof Blob) files.push((v as File).name);
    return fakeFetch(url, init?.body instanceof FormData ? undefined : init);
  }) as typeof fetch;
  expect(await sendStoreNotices(db, r, { ...ctx, fetch: withFiles }, now)).toBe(1);
  expect(sent.at(-1)).toContain('KTA 販売中');
  expect(files).toEqual(['2-1.jpeg']);
  // Gone after a week; the post stays.
  const id = r.fresh[0]!.id;
  expect((await postImageIds(db, [id])).get(id)).toHaveLength(1);
  await dropOldImages(db, new Date(now.getTime() + 8 * 86_400_000));
  expect((await postImageIds(db, [id])).get(id)).toBeUndefined();
  expect((await recentPosts(db)).some((p) => p.id === id)).toBe(true);
});

it('sends replies at once as comments to their post, with the products its codes name', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await setPreferences(db, uid, {
    storeArea: { home: { mode: 'distance', point: { lat: 35.69, lon: 139.7 }, km: 10 } },
  });
  await newFeedToken(db, uid);
  const push = (
    posts: (ReturnType<typeof post> & { replyTo?: string })[],
    products?: { code: string; meaning: string }[],
  ) => receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts, products }, now);
  await push([post('1', 'KTA 販売中')]);
  // The feed's product list is saved as product codes.
  const r = await push(
    [post('10', 'KTA 雪(1)'), { ...post('11', 'まだ列あり *長い*'), replyTo: '10' }],
    [{ code: '雪', meaning: 'Snow set' }],
  );
  expect((await storeGlossary(db)).find((g) => g.code === '雪')).toMatchObject({
    meaning: 'Snow set',
    product: true,
  });
  const reply = r.fresh.find((p) => p.externalId === '11')!;
  expect(reply).toMatchObject({ replyTo: '10', thread: '10' });
  expect(reply.storeIds).toEqual(r.fresh.find((p) => p.externalId === '10')!.storeIds);
  expect(await sendStoreNotices(db, r, ctx, now)).toBe(1);
  const text = sent.at(-1)!;
  expect(text).toContain('*Snow set* · [post](https://example.com/10)\n> KTA 雪(1)');
  // The reply under its post, the products not repeated.
  expect(text).toContain('> KTA 雪(1)\n↳ <t:');
  expect(text).toContain(':R> · [reply](https://example.com/11)\n> まだ列あり');
  // The time of each post, shown by Discord in the reader's time zone.
  const at = Math.floor(Date.parse(r.fresh[0]!.postedAt) / 1000);
  expect(text).toContain(`<t:${at}:t> · <t:${at}:R>`);
  // The post's own text shows as written.
  expect(text).toContain('> まだ列あり \\*長い\\*');
  // Later replies come at once, also within the store's quiet time; a reply to a reply keeps the
  // thread.
  const more = await push([{ ...post('12', '完売'), replyTo: '11' }]);
  expect(more.fresh[0]).toMatchObject({ replyTo: '11', thread: '10' });
  expect(await sendStoreNotices(db, more, ctx, now)).toBe(1);
  // Its post not in the notice: the post's start, and its products.
  expect(sent.at(-1)).toContain('↳ *KTA 雪(1)* · <t:');
  expect(sent.at(-1)).toContain('*Snow set* · [reply](https://example.com/12)');
  // Replies naming no store are no "unknown store" post.
  expect(await sendFeedMessages(db, uid, more, ctx, now)).toBe(0);
  // A store's English label, for people reading English (its name being Japanese).
  const kita = (await listStores(db)).find((s) => s.sourceKey === 'kita')!;
  await saveStores(db, 'test', [
    {
      key: 'kita',
      chain: kita.chain,
      name: kita.name,
      language: 'ja',
      labels: { en: 'Megastore Kita' },
      codes: kita.codes,
      lat: kita.lat,
      lon: kita.lon,
    },
  ]);
  const later = await push([{ ...post('13', '終了'), replyTo: '10' }]);
  expect(await sendStoreNotices(db, later, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('on sale\nMegastore Kita\n↳');
});

it("tells the feed's person about unknown stores and posts maybe missed", async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  const push = (posts: ReturnType<typeof post>[], chain = 'megastore') =>
    receivePush(db, uid, { source: 'myboard', chain, posts }, now);
  await push([post('1', 'KTA 販売中')]);
  sent = [];
  // A post naming no store or place Tora knows: told, on any board; one it places: not.
  const r = await push([post('2', '▲ カードセット開始')]);
  expect(await sendFeedMessages(db, uid, r, ctx, now)).toBe(1);
  expect(sent.at(-1)).toContain('▲ カードセット開始');
  const placed = await push([post('3', 'MID 何か')]);
  expect(await sendFeedMessages(db, uid, placed, ctx, now)).toBe(0);
  // A whole page new at once (the pinned post known): maybe missed.
  const page = Array.from({ length: 12 }, (_, i) => post(`p${i}`, 'KTA 何も無し', 2));
  const turned = await push([post('1', 'KTA 販売中'), ...page]);
  expect(turned.gap).toEqual({ chain: 'megastore', posts: 12 });
  // Some overlap with the last visit: no gap.
  expect((await push([post('p0', 'x'), post('p1', 'x'), post('n1', 'KTA')])).gap).toBeNull();
});

it('tells once when the feed goes silent within the hours, and when it speaks again', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  await setPreferences(db, uid, { storeFeed: { silentMinutes: 10, from: '08:00', to: '23:00' } });
  await receivePush(db, uid, { source: 'myboard', posts: [] }, now);
  const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  sent = [];
  expect(await checkFeeds(db, ctx, later(5))).toBe(0);
  // A stored 10 (a choice since dropped) reads as the shortest, 15.
  expect(await checkFeeds(db, ctx, later(11))).toBe(0);
  expect(await checkFeeds(db, ctx, later(16))).toBe(1);
  expect(await checkFeeds(db, ctx, later(30))).toBe(0);
  const back = await receivePush(db, uid, { source: 'myboard', posts: [] }, later(31));
  expect(back.resumed).toBe(true);
  expect(await sendFeedMessages(db, uid, back, ctx, later(31))).toBe(1);
  // Silent outside the hours (12:00 + 11 h = 23:00): not told.
  expect(await checkFeeds(db, ctx, later(31 + 11 * 60))).toBe(0);
});

it('counts silence from the server start after a night off, and reminds while it lasts', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  await setPreferences(db, uid, { storeFeed: { silentMinutes: 15, from: '08:00', to: '23:00' } });
  // The feed's last push the night before; the server starts at 09:00.
  const night = new Date('2026-10-21T22:30:00+09:00');
  await receivePush(db, uid, { source: 'myboard', posts: [] }, night);
  const startedAt = new Date('2026-10-22T09:00:00+09:00');
  const at = (time: string) => new Date(`2026-10-22T${time}:00+09:00`);
  sent = [];
  expect(await checkFeeds(db, ctx, at('09:14'), { startedAt })).toBe(0);
  expect(await checkFeeds(db, ctx, at('09:16'), { startedAt })).toBe(1);
  expect(sent.at(-1)).toContain('since the server started at 10-22 09:00 (16 min');
  expect(sent.at(-1)).toContain('its last push: 10-21 22:30');
  // Still silent: again every 2 hours.
  expect(await checkFeeds(db, ctx, at('10:30'), { startedAt })).toBe(0);
  expect(await checkFeeds(db, ctx, at('11:12'), { startedAt })).toBe(0);
  expect(await checkFeeds(db, ctx, at('11:17'), { startedAt })).toBe(1);
  expect(sent.at(-1)).toContain('still silent: nothing since 10-22 09:00 (2 h)');
  // A push clears it.
  await receivePush(db, uid, { source: 'myboard', posts: [] }, at('11:20'));
  expect(await checkFeeds(db, ctx, at('11:25'), { startedAt })).toBe(0);
});

it('lets feeds rest outside the tracking hours, and counts silence from the start', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  await setPreferences(db, uid, { storeFeed: { silentMinutes: 15, from: '00:00', to: '23:59' } });
  await saveTrackingHours(db, { from: '09:00', to: '21:00', minDelay: 0, maxDelay: 0 });
  const at = (day: string, time: string) => new Date(`2026-10-${day}T${time}:00+09:00`);
  // Its last push before the stop; nothing through the night.
  await receivePush(db, uid, { source: 'myboard', posts: [] }, at('21', '20:58'));
  sent = [];
  expect(await checkFeeds(db, ctx, at('22', '03:00'))).toBe(0);
  expect(await feedTracking(db, at('22', '03:00'))).toEqual({
    on: false,
    until: null,
    resumeAt: '2026-10-22T09:00:00.000+09:00',
  });
  // After the start: silent only once the limit passed since the start, and said so.
  expect(await checkFeeds(db, ctx, at('22', '09:14'))).toBe(0);
  expect(await checkFeeds(db, ctx, at('22', '09:16'))).toBe(1);
  expect(sent.at(-1)).toContain('since tracking started at 10-22 09:00 (16 min');
  // An admin's hour at night: tracked once, then rest again.
  expect(await trackNow(db, 'hour', at('22', '12:00'))).toBeNull();
  const override = await trackNow(db, 'hour', at('22', '22:00'));
  expect(override?.until).toBe('2026-10-22T23:00:00.000+09:00');
  expect((await feedTracking(db, at('22', '22:30'))).on).toBe(true);
  expect((await feedTracking(db, at('22', '23:00'))).on).toBe(false);
  expect((await feedTracking(db, at('23', '22:30'))).on).toBe(false);
  await saveTrackingHours(db, null);
  expect((await feedTracking(db, at('23', '03:00'))).on).toBe(true);
});

it('adds and removes stores by hand, never a plug-in one', async () => {
  const added = await addStore(db, {
    chain: 'place',
    name: '木場',
    codes: [],
    lat: 35.67,
    lon: 139.81,
  });
  expect((await listStores(db)).some((s) => s.id === added.id)).toBe(true);
  const [plugin] = (await listStores(db)).filter((s) => s.source === 'test');
  expect(await removeStore(db, plugin!.id)).toBeNull();
  expect(await removeStore(db, added.id)).toBe(added.name);
});

it('keeps each board apart: a board giving no posts while the feed runs is told once', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  await setPreferences(db, uid, { storeFeed: { silentMinutes: 15, from: '00:00', to: '23:59' } });
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const visit = (board: string, posts: ReturnType<typeof post>[], minutes: number) =>
    receivePush(db, uid, { source: 'myboard', board, chain: board, posts }, at(minutes));
  await visit('megastore', [post('y1', 'KTA')], 0);
  await visit('arcade', [post('b1', '駅前')], 1);
  expect(Object.keys((await feedStatus(db, uid))!.boards).sort()).toEqual(['arcade', 'megastore']);
  // From then on アーケード reads nothing (an access check page) while メガストア goes on.
  for (let m = 3; m <= 60; m += 3) {
    await visit('megastore', [post('y1', 'KTA')], m);
    await visit('arcade', [], m + 1);
  }
  sent = [];
  // Two boards read in turn: each may give nothing for 15 minutes x 2 boards x 2.
  expect(await checkFeeds(db, ctx, at(61))).toBe(0);
  await visit('megastore', [post('y1', 'KTA')], 63);
  expect(await checkFeeds(db, ctx, at(63))).toBe(1);
  expect(sent.at(-1)).toContain('arcade');
  expect(await checkFeeds(db, ctx, at(65))).toBe(0);
  const back = await visit('arcade', [post('b2', '駅前', -65)], 66);
  expect(back.boardBack).toBe('arcade');
  // The board back (feed status) and its post naming no store Tora knows: two kinds, two notices.
  expect(await sendFeedMessages(db, uid, back, ctx, at(66))).toBe(2);
});

it('counts every board visited lately, with one tab per board naming only its own', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  await setPreferences(db, uid, { storeFeed: { silentMinutes: 15, from: '00:00', to: '23:59' } });
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const visit = (board: string, posts: ReturnType<typeof post>[], minutes: number) =>
    receivePush(
      db,
      uid,
      { source: 'myboard', board, chain: board, watching: [board], posts },
      at(minutes),
    );
  // Three tabs, one board each, a page every 4 minutes in turn; arcade gives nothing after its first.
  await visit('arcade', [post('b1', '駅前')], 0);
  for (let m = 4; m <= 88; m += 12) {
    await visit('megastore', [post('y1', 'KTA')], m);
    await visit('shop', [post('s1', 'KTA')], m + 4);
    await visit('arcade', [], m + 8);
  }
  sent = [];
  // 3 boards: 15 x 3 x 2 = 90 minutes (counting the last push's board alone: 30, told at 31).
  expect(await checkFeeds(db, ctx, at(89))).toBe(0);
  await visit('megastore', [post('y1', 'KTA')], 92);
  expect(await checkFeeds(db, ctx, at(92))).toBe(1);
  expect(sent.at(-1)).toContain('arcade');
});

describe('the wait a push announces (its next visit)', () => {
  // The push's next visit is checked against the clock (at most 6 h ahead): pinned to the test's.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const visit = (posts: ReturnType<typeof post>[], minutes: number, nextIn: number | null) =>
    receivePush(
      db,
      uid,
      {
        source: 'myboard',
        board: 'arcade',
        chain: 'arcade',
        posts,
        next: nextIn === null ? null : { board: 'arcade', at: at(minutes + nextIn).toISOString() },
      },
      at(minutes),
    );
  beforeEach(async () => {
    await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
    await newFeedToken(db, uid);
    await setPreferences(db, uid, { storeFeed: { silentMinutes: 15, from: '00:00', to: '23:59' } });
  });

  it('is no silence for the feed or its board until the visit, then counts from it', async () => {
    // A blocked board's retry in 3 hours.
    await visit([post('b1', '駅前')], 0, 180);
    sent = [];
    expect(await checkFeeds(db, ctx, at(30))).toBe(0);
    expect(await checkFeeds(db, ctx, at(170))).toBe(0);
    expect(await checkFeeds(db, ctx, at(194))).toBe(0);
    expect(sent).toEqual([]);
    // Past the visit by more than the limit: silent as usual, since the last push.
    expect(await checkFeeds(db, ctx, at(196))).toBe(1);
    expect(sent.at(-1)).toContain('(196 min)');
    // It says when the visit was due, so a missed visit and a planned wait read apart.
    expect(sent.at(-1)).toContain(
      `Its next visit was due at ${toLocalIso(at(180)).slice(5, 16).replace('T', ' ')}.`,
    );
  });

  it('counts a next visit already past as no wait', async () => {
    await visit([post('b1', '駅前')], 0, -60);
    sent = [];
    expect(await checkFeeds(db, ctx, at(14))).toBe(0);
    expect(await checkFeeds(db, ctx, at(16))).toBe(1);
  });

  // Any board of the feed, with its next visit in `nextIn` minutes.
  const page = (
    board: string,
    posts: ReturnType<typeof post>[],
    minutes: number,
    nextIn: number,
    watching?: string[],
  ) =>
    receivePush(
      db,
      uid,
      {
        source: 'myboard',
        board,
        chain: board,
        posts,
        ...(watching ? { watching } : {}),
        next: { board: null, at: at(minutes + nextIn).toISOString() },
      },
      at(minutes),
    );

  it("keeps an earlier blocked wait off every board's silence after the next push", async () => {
    await page('y', [post('y1', '駅前')], 0, 4);
    // x's page shows nothing, the site refusing: its next try in 3 hours.
    await page('x', [], 4, 180);
    // Back: x shows its posts (held), the next page in 4 minutes.
    await page('x', [post('x1', 'KTA')], 184, 4);
    sent = [];
    // y last gave posts at 0: 190 minutes, less the 180 waited and the 4 announced: no silence.
    expect(await checkFeeds(db, ctx, at(186))).toBe(0);
    const state = (await storesState(db, uid, at(186).getTime())).status!;
    const y = state.watched.find((b) => b.key === 'y')!;
    expect(y.waits).toEqual([[toLocalIso(at(4)), 180 * 60_000]]);
    // Only x read from then on. Two boards: y is told past 15 x 2 x 2 = 60 minutes of its own
    // silence (the 4 before the block and the time since).
    for (let m = 188; m <= 240; m += 4) await page('x', [post('x1', 'KTA')], m, 4);
    expect(await checkFeeds(db, ctx, at(240))).toBe(0);
    expect(await checkFeeds(db, ctx, at(246))).toBe(1);
    expect(sent.at(-1)).toContain('the y board');
    // x gave posts: its kept wait is gone; y gives posts: so is its own.
    const after = await feedStatus(db, uid);
    expect(after!.boards.x?.waits).toEqual([]);
    await page('y', [post('y1', '駅前')], 248, 4);
    expect((await feedStatus(db, uid))!.boards.y).toMatchObject({ waits: [], next: null });
  });

  it('keeps the step waits of a refusing board off the other board', async () => {
    await page('b', [post('b1', '駅前')], 0, 3);
    // a shows the access check: steps of 15, 30 and 60 minutes, each before any board.
    await page('a', [], 3, 15);
    await page('a', [], 18, 30);
    await page('a', [], 48, 60);
    await page('a', [post('a1', 'KTA')], 108, 4);
    sent = [];
    // b: 110 minutes since its posts, less the 15, 30 and 60 kept (the 15-minute step too, at a
    // limit of 15) and the 2 of the last wait: 3, under 60.
    expect(await checkFeeds(db, ctx, at(110))).toBe(0);
    expect(sent).toEqual([]);
    expect((await feedStatus(db, uid))!.boards.b?.waits).toHaveLength(3);
  });

  it('tells a board whose every page is empty within the cap and its limit', async () => {
    await page('x', [post('x1', 'KTA')], 0, 4);
    // Stuck on an access check: steps of 15, 30 and 60 minutes, then blocks of 4 hours, all
    // announced. One board: 15 x 1 x 2 = 30 minutes past the 480 the cap takes off.
    await page('x', [], 4, 15);
    await page('x', [], 19, 30);
    await page('x', [], 49, 60);
    await page('x', [], 109, 240);
    await page('x', [], 349, 240);
    sent = [];
    expect(await checkFeeds(db, ctx, at(508))).toBe(0);
    expect(await checkFeeds(db, ctx, at(512))).toBe(1);
    // The feed itself pushes as it announced: only the board's line.
    expect(sent).toHaveLength(1);
    expect(sent.at(-1)).toContain('the x board');
  });

  it('tells every board of a site whose pages are all empty', async () => {
    await page('a', [post('a1', 'KTA')], 0, 4);
    await page('b', [post('b1', 'KTA')], 4, 4);
    await page('c', [post('c1', 'KTA')], 8, 2);
    // The site changed: every page empty from 10, the tracker stepping, then blocking.
    await page('a', [], 10, 15);
    await page('b', [], 25, 30);
    await page('c', [], 55, 60);
    await page('a', [], 115, 240);
    await page('b', [], 355, 240);
    sent = [];
    // Three boards: 90 minutes past the cap's 480. a at 570: 570 - 480 = 90, exactly the limit.
    expect(await checkFeeds(db, ctx, at(570))).toBe(0);
    expect(await checkFeeds(db, ctx, at(584))).toBe(3);
    expect(sent).toHaveLength(1);
  });

  it('does not tell a board that gave posts after the check read the feed', async () => {
    await page('y', [post('y1', '駅前')], 0, 4);
    for (let m = 4; m <= 64; m += 4) await page('x', [post('x1', 'KTA')], m, 4);
    const [user] = await db.select().from(users).where(eq(users.id, uid));
    const [stale] = await db.select().from(feedTokens).where(eq(feedTokens.userId, uid));
    expect((await storesState(db, uid, at(66).getTime())).status?.count).toBe(2);
    // y gives posts between the check's read and its write.
    await page('y', [post('y1', '駅前')], 66, 4);
    sent = [];
    expect(await checkBoards(db, ctx, user!, stale!, 15, at(66), 0)).toBe(0);
    expect(sent).toEqual([]);
    expect((await feedStatus(db, uid))!.boards.y?.alertedAt).toBeNull();
    // The feed as read: y silent 64 minutes (2 boards: 60), so it was quiet then.
    expect(stale!.boards?.y?.readAt).toBe(toLocalIso(at(0)));
  });

  it('tells a dead board among seven tabs, each push announcing its next page in 18 minutes', async () => {
    const tabs = ['t1', 't2', 't3', 't4', 't5', 't6'];
    await page('d', [post('d1', '駅前')], 0, 18, ['d']);
    // d's tab is gone; the other six take turns, each page with posts, 3 minutes apart.
    for (let m = 3, i = 0; m <= 228; m += 3, i++) {
      const tab = tabs[i % tabs.length]!;
      await page(tab, [post(`${tab}-1`, 'KTA')], m, 18, [tab]);
    }
    sent = [];
    // Seven boards: 15 x 7 x 2 = 210 minutes of d's silence; the pages with posts are no wait.
    expect((await storesState(db, uid, at(228).getTime())).status?.count).toBe(7);
    expect(await checkFeeds(db, ctx, at(200))).toBe(0);
    expect(await checkFeeds(db, ctx, at(228))).toBe(1);
    expect(sent.at(-1)).toContain('the d board');
  });

  it('counts the boards read before a long block as watched, with one tab per board', async () => {
    // Three tabs, one board each; c gave posts an hour ago, then pages without (a slow board).
    await page('c', [post('c1', '駅前')], -60, 4, ['c']);
    for (let m = -56; m <= -20; m += 12) {
      await page('a', [post('a1', 'KTA')], m, 4, ['a']);
      await page('b', [post('b1', 'KTA')], m + 4, 4, ['b']);
      await page('c', [], m + 8, 4, ['c']);
    }
    // Refused (a page without posts): every board waits 7 hours; then a's tab reads again.
    await page('a', [], 0, 420, ['a']);
    await page('a', [post('a1', 'KTA')], 421, 4, ['a']);
    sent = [];
    // c: 63 minutes of its own silence (483 since its posts, less the 420). Its visit and b's, 7 hours ago, come before the block:
    // 3 boards still watched (90 minutes), not 1 (30).
    expect((await storesState(db, uid, at(423).getTime())).status?.count).toBe(3);
    expect(await checkFeeds(db, ctx, at(423))).toBe(0);
    expect(sent).toEqual([]);
  });

  it('still tells a board visited without posts, the feed sending on time', async () => {
    await visit([post('b1', '駅前')], 0, 3);
    for (let m = 3; m <= 33; m += 3) await visit([], m, 3);
    sent = [];
    // One board: 15 x 1 x 2 = 30 minutes.
    expect(await checkFeeds(db, ctx, at(30))).toBe(0);
    expect(await checkFeeds(db, ctx, at(35))).toBe(1);
    expect(sent.at(-1)).toContain('arcade');
  });
});

it('says when the feed connects, with the boards it tracks, and when the list changes', async () => {
  await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
  await newFeedToken(db, uid);
  const push = (watching: string[], minutes = 0) =>
    receivePush(
      db,
      uid,
      { source: 'myboard', board: 'megastore', watching, posts: [] },
      new Date(now.getTime() + minutes * 60_000),
    );
  sent = [];
  const first = await push(['megastore', 'arcade']);
  expect(first.connected).toEqual({ source: 'myboard', boards: ['megastore', 'arcade'] });
  await sendFeedMessages(db, uid, first, ctx, now);
  expect(sent.at(-1)).toContain('megastore, arcade');
  expect((await push(['megastore', 'arcade'], 1)).connected).toBeNull();
  expect((await push(['megastore'], 2)).connected?.boards).toEqual(['megastore']);
  // The feed (re)started (a new tab, a new version): told again, same boards.
  const hello = await receivePush(
    db,
    uid,
    { source: 'myboard', board: 'megastore', watching: ['megastore'], hello: true, posts: [] },
    new Date(now.getTime() + 3 * 60_000),
  );
  expect(hello.connected?.boards).toEqual(['megastore']);
});

it("keeps the plug-ins' other codes and the admins' apart", async () => {
  await saveGlossary(db, 'test', [{ code: '□', meaning: 'none' }]);
  await addGlossary(db, { code: '■', meaning: 'a product' });
  await addGlossary(db, { code: '■', meaning: 'another product' });
  expect(await storeGlossary(db)).toEqual([
    { code: '□', meaning: 'none', byHand: false },
    { code: '■', meaning: 'another product', byHand: true },
  ]);
  await removeGlossary(db, '■');
  expect((await storeGlossary(db)).map((e) => e.code)).toEqual(['□']);
  // A plug-in's code an admin turned off: left out, listed with `withHidden`, back on.
  await hideGlossary(db, '□', true);
  expect(await storeGlossary(db)).toEqual([]);
  expect(await storeGlossary(db, true)).toEqual([
    { code: '□', meaning: 'none', byHand: false, hidden: true },
  ]);
  await hideGlossary(db, '□', false);
  expect((await storeGlossary(db)).map((e) => e.code)).toEqual(['□']);
});

it('drops posts older than a month', async () => {
  await newFeedToken(db, uid);
  await receivePush(
    db,
    uid,
    { source: 'myboard', posts: [post('old', 'x', 40 * 24 * 60), post('new', 'y')] },
    now,
  );
  expect(await pruneStorePosts(db, now)).toBe(1);
  expect((await recentPosts(db)).map((p) => p.externalId)).toEqual(['new']);
});

it('sends back the boards chosen in the app, among those the feed can read', async () => {
  await newFeedToken(db, uid);
  expect(await boardsToWatch(db, uid)).toBeNull();
  await receivePush(
    db,
    uid,
    { source: 'myboard', board: 'a', offered: ['a', 'b', 'c'], posts: [] },
    now,
  );
  await setPreferences(db, uid, { storeFeed: { boards: ['b', 'z'] } });
  expect(await boardsToWatch(db, uid)).toEqual(['b']);
});

it('takes what the feed says it saw: posts on the page and a page turned over', async () => {
  await newFeedToken(db, uid);
  await receivePush(
    db,
    uid,
    { source: 'myboard', board: 'b', chain: 'megastore', posts: [post('1', 'x')] },
    now,
  );
  // Only new posts sent (none), but the page showed 20: the board gave posts.
  await receivePush(
    db,
    uid,
    { source: 'myboard', board: 'b', chain: 'megastore', seen: 20, posts: [] },
    now,
  );
  expect((await feedStatus(db, uid))!.boards.b).toMatchObject({ posts: 20 });
  const turned = await receivePush(
    db,
    uid,
    {
      source: 'myboard',
      board: 'b',
      chain: 'megastore',
      seen: 20,
      gap: true,
      posts: [post('2', 'y')],
    },
    now,
  );
  expect(turned.gap).toEqual({ chain: 'megastore', posts: 1 });
});

it("lists lottery posts by their words, with each person's marks", async () => {
  await newFeedToken(db, uid);
  const posts = [
    post('l1', 'MID raffle today', 3),
    post('l2', 'nothing', 2),
    post('l3', '50%_raffle', 1),
  ];
  await receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, now);
  const ids = (r: { posts: { externalId: string }[] }) => r.posts.map((p) => p.externalId);
  const words = ['raffle'];
  expect(ids(await postsPage(db, { offset: 0, limit: 10, words }))).toEqual(['l3', 'l1']);
  // LIKE's own characters in a word are plain text.
  expect(ids(await postsPage(db, { offset: 0, limit: 10, words: ['%_r'] }))).toEqual(['l3']);
  expect(ids(await postsPage(db, { offset: 0, limit: 10, words: [] }))).toEqual([]);
  // A lottery's own posts: no replies, none only mentioning one.
  await receivePush(
    db,
    uid,
    {
      source: 'myboard',
      chain: 'megastore',
      posts: [
        { ...post('l4', 'raffle too', 0), replyTo: 'l1' },
        post('l5', 'only the raffle queue', 0),
        post('l6', 'raffle？', 0),
      ],
    },
    now,
  );
  expect(ids(await postsPage(db, { offset: 0, limit: 10, words })).toSorted()).toEqual([
    'l1',
    'l3',
    'l4',
    'l5',
    'l6',
  ]);
  expect(
    ids(
      await postsPage(db, {
        offset: 0,
        limit: 10,
        words,
        notWords: ['raffle queue', '?'],
        replies: false,
      }),
    ),
  ).toEqual(['l3', 'l1']);
  const [l1] = (await postsPage(db, { offset: 0, limit: 10, words: ['MID'] })).posts;
  await setLotteryMark(db, uid, l1!.id, 'hidden');
  await setLotteryMark(db, uid, 'no-such-post', 'applied');
  expect([...(await lotteryMarksOf(db, uid))]).toEqual([[l1!.id, 'hidden']]);
  expect(
    ids(
      await postsPage(db, {
        offset: 0,
        limit: 10,
        words,
        notIds: [l1!.id],
        replies: false,
        notWords: ['queue', '?'],
      }),
    ),
  ).toEqual(['l3']);
  await setLotteryMark(db, uid, l1!.id, 'applied');
  expect([...(await lotteryMarksOf(db, uid))]).toEqual([[l1!.id, 'applied']]);
  await setLotteryMark(db, uid, l1!.id, null);
  expect((await lotteryMarksOf(db, uid)).size).toBe(0);
});

it('pages the posts, newest first, all or those of some stores', async () => {
  await newFeedToken(db, uid);
  const [chuo] = await listStores(db);
  const posts = Array.from({ length: 5 }, (_, i) =>
    post(`p${i}`, i % 2 ? 'MID 販売' : '何も', 10 - i),
  );
  await receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, now);
  const first = await postsPage(db, { offset: 0, limit: 2 });
  expect([first.posts.map((p) => p.externalId), first.more]).toEqual([['p4', 'p3'], true]);
  const last = await postsPage(db, { offset: 4, limit: 2 });
  expect([last.posts.map((p) => p.externalId), last.more]).toEqual([['p0'], false]);
  // After the last one shown: right even when a post left the list meanwhile.
  const [, shown] = first.posts;
  const after = await postsPage(db, {
    offset: 0,
    limit: 2,
    before: shown!,
    notIds: [first.posts[0]!.id],
  });
  expect(after.posts.map((p) => p.externalId)).toEqual(['p2', 'p1']);
  const mine = await postsPage(db, { offset: 0, limit: 10, storeIds: [chuo!.id] });
  expect(mine.posts.map((p) => p.externalId)).toEqual(['p3', 'p1']);
  const named = await postsPage(db, { offset: 0, limit: 10, named: true });
  expect(named.posts.map((p) => p.externalId)).toEqual(['p3', 'p1']);
  const unnamed = await postsPage(db, { offset: 0, limit: 10, named: false });
  expect(unnamed.posts.map((p) => p.externalId)).toEqual(['p4', 'p2', 'p0']);
  const since = toLocalIso(new Date(now.getTime() - 8 * 60_000));
  const recent = await postsPage(db, { offset: 0, limit: 10, since });
  expect(recent.posts.map((p) => p.externalId)).toEqual(['p4', 'p3', 'p2']);
  const board = await postsPage(db, { offset: 0, limit: 10, chain: 'megastore' });
  expect(board.posts).toHaveLength(5);
  expect((await postsPage(db, { offset: 0, limit: 10, chain: null })).posts).toEqual([]);
});

describe('store notice choices (S29)', () => {
  const area = { home: { mode: 'distance' as const, point: { lat: 35.69, lon: 139.7 }, km: 10 } };
  const words = [
    { code: 'started', meaning: 'x', saleStart: true },
    { code: 'not started yet', meaning: 'x', notSaleStart: true },
    { code: 'raffle', meaning: 'x', lottery: true },
    { code: 'apply', meaning: 'x', lotteryCue: true },
  ];
  const by = (id: string, text: string, author: string, minutesAgo = 1, replyTo?: string) => ({
    ...post(id, text, minutesAgo),
    author,
    ...(replyTo ? { replyTo } : {}),
  });
  const push = (posts: (ReturnType<typeof by> & { official?: boolean })[], at = now) =>
    receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts }, at);
  const start = async (mode?: 'all' | 'starts' | 'off') => {
    await addDiscordChannel(db, uid, HOOK, SECRET, fakeFetch);
    await setPreferences(db, uid, { storeArea: area, ...(mode ? { storeNoticeMode: mode } : {}) });
    await saveGlossary(db, 'test', words);
    await newFeedToken(db, uid);
    await push([by('0', 'first page', 'x', 300)], new Date(now.getTime() - 1000));
  };
  const send = async (
    posts: (ReturnType<typeof by> & { official?: boolean })[],
    at = now,
    c = ctx,
  ) => sendStoreNotices(db, await push(posts, at), c, at);

  it("'all' explicitly is the same as no choice, message for message", async () => {
    const run = async (mode?: 'all') => {
      const dir = await mkdtemp(join(tmpdir(), 'tora-all-'));
      db = createDb({ url: `file:${join(dir, 'test.db')}` });
      await migrateDb(db);
      const creds = { passwordHash: 'x', totpSecretEnc: 'y', backupCodeHashes: [] };
      uid = (await createUser(db, 'a', creds)).user.id;
      await saveStores(db, 'test', [
        {
          key: 'kita',
          chain: 'megastore',
          name: 'メガストアKita',
          codes: ['KTA'],
          region: '東京都',
          lat: 35.699,
          lon: 139.774,
        },
      ]);
      await start(mode);
      sent = [];
      await send([by('1', 'KTA started', 'a'), by('2', 'KTA more', 'b')]);
      await send([by('3', 'still a line', 'c', 1, '1')]);
      await send([by('4', 'KTA later', 'd')]);
      await rm(dir, { recursive: true, force: true });
      return sent;
    };
    const unset = await run();
    expect(unset.length).toBe(2);
    expect(await run('all')).toEqual(unset);
  });

  it("'all' does not read the new word kinds as codes around products", async () => {
    await start();
    await saveGlossary(db, 'test', [{ code: '開けた', meaning: 'x', saleStart: true }]);
    await saveGlossary(db, 'feed:myboard', [{ code: '雪', meaning: 'Snow set', product: true }]);
    await send([by('1', 'KTA 雪開けた', 'a')]);
    // The word stays an ordinary word: a short code in that run is not taken for a product.
    expect(sent.at(-1)).not.toContain('Snow set');
  });

  it("'off' sends no store notices", async () => {
    await start('off');
    expect(await send([by('1', 'KTA started', 'a')])).toBe(0);
    expect(sent).toEqual([]);
  });

  it("'starts' sends for a start word, also in a reply, and not for other posts", async () => {
    await start('starts');
    expect(await send([by('1', 'KTA line forming', 'a')])).toBe(0);
    expect(await send([by('2', 'KTA not started yet', 'b')])).toBe(0);
    expect(await send([by('3', 'MID started', 'b')])).toBe(0); // out of the area
    expect(await send([by('4', 'it started', 'c', 1, '1')])).toBe(1);
    expect(sent.at(-1)).toContain('it started');
  });

  it("'starts' takes a start word 2h20 old on a board 30 minutes behind", async () => {
    await start('starts');
    expect(await send([by('1', 'KTA started', 'a', 140)])).toBe(0);
    const lagged = await receivePush(
      db,
      uid,
      {
        source: 'myboard',
        chain: 'megastore',
        lagMinutes: 30,
        posts: [by('2', 'KTA started now', 'b', 140)],
      },
      now,
    );
    expect(await sendStoreNotices(db, lagged, ctx, now)).toBe(1);
    expect(sent.at(-1)).toContain('KTA started now');
  });

  it("'starts' tells a staff start word once, the staff's other posts apart", async () => {
    await start('starts');
    sent = [];
    expect(
      await send([
        { ...by('1', 'KTA started', 'admin'), official: true },
        { ...by('2', 'MID started', 'admin'), official: true },
      ]),
    ).toBe(2);
    expect(sent.join('\n').split('KTA started').length).toBe(2);
    expect(sent.at(-1)).toContain("From the board's staff");
    expect(sent.at(-1)).toContain('MID started');
  });

  it("'starts' sends one short notice for ten people saying so, no thread, no pictures", async () => {
    await start('starts');
    const bodies: unknown[] = [];
    const counted = (async (u: string, init?: RequestInit) => {
      bodies.push(init?.body);
      return fakeFetch(u, init);
    }) as typeof fetch;
    const ten = Array.from({ length: 10 }, (_, i) => ({
      ...by(`t${i}`, `KTA started ${i}\nsecond line`, `p${i}`),
      pictures: [{ bytes: Buffer.from('x'), contentType: 'image/png', url: 'https://x.test/1' }],
    }));
    expect(await send(ten, now, { ...ctx, fetch: counted })).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(typeof bodies[0]).toBe('string'); // no files
    expect(sent.at(-1)).toContain('KTA started');
    expect(sent.at(-1)).not.toContain('second line');
    expect(sent.at(-1)).not.toContain('example.com');
    // Still quiet for that store.
    expect(await send([by('after', 'KTA started again', 'q')])).toBe(0);
  });

  it("'starts' sends a burst: 3 different people within 15 minutes, from stored posts", async () => {
    await start('starts');
    expect(await send([by('1', 'KTA hm', 'a', 14)])).toBe(0);
    expect(await send([by('2', 'KTA hm', 'a', 5)])).toBe(0);
    expect(await send([by('3', 'KTA hm', 'b', 4)])).toBe(0);
    expect(await send([by('4', 'KTA hm', 'c', 1)])).toBe(1);
    expect(sent.at(-1)).toContain('3 people in 15 minutes');
  });

  it("'starts' sends again after a failed send, with the next post about the store", async () => {
    await start('starts');
    const refused = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    expect(await send([by('1', 'KTA started', 'a')], now, { ...ctx, fetch: refused })).toBe(0);
    expect(await send([by('2', 'KTA hm', 'b')])).toBe(1);
    expect(sent.at(-1)).toContain('KTA started');
  });

  it("'starts' never fires on a confirmed lottery's thread, nor counts it in a burst", async () => {
    await start('starts');
    expect(await send([by('l', 'KTA raffle, apply', 'a')])).toBe(0);
    expect(await send([by('l2', 'it started', 'b', 1, 'l')])).toBe(0);
    expect(await send([by('l3', 'yes', 'c', 1, 'l2')])).toBe(0);
    // Three lottery people and two others are not three others.
    expect(await send([by('n1', 'KTA hm', 'd')])).toBe(0);
    expect(await send([by('n2', 'KTA hm', 'e')])).toBe(0);
    expect(await send([by('n3', 'KTA hm', 'f')])).toBe(1);
  });

  it("is per person: another person's choice and area stay theirs", async () => {
    await start('starts');
    const creds = { passwordHash: 'x', totpSecretEnc: 'y', backupCodeHashes: [] };
    const other = (await createUser(db, 'b', creds)).user.id;
    await addDiscordChannel(db, other, 'https://discord.com/api/webhooks/2/def', SECRET, fakeFetch);
    await setPreferences(db, other, { storeArea: area });
    // A post with no start word: only the person with no choice, on everything.
    expect(await send([by('1', 'KTA hm', 'a')])).toBe(1);
    await setPreferences(db, other, { storeArea: { home: { mode: 'stores', storeIds: [] } } });
    // Out of the other's area now: only the person on 'starts'.
    expect(await send([by('2', 'KTA started', 'b')])).toBe(1);
  });

  it("'starts' keeps a reply's products from a first post of an earlier push", async () => {
    await start('starts');
    await saveGlossary(db, 'feed:myboard', [
      { code: 'X1', meaning: 'Snow set', product: true, byHand: true } as never,
    ]);
    await push([by('f', 'KTA X1', 'a')]);
    const refused = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    // The reply's notice fails, so it goes with a later push whose own threads do not name it.
    expect(await send([by('r', 'it started', 'b', 1, 'f')], now, { ...ctx, fetch: refused })).toBe(
      0,
    );
    expect(await send([by('n', 'KTA hm', 'c')])).toBe(1);
    expect(sent.at(-1)).toContain('it started');
    expect(sent.at(-1)).toContain('Snow set');
  });

  it("'starts' sends a start word that came in late, at its real time, on a later push", async () => {
    await start('starts');
    const r = await push([by('late', 'KTA started', 'a', 90)]);
    expect(r.fresh).toHaveLength(1);
    expect(await sendStoreNotices(db, r, ctx, now)).toBe(1);
    const moment = Math.floor(
      Date.parse(new Date(now.getTime() - 90 * 60_000).toISOString()) / 1000,
    );
    expect(sent.at(-1)).toContain(`<t:${moment}:t>`);
  });

  it("'all' and a first push still ignore a late post", async () => {
    await start('all');
    expect(await send([by('late', 'KTA started', 'a', 90)])).toBe(0);
    await saveGlossary(db, 'x', []);
    const first = await receivePush(
      db,
      uid,
      { source: 'other', chain: 'megastore', posts: [by('z', 'KTA started', 'a', 90)] },
      now,
    );
    expect(first.first).toBe(true);
    await setPreferences(db, uid, { storeNoticeMode: 'starts' });
    expect(await sendStoreNotices(db, first, ctx, now)).toBe(0);
  });

  it('sends the example to the person only, and says how many channels took it', async () => {
    await start('off');
    const [me] = await db.select().from(users).where(eq(users.id, uid));
    expect(await sendStartsExample(db, me!, ctx)).toBe(1);
    expect(sent.at(-1)).toContain('a test');
  });

  it('reads the newest feed across accounts, its time only, for an account with none', async () => {
    expect((await trackerState(db)).feed).toBeNull();
    await newFeedToken(db, uid);
    expect((await trackerState(db)).feed).toBeNull(); // a token that never sent
    await receivePush(db, uid, { source: 'myboard', chain: 'megastore', posts: [] }, now);
    const creds = { passwordHash: 'x', totpSecretEnc: 'y', backupCodeHashes: [] };
    const other = (await createUser(db, 'b', creds)).user.id;
    await newFeedToken(db, other);
    const older = new Date(now.getTime() - 3600_000);
    await receivePush(db, other, { source: 'myboard', chain: 'megastore', posts: [] }, older);
    expect((await trackerState(db)).feed).toEqual({ at: toLocalIso(now) });
  });

  it('finds a confirmed lottery from a reply whose first post is older than the list', async () => {
    await start();
    await push([by('l', 'KTA raffle, apply', 'a', 3000)]);
    const reply = await push([by('l2', 'I applied', 'b', 1, 'l')]);
    const plain = await push([by('n', 'KTA hm', 'c')]);
    const gone = await push([by('g', 'hello', 'd', 1, 'nobody')]);
    const posts = [...reply.fresh, ...plain.fresh, ...gone.fresh];
    const ids = await confirmedLotteryPosts(db, posts, await storeGlossary(db));
    expect(ids).toEqual(new Set([reply.fresh[0]!.id]));
    await saveGlossary(db, 'test', []);
    expect((await confirmedLotteryPosts(db, posts, await storeGlossary(db))).size).toBe(0);
  });

  it('replays what would be sent, the same as sending, and changes nothing', async () => {
    await start('starts');
    const later = (m: number) => new Date(now.getTime() + m * 60_000);
    const at = (m: number) => later(m).toISOString();
    const steps: [ReturnType<typeof by>[], Date][] = [
      [[by('1', 'KTA hm', 'a')], now],
      [[by('2', 'KTA started', 'b')], now],
      [[by('3', 'KTA started', 'c')], now],
      [[{ ...by('r', 'KTA raffle, apply', 'd'), postedAt: at(40) }], later(40)],
      [[{ ...by('4', 'KTA started', 'e'), postedAt: at(70) }], later(71)],
      [[{ ...by('5', 'it went', 'f', 1, '4'), postedAt: at(72) }], later(72)],
    ];
    let live = 0;
    for (const [posts, when] of steps) live += await send(posts, when);
    const before = {
      posts: await db.select().from(storePosts),
      user: await db.select().from(users),
      notices: await db.select().from(storeNotices),
    };
    sent = [];
    const day = localDate(now);
    const r = await replayNotices(db, { username: 'a', from: day, to: day });
    const totals = replayTotals(r);
    expect(live).toBe(2);
    expect(totals.starts).toBe(live);
    expect(totals.off).toBe(0);
    expect(totals.all).toBeGreaterThan(totals.starts);
    expect(r.starts.map((s) => s.why)).toEqual(['word', 'word']);
    expect(r.leavingNow).toMatchObject([{ replies: 0, line: 'KTA raffle, apply' }]);
    expect(r.notSent[0]!.threads.map((t) => t.line)).toContain('KTA hm');
    expect(replayMarkdown(r, 'T')).toContain('## Messages per day');
    // Sent nothing, wrote nothing.
    expect(sent).toEqual([]);
    expect(await db.select().from(storePosts)).toEqual(before.posts);
    expect(await db.select().from(users)).toEqual(before.user);
    expect(await db.select().from(storeNotices)).toEqual(before.notices);
    await expect(replayNotices(db, { username: 'nobody' })).rejects.toThrow('no user');
  });

  it('replays without looking ahead: a post received later makes no earlier burst', async () => {
    await start('starts');
    const later = new Date(now.getTime() + 60 * 60_000);
    await push([by('a', 'KTA hm', 'a', 2)]);
    await push([by('b', 'KTA hm', 'b', 1)]);
    await push([by('c', 'KTA hm', 'c', 3)], later);
    const day = localDate(now);
    const r = await replayNotices(db, { username: 'a', from: day, to: day });
    // The third came in an hour late: too old to make a notice, as in sendStoreNotices.
    expect(replayTotals(r).starts).toBe(0);
  });
});
