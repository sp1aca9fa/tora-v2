import { describe, expect, it } from 'vitest';
import { toLocalIso } from './time';
import {
  type BoardWaits,
  type NoticePost,
  activeArea,
  burstAuthors,
  codeIndex,
  confirmedLottery,
  firstLineOf,
  hasSaleStart,
  isWordOnly,
  lotteryPostIds,
  postRef,
  salesStarting,
  readLag,
  noticeablePosts,
  freshSince,
  startLineOf,
  startsPosts,
  startsReadSince,
  storeNoticeModeOf,
  chainsInPost,
  codesInPost,
  locationsOf,
  distanceKm,
  roundPoint,
  storesInArea,
  PLACE,
  productsInPost,
  storeLabelIn,
  storesInPost,
  withinHours,
  FEED_SILENT_MINUTES,
  boardSilentMinutes,
  watchedBoards,
  BOARD_WAIT_CAP_MINUTES,
  KEPT_WAITS,
  boardSilentMs,
  boardVisits,
  boardsAfterPush,
  feedSilentMinutes,
  silentMs,
} from './stores';

const chuo = {
  id: 'u',
  chain: 'megastore',
  name: 'メガストア中央',
  codes: ['中央', 'MID'],
  lat: 34.704,
  lon: 135.496,
};
const kita = {
  id: 'a',
  chain: 'megastore',
  name: 'メガストアKita',
  codes: ['KTA', 'キタ'],
  lat: 35.699,
  lon: 139.774,
};
const shinjuku = {
  id: 's',
  chain: 'megastore',
  name: '新宿西口本店',
  codes: ['新宿', '新宿西口'],
  lat: 35.692,
  lon: 139.698,
};
const bicShinjuku = {
  id: 'b',
  chain: 'arcade',
  name: '新宿東口店',
  codes: ['新宿東口'],
  lat: 35.692,
  lon: 139.701,
};
const all = [chuo, kita, shinjuku, bicShinjuku];

describe('store notices: areas', () => {
  it('measures distances and keeps points rough', () => {
    expect(distanceKm(kita, shinjuku)).toBeGreaterThan(6);
    expect(distanceKm(kita, shinjuku)).toBeLessThan(8);
    expect(roundPoint({ lat: 35.6987654, lon: 139.7734567 })).toEqual({
      lat: 35.699,
      lon: 139.773,
    });
  });

  it('takes the stores within the distance, or the ones picked, muted ones aside', () => {
    const home = { mode: 'distance' as const, point: { lat: 35.69, lon: 139.7 }, km: 5 };
    expect([...storesInArea({ home }, all, '2026-10-19')].sort()).toEqual(['b', 's']);
    expect([...storesInArea({ home, muted: ['b'] }, all, '2026-10-19')]).toEqual(['s']);
    // Added by hand: in, wherever it is; muted wins.
    expect([...storesInArea({ home, added: ['u'] }, all, '2026-10-19')].sort()).toEqual([
      'b',
      's',
      'u',
    ]);
    expect(
      [...storesInArea({ home, added: ['u'], muted: ['u'] }, all, '2026-10-19')].sort(),
    ).toEqual(['b', 's']);
    expect([
      ...storesInArea({ home: { mode: 'stores', storeIds: ['u', 'a'] } }, all, '2026-10-19'),
    ]).toEqual(['u', 'a']);
    expect(storesInArea(null, all, '2026-10-19').size).toBe(0);
  });

  it('uses the travel area until its date, then home again', () => {
    const area = {
      home: { mode: 'stores' as const, storeIds: ['a'] },
      travel: { mode: 'stores' as const, storeIds: ['u'], until: '2026-10-21' },
    };
    expect(activeArea(area, '2026-10-21')).toBe(area.travel);
    expect([...storesInArea(area, all, '2026-10-22')]).toEqual(['a']);
  });
});

describe('store notices: posts', () => {
  it("finds the chain's stores a post names, by code or name", () => {
    expect(storesInPost('MID 30th 店頭販売開始!', all, 'megastore')).toEqual([chuo]);
    expect(storesInPost('ｍｉｄ 入荷', all, 'megastore')).toEqual([chuo]);
    // A Latin code only as a whole word.
    expect(storesInPost('KTAX は関係なし', all, 'megastore')).toEqual([]);
    expect(storesInPost('キタと中央で販売中', all, 'megastore')).toEqual([chuo, kita]);
  });

  it('matches emoji codes with or without their variation mark', () => {
    const sunny = { chain: 'megastore', name: 'テスト店', codes: ['\u2600\uFE0F'] };
    expect(storesInPost('\u2600 開始', [sunny], 'megastore')).toEqual([sunny]);
    expect(
      storesInPost('\u2600\uFE0F 開始', [{ ...sunny, codes: ['\u2600'] }], 'megastore'),
    ).toHaveLength(1);
  });

  it('prefers the longer code, and keeps to the board chain', () => {
    expect(storesInPost('新宿西口 整理券配布', all, 'megastore')).toEqual([shinjuku]);
    expect(storesInPost('新宿東口 販売', all, 'arcade')).toEqual([bicShinjuku]);
    // A board mixing chains: places only, never a chain's codes.
    expect(storesInPost('新宿東口 販売', all)).toEqual([]);
  });
});

it('reads a silence limit under the shortest choice as the shortest, nothing as the default', () => {
  expect(FEED_SILENT_MINUTES[0]).toBe(15);
  expect(feedSilentMinutes({ silentMinutes: 5 })).toBe(15);
  expect(feedSilentMinutes({ silentMinutes: 10 })).toBe(15);
  expect(feedSilentMinutes({ silentMinutes: 30 })).toBe(30);
  expect(feedSilentMinutes({})).toBe(15);
  expect(feedSilentMinutes(null)).toBe(15);
  expect(feedSilentMinutes({ silentMinutes: Number.NaN })).toBe(15);
  // Each board: the limit times the boards watched (at least one) times 2.
  expect(boardSilentMinutes(15, 4)).toBe(120);
  expect(boardSilentMinutes(15, 1)).toBe(30);
  expect(boardSilentMinutes(15, 0)).toBe(30);
  expect(boardSilentMinutes(15, Number.NaN)).toBe(30);
});

it('counts the boards watched: those named or those visited in the last 6 hours', () => {
  const t0 = Date.parse('2026-11-26T12:00:00+09:00');
  const ago = (h: number) => new Date(t0 - h * 3_600_000).toISOString();
  // One tab per board: each push names only its own.
  expect(watchedBoards(['a'], [ago(0), ago(0.1), ago(0.2)], t0)).toBe(3);
  // Named but not yet visited.
  expect(watchedBoards(['a', 'b', 'c'], [ago(0)], t0)).toBe(3);
  // A board last visited over 6 hours ago, a missing or unreadable time: not counted.
  expect(watchedBoards(['a'], [ago(0), ago(6.5), null, 'soon'], t0)).toBe(1);
  expect(watchedBoards(null, [ago(6)], t0)).toBe(1);
  // Nothing at all: 0 (read as one by boardSilentMinutes).
  expect(watchedBoards(null, [], t0)).toBe(0);
  expect(watchedBoards([], [ago(7)], t0)).toBe(0);
});

it('counts no silence during the wait a push announced', () => {
  const min = 60_000;
  const t0 = Date.parse('2026-11-26T12:00:00+09:00');
  const at = (m: number) => new Date(t0 + m * min).toISOString();
  // No next visit (or an unreadable one): from the last push.
  expect(silentMs(t0, t0, null, t0 + 20 * min)).toBe(20 * min);
  expect(silentMs(t0, t0, 'soon', t0 + 20 * min)).toBe(20 * min);
  // A 3-hour blocked wait: not silent until its end, then counted from it.
  expect(silentMs(t0, t0, at(180), t0 + 170 * min)).toBe(0);
  expect(silentMs(t0, t0, at(180), t0 + 196 * min)).toBe(16 * min);
  // A next visit already past: from the last push as usual.
  expect(silentMs(t0, t0, at(-30), t0 + 16 * min)).toBe(16 * min);
  // A board without posts since before the push: only that wait is taken off.
  expect(silentMs(t0 - 50 * min, t0, at(180), t0 + 100 * min)).toBe(50 * min);
  // The server started during the wait: counted from the later of the start and the next visit.
  expect(silentMs(t0 + 60 * min, t0, at(180), t0 + 200 * min)).toBe(20 * min);
});

it('counts a visit before a long announced wait as recent', () => {
  const t0 = Date.parse('2026-11-26T12:00:00+09:00');
  const ago = (h: number) => new Date(t0 - h * 3_600_000).toISOString();
  // Visited 7 hours ago, 3 of them a kept wait: 4 hours of tracking.
  expect(watchedBoards(['a'], [ago(0), { at: ago(7), waitedMs: 3 * 3_600_000 }], t0)).toBe(2);
  // A wait that is not a positive number is none.
  expect(
    watchedBoards(
      null,
      [
        { at: ago(7), waitedMs: -5 },
        { at: ago(7), waitedMs: null },
      ],
      t0,
    ),
  ).toBe(0);
  expect(watchedBoards(null, [{ at: null, waitedMs: 3_600_000 }], t0)).toBe(0);
  // The wait the feed's last push announced counts for every visit (boardVisits).
  const visits = boardVisits([{ at: ago(7) }, { at: ago(6.5) }], t0 - 2 * 3_600_000, ago(-1), t0);
  expect(watchedBoards(null, visits, t0)).toBe(2);
});

describe("a board's kept waits (board-silence-wait)", () => {
  const min = 60_000;
  const t0 = Date.parse('2026-11-26T12:00:00+09:00');
  const iso = (m: number) => toLocalIso(new Date(t0 + m * min));
  const board = (readAt: number | null, at: number, posts = 0): BoardWaits => ({
    at: iso(at),
    readAt: readAt === null ? null : iso(readAt),
    posts,
  });
  // Board `key`'s push at minute m (posts or none), announcing its next visit nextIn later.
  const push = (
    boards: Record<string, BoardWaits>,
    prev: number | null,
    key: string,
    m: number,
    posts: number,
    nextIn: number,
  ) =>
    boardsAfterPush(
      boards,
      prev === null ? null : iso(prev),
      key,
      { at: iso(m), readAt: posts ? iso(m) : (boards[key]?.readAt ?? null), posts },
      iso(m + nextIn),
      t0 + m * min,
    );

  it('keeps a long wait a page without posts announced, for every board, up to the next push', () => {
    let boards: Record<string, BoardWaits> = { x: board(0, 0, 3), y: board(-20, -20, 3) };
    // x's page shows nothing (an access check): the 15-minute step, a few seconds short.
    boards = push(boards, 0, 'x', 1, 0, 14.9);
    expect(boards.x?.next).toBe(iso(15.9));
    // The step is over: every board keeps it.
    boards = push(boards, 1, 'x', 15.9, 3, 4);
    expect(boards.y?.waits).toEqual([[iso(1), 14.9 * min]]);
    // x gave posts: its waits are gone.
    expect(boards.x).toMatchObject({ waits: [], next: null });
    // y's silence: 40 minutes since its posts at -20, less the 14.9 kept and the 4 pending.
    expect(boardSilentMs(boards.y!, t0 + 15.9 * min, iso(19.9), t0 + 20 * min)).toBeCloseTo(
      (40 - 14.9 - 4) * min,
    );
    // Came back sooner than announced: kept only up to the next push.
    const sooner = push(push({ y: board(0, 0, 3) }, 0, 'y', 1, 0, 60), 1, 'y', 11, 0, 4);
    expect(sooner.y?.waits).toEqual([[iso(1), 10 * min]]);
  });

  it('keeps no wait from a page with posts, a short next or an unreadable time', () => {
    // One tab of seven: its next page in 18 minutes, its page with posts: the round, no wait.
    const round = push(push({ d: board(0, 0, 3) }, 0, 'a', 1, 5, 18), 1, 'b', 4, 5, 18);
    expect(round.d?.waits ?? []).toEqual([]);
    expect(round.a?.next).toBeNull();
    // A page without posts and its next page in 10 minutes: not longer than KEPT_WAIT_MINUTES.
    const short = push(push({ d: board(0, 0, 3) }, 0, 'a', 1, 0, 10), 1, 'a', 11, 0, 4);
    expect(short.d?.waits ?? []).toEqual([]);
    // No previous push, or its time unreadable.
    const blocked = push({ d: board(0, 0, 3) }, 0, 'a', 1, 0, 180);
    expect(push(blocked, null, 'b', 200, 3, 4).d?.waits ?? []).toEqual([]);
    const unreadable = boardsAfterPush(
      { d: board(0, 0, 3), a: { ...board(null, 1), next: 'soon' } },
      iso(1),
      'b',
      board(200, 200, 3),
      iso(204),
      t0 + 200 * min,
    );
    expect(unreadable.d?.waits ?? []).toEqual([]);
    // A clock gone back: nothing.
    expect(push(blocked, 1, 'b', -5, 3, 4).d?.waits ?? []).toEqual([]);
  });

  it("takes a board's own announced wait off its silence while other tabs push", () => {
    // a's tab: an access check, its retry in 3 hours; b's tab reads on, its next page in 4.
    let boards = push({ a: board(-10, -10, 3), b: board(-10, -10, 3) }, -10, 'a', 0, 0, 180);
    for (let m = 3; m <= 99; m += 4) boards = push(boards, m === 3 ? 0 : m - 4, 'b', m, 3, 4);
    // b's short next does not wipe a's: 110 since its posts, less the 100 waited.
    expect(boardSilentMs(boards.a!, t0 + 99 * min, iso(103), t0 + 100 * min)).toBe(10 * min);
    // Past its retry: counted again.
    expect(boardSilentMs(boards.a!, t0 + 99 * min, iso(103), t0 + 245 * min)).toBe(
      (255 - 180) * min,
    );
    // Back with posts: nothing kept.
    boards = push(boards, 99, 'a', 181, 3, 4);
    expect(boards.a).toMatchObject({ waits: [], next: null });
  });

  it("counts only the waits after the count's start: yesterday's never shorten today", () => {
    // y's posts yesterday at 22:00; a 30-minute step kept from 22:10; tracking from 08:00 (600
    // minutes later); a 3-hour block 08:10-11:10 before y is read again; now 11:12.
    const y: BoardWaits = {
      ...board(-600, -600, 3),
      waits: [
        [iso(-590), 30 * min],
        [iso(10), 180 * min],
      ],
    };
    expect(boardSilentMs(y, t0 + 190 * min, iso(194), t0 + 192 * min, t0)).toBe(10 * min);
    // Without a start: since the posts, every wait taken off once.
    expect(boardSilentMs(y, t0 + 190 * min, iso(194), t0 + 192 * min)).toBe(
      (792 - 30 - 180 - 2) * min,
    );
    // Overlapping waits count once; never below 0.
    const twice: BoardWaits = {
      ...y,
      waits: [
        [iso(10), 180 * min],
        [iso(100), 180 * min],
      ],
    };
    expect(boardSilentMs(twice, Number.NaN, null, t0 + 300 * min, t0)).toBe(30 * min);
    expect(boardSilentMs(twice, t0, iso(400), t0 + 300 * min, t0)).toBe(0);
    // Waits that are not [time, positive ms] are none.
    const bad = { ...board(0, 0), waits: [['then', 5 * min], [iso(1), -5], null] } as never;
    expect(boardSilentMs(bad, Number.NaN, null, t0 + 30 * min)).toBe(30 * min);
  });

  it('takes at most BOARD_WAIT_CAP_MINUTES of waits off, so a board never giving posts is told', () => {
    // Posts at 0, then 600 minutes of steps and blocks, all announced.
    const stuck: BoardWaits = {
      ...board(0, 0, 3),
      waits: [
        [iso(5), 120 * min],
        [iso(125), 480 * min],
      ],
    };
    expect(BOARD_WAIT_CAP_MINUTES).toBe(480);
    expect(boardSilentMs(stuck, Number.NaN, null, t0 + 610 * min)).toBe((610 - 480) * min);
    // The feed's last wait counts within the cap too.
    expect(boardSilentMs(board(0, 0, 3), t0, iso(600), t0 + 590 * min)).toBe(110 * min);
    // Under the cap: all of it.
    expect(boardSilentMs(stuck, Number.NaN, null, t0 + 200 * min)).toBe(5 * min);
  });

  it("keeps a board's own wait once when another tab's push kept it first", () => {
    // x's page is empty, its retry in an hour; y's tab pushes 3 minutes later, then x is back.
    let boards = push({ x: board(-10, -10, 3), y: board(-10, -10, 3) }, -10, 'x', 1, 0, 60);
    boards = push(boards, 1, 'y', 4, 3, 4);
    expect(boards.x?.waits).toEqual([[iso(1), 3 * min]]);
    boards = push(boards, 4, 'x', 61, 0, 4);
    expect(boards.x?.waits).toEqual([[iso(1), 60 * min]]);
  });

  it('keeps at most KEPT_WAITS, the oldest dropped', () => {
    let boards: Record<string, BoardWaits> = { y: board(0, 0, 3) };
    let prev = 0;
    for (let i = 0; i < KEPT_WAITS + 5; i++) {
      boards = push(boards, prev, 'x', prev + 1, 0, 20);
      prev += 1;
      boards = push(boards, prev, 'x', prev + 20, 0, 1);
      prev += 20;
    }
    expect(boards.y?.waits).toHaveLength(KEPT_WAITS);
    expect(boards.y?.waits?.[0]?.[0]).toBe(iso(5 * 21 + 1));
  });
});

it('tells hours apart, also past midnight', () => {
  expect(withinHours('21:30', '08:00', '23:00')).toBe(true);
  expect(withinHours('23:00', '08:00', '23:00')).toBe(false);
  expect(withinHours('01:00', '22:00', '02:00')).toBe(true);
  expect(withinHours('12:00', '22:00', '02:00')).toBe(false);
  // The same time twice: all day.
  expect(withinHours('12:00', '00:00', '00:00')).toBe(true);
  expect(withinHours('00:00', '08:00', '08:00')).toBe(true);
});

it("names a place when no store of the board's chain matched", () => {
  const ekimae = { chain: PLACE, name: '駅前', codes: ['◆'], lat: 35.73, lon: 139.71 };
  const kiba = { chain: PLACE, name: '木場', codes: [], lat: 35.67, lon: 139.81 };
  const list = [...all, ekimae, kiba];
  expect(storesInPost('イトヨ木場 カードセット', list)).toEqual([kiba]);
  // On a board mixing chains, ◆ is the area, not a chain's store.
  expect(storesInPost('◆■ 販売', [...list, { ...chuo, codes: ['◆'] }])).toEqual([ekimae]);
  expect(storesInPost('◆■ 30th', list, 'arcade')).toEqual([ekimae]);
  // The board's own store wins over the place.
  expect(storesInPost('キタ 30th', list, 'megastore')).toEqual([kita]);
});

it('puts each store in the nearest place within 1.5 km, else on its own', () => {
  const west = { id: 'w', chain: PLACE, name: '新宿', codes: [], lat: 35.6905, lon: 139.6995 };
  const far = { id: 'f', chain: PLACE, name: '木場', codes: [], lat: 35.67, lon: 139.81 };
  const at = locationsOf([...all, west, far]);
  expect(Object.fromEntries(at)).toEqual({ u: 'u', a: 'a', s: 'w', b: 'w', w: 'w', f: 'f' });
});

it('spells out the codes of a post in the order written, the longer code first', () => {
  const codes = [
    { code: '🍐', meaning: 'none' },
    { code: '🦏🥚', meaning: 'Saitama' },
    { code: '🥚', meaning: 'Egg town' },
    { code: 'KTA', meaning: 'Megastore Kita' },
  ];
  expect(codesInPost('KTA 🦏🥚 カードセット 🍐 KTA', codes)).toEqual([
    codes[3],
    codes[1],
    codes[0],
  ]);
  expect(codesInPost('KTAX', codes)).toEqual([]);
});

it('finds the chains a post names, once each', () => {
  const glossary = [
    { code: '▲', meaning: 'Arcade', chain: true },
    { code: 'アーケード', meaning: 'Arcade', chain: true },
    { code: '🍐', meaning: 'none' },
  ];
  expect(chainsInPost('▲港町 アーケード 🍐', glossary)).toEqual(['Arcade']);
  expect(chainsInPost('港町 🍐', glossary)).toEqual([]);
});

it('lists the codes that are more than the name, with what they stand for', () => {
  const index = codeIndex(all);
  expect(index.map((e) => e.code)).toEqual(['KTA', 'MID', 'キタ']);
  expect(index.find((e) => e.code === 'MID')!.stores).toEqual([chuo]);
});

describe('store notices: products in a post', () => {
  const products = [
    { code: '雪', meaning: 'Snow set', product: true },
    { code: 'b', meaning: 'Black', product: true },
    { code: 'B', meaning: 'Battle', product: true },
    { code: '9種', meaning: '9 card sets', product: true },
    { code: 'XYZ', meaning: 'Expansion XYZ', product: true },
    { code: '○', meaning: 'there is some' },
  ];
  const names = (text: string) =>
    productsInPost(text, products, ['◇', '港町']).map((p) => p.meaning);

  it('reads short codes in runs of codes, numbers and common words', () => {
    expect(names('雪(1) 16:00-')).toEqual(['Snow set']);
    expect(names('港町 9種◇')).toEqual(['9 card sets']);
    expect(names('雪あり b(5P)')).toEqual(['Snow set', 'Black']);
    // Case matters: b and B are different products.
    expect(names('B 10P')).toEqual(['Battle']);
    // A one-character code inside an ordinary word is no product.
    expect(names('雪だるまを見た')).toEqual([]);
    expect(names('bonus')).toEqual([]);
    // Codes of 3+ characters count anywhere, as whole words.
    expect(names('今日はXYZがあった')).toEqual(['Expansion XYZ']);
    expect(names('XYZW')).toEqual([]);
    // Codes that are no product (emoji states) are never named.
    expect(names('○')).toEqual([]);
    expect(names('雪 雪')).toEqual(['Snow set']);
  });

  it("counts an admin's codes and emoji codes anywhere, an admin's first", () => {
    const list = [
      ...products,
      { code: '△', meaning: 'Swirl box', product: true },
      { code: '種', meaning: 'feed meaning', product: true },
      { code: '種', meaning: 'Seeds', product: true, byHand: true },
    ];
    const read = (text: string) => productsInPost(text, list).map((p) => p.meaning);
    expect(read('港町△継続中')).toEqual(['Swirl box']);
    expect(read('ゼルビア種あり')).toEqual(['Seeds']);
  });
});

describe('store labels', () => {
  it("names a store in the reader's language, English when theirs has none", () => {
    const store = { language: 'ja', labels: { en: 'Megastore Kita', fr: 'Mégastore Kita' } };
    expect(storeLabelIn(store, 'ja')).toBeNull();
    expect(storeLabelIn(store, 'fr')).toBe('Mégastore Kita');
    expect(storeLabelIn({ ...store, labels: { en: 'Megastore Kita' } }, 'fr')).toBe(
      'Megastore Kita',
    );
    // A name in an unknown language stays as written unless the reader's language has a label.
    expect(storeLabelIn({ labels: { en: 'Kita' } }, 'fr')).toBeNull();
    expect(storeLabelIn({ labels: { en: 'Kita' } }, 'en')).toBe('Kita');
  });
});

describe('sales starting and confirmed lotteries (S29)', () => {
  const glossary = [
    { code: 'started', meaning: 'x', saleStart: true },
    { code: 'not started yet', meaning: 'x', notSaleStart: true },
    { code: 'raffle', meaning: 'x', lottery: true },
    { code: 'only the raffle', meaning: 'x', notLottery: true },
    { code: 'apply', meaning: 'x', lotteryCue: true },
  ];
  const at = (minute: number) => `2026-11-01T12:${String(minute).padStart(2, '0')}:00.000+09:00`;
  const now = new Date(at(30));
  let n = 0;
  const post = (over: Partial<NoticePost> = {}): NoticePost => ({
    id: `p${String(++n).padStart(4, '0')}`,
    source: 'b',
    externalId: `e${n}`,
    text: 'hello',
    author: `person${n}`,
    postedAt: at(29),
    receivedAt: at(30),
    storeIds: ['s1'],
    replyTo: null,
    thread: null,
    ...over,
  });
  const run = (fresh: NoticePost[], more: Partial<Parameters<typeof salesStarting>[0]> = {}) =>
    salesStarting({
      fresh,
      recent: fresh,
      area: new Set(['s1']),
      places: new Set(),
      lottery: new Set(),
      last: new Map(),
      glossary,
      now,
      ...more,
    });

  it('takes a start word unless a not-start phrase is there, in any width or case', () => {
    expect(hasSaleStart('KTA started', glossary)).toBe(true);
    expect(hasSaleStart('ＳＴＡＲＴＥＤ now', glossary)).toBe(true);
    expect(hasSaleStart('KTA not started yet', glossary)).toBe(false);
    expect(hasSaleStart('restarted later', glossary)).toBe(false);
    expect(hasSaleStart('', glossary)).toBe(false);
    expect(hasSaleStart('started', [])).toBe(false);
  });

  it('confirms a lottery only on a first post with a word and a cue and no "not" phrase', () => {
    expect(confirmedLottery({ text: 'raffle, apply here' }, glossary)).toBe(true);
    expect(confirmedLottery({ text: 'a raffle at the store' }, glossary)).toBe(false);
    expect(confirmedLottery({ text: 'apply here' }, glossary)).toBe(false);
    expect(confirmedLottery({ text: 'only the raffle, apply' }, glossary)).toBe(false);
    expect(confirmedLottery({ text: 'raffle, apply', replyTo: 'x' }, glossary)).toBe(false);
    // Also says a sale is on: it stays. A start ruled out by a not-start phrase does not count.
    expect(confirmedLottery({ text: 'raffle, apply\nX started' }, glossary)).toBe(false);
    expect(confirmedLottery({ text: 'raffle, apply, not started yet' }, glossary)).toBe(true);
  });

  it('finds a confirmed lottery from its replies; an unknown first post stays unsure', () => {
    const first = post({ externalId: 'r', text: 'raffle, apply' });
    const reply = post({ externalId: 'r2', replyTo: 'r', thread: 'r' });
    const deep = post({ externalId: 'r3', replyTo: 'r2', thread: 'r2' });
    const lost = post({ externalId: 'r4', replyTo: 'gone', thread: 'gone' });
    const a = post({ externalId: 'a', replyTo: 'b', thread: 'b' });
    const b = post({ externalId: 'b', replyTo: 'a', thread: 'a' });
    const list = [first, reply, deep, lost, a, b];
    const known = new Map(list.map((p) => [postRef(p), p]));
    expect(lotteryPostIds(list, known, glossary)).toEqual(new Set([first.id, reply.id, deep.id]));
    // Without both kinds of word nothing is confirmed.
    const noCue = glossary.filter((g) => !g.lotteryCue);
    expect(lotteryPostIds(list, known, noCue).size).toBe(0);
  });

  it('counts different authors within 15 minutes; a missing author is one author', () => {
    const p = (author: string | null, minute: number) => ({ author, postedAt: at(minute) });
    expect(burstAuthors([], at(0))).toBe(0);
    expect(burstAuthors([p('a', 0)], at(0))).toBe(1);
    expect(burstAuthors([p('a', 0), p('a', 1), p('b', 2)], at(2))).toBe(2);
    expect(burstAuthors([p(null, 0), p(null, 1), p(null, 2)], at(2))).toBe(1);
    expect(burstAuthors([p(null, 0), p('', 1), p('a', 2)], at(2))).toBe(2);
    expect(burstAuthors([p('a', 0), p('b', 10), p('c', 15)], at(15))).toBe(3);
    expect(burstAuthors([p('a', 0), p('b', 10), p('c', 16)], at(16))).toBe(2);
    // A late arrival inside a window of later posts counts.
    expect(burstAuthors([p('a', 0), p('b', 10), p('c', 15)], at(0))).toBe(3);
    expect(burstAuthors([p('a', 0)], 'not a time')).toBe(0);
    expect(burstAuthors([{ author: 'a', postedAt: 'bad' }], at(0))).toBe(0);
  });

  it('tells a store once for a word, outside the area never', () => {
    const word = post({ text: 'started' });
    expect(run([word, post()])).toMatchObject([{ storeId: 's1', post: word, why: 'word' }]);
    expect(run([word], { area: new Set(['other']) })).toEqual([]);
    expect(run([post({ text: 'not started yet' })])).toEqual([]);
    expect(run([post()])).toEqual([]);
    expect(run([post({ storeIds: [] })])).toEqual([]);
    // A reply counts as a post does.
    expect(run([post({ text: 'started', replyTo: 'x', thread: 'x' })])).toHaveLength(1);
    // Ten saying so: one for the store, the latest.
    const ten = Array.from({ length: 10 }, () => post({ text: 'started' }));
    expect(run(ten)).toMatchObject([{ post: ten.at(-1) }]);
  });

  it('tells a burst of 3 different authors, whatever the words, reading stored posts', () => {
    const two = [post({ postedAt: at(20) }), post({ postedAt: at(25) })];
    const third = post();
    expect(run([third], { recent: two })).toMatchObject([{ post: third, why: 'burst', people: 3 }]);
    expect(run([third], { recent: [two[0]!] })).toEqual([]);
    const same = post({ author: two[0]!.author });
    expect(run([same], { recent: two })).toEqual([]);
    const none = [
      post({ author: null, postedAt: at(20) }),
      post({ author: null, postedAt: at(25) }),
      post({ author: null }),
    ];
    expect(run([none[2]!], { recent: none })).toEqual([]);
    const elsewhere = two.map((p) => ({ ...p, storeIds: ['s2'] }));
    expect(run([third], { recent: elsewhere })).toEqual([]);
  });

  it("leaves a confirmed lottery's posts out of the words and the burst", () => {
    const word = post({ text: 'started' });
    expect(run([word], { lottery: new Set([word.id]) })).toEqual([]);
    const two = [post({ postedAt: at(20) }), post({ postedAt: at(25) })];
    const third = post();
    expect(run([third], { recent: two, lottery: new Set([two[0]!.id]) })).toEqual([]);
    // A store woken by a lottery post alone stays asleep, a start word stored or not.
    const old = post({ text: 'started', receivedAt: at(20), postedAt: at(20) });
    expect(run([word], { recent: [old], lottery: new Set([word.id]) })).toEqual([]);
  });

  it('keeps one notice per store per quiet time, a failed send going again', () => {
    const word = post({ text: 'started' });
    const told = post({ text: 'started', postedAt: at(9), receivedAt: at(10) });
    expect(run([word], { recent: [told], last: new Map([['s1', at(10)]]) })).toEqual([]);
    expect(run([word], { last: new Map([['s1', at(0)]]) })).toHaveLength(1);
    // Failed: the start word stored and untold goes with the next post about the store.
    const failed = post({ text: 'started', postedAt: at(20), receivedAt: at(20) });
    const next = post();
    expect(run([next], { recent: [failed] })).toMatchObject([{ post: failed, why: 'word' }]);
    // Told, and said again during the quiet time: it does not fire once the quiet time is over.
    const late = new Date('2026-11-01T12:50:00.000+09:00');
    const during = post({ text: 'started', postedAt: at(40), receivedAt: at(40) });
    const after = post({ postedAt: at(49), receivedAt: late.toISOString() });
    const before = post({ text: 'started', postedAt: at(14), receivedAt: at(15) });
    expect(
      run([after], { recent: [before, during], last: new Map([['s1', at(15)]]), now: late }),
    ).toEqual([]);
  });

  it('lets a start word through once when a burst opened the quiet time', () => {
    const notice = new Map([['s1', at(20)]]);
    const chatter = post({ postedAt: at(18), receivedAt: at(19) });
    const word = post({ text: 'started', postedAt: at(29), receivedAt: at(30) });
    expect(run([word], { recent: [chatter], last: notice })).toMatchObject([
      { post: word, why: 'word' },
    ]);
    // Told now, its own quiet time holds: a second word does not go.
    const second = post({ text: 'started' });
    expect(run([second], { recent: [word], last: new Map([['s1', at(30)]]) })).toEqual([]);
    // Ordinary posts in that quiet time stay quiet.
    expect(run([post()], { recent: [chatter], last: notice })).toEqual([]);
  });

  it('counts only posts in after the last quiet time toward a burst', () => {
    const later = new Date('2026-11-01T12:55:00.000+09:00');
    const old = (minute: number) => post({ postedAt: at(minute), receivedAt: at(minute) });
    const chatter = [old(30), old(32), old(34)];
    const anew = (minute: number) => post({ postedAt: at(minute), receivedAt: at(minute) });
    const notice = new Map([['s1', at(20)]]);
    // Sustained chatter in the quiet time, then one new post: nothing.
    const one = anew(52);
    expect(run([one], { recent: chatter, last: notice, now: later })).toEqual([]);
    const two = anew(53);
    expect(run([two], { recent: [...chatter, one], last: notice, now: later })).toEqual([]);
    // Three people anew: a burst, showing the newest.
    const three = anew(54);
    expect(
      run([three], { recent: [...chatter, one, two], last: notice, now: later }),
    ).toMatchObject([{ post: three, why: 'burst', people: 3 }]);
  });

  it('accepts a start word up to 2 hours late, bursts only fresh', () => {
    const noon = (hour: number, minute: number) =>
      `2026-11-01T${hour}:${String(minute).padStart(2, '0')}:00.000+09:00`;
    const nowAt = new Date(noon(14, 0));
    const late = (minutes: number, over: Partial<NoticePost> = {}) => {
      const when = new Date(nowAt.getTime() - minutes * 60_000);
      return post({
        postedAt: toLocalIso(when),
        receivedAt: nowAt.toISOString(),
        ...over,
      });
    };
    const zone = { now: nowAt };
    const word = late(119, { text: 'X\nstarted' });
    expect(run([word], zone)).toMatchObject([{ post: word, why: 'word', line: 'started' }]);
    // Past 2 hours: too old.
    expect(run([late(121, { text: 'started' })], zone)).toEqual([]);
    // The quiet time holds for it too.
    const said = post({ text: 'started', postedAt: noon(13, 40), receivedAt: noon(13, 45) });
    expect(run([word], { ...zone, recent: [said], last: new Map([['s1', noon(13, 45)]]) })).toEqual(
      [],
    );
    // Three people an hour late are no burst.
    const three = [late(60), late(61), late(62)];
    expect(run(three, zone)).toEqual([]);
  });

  it("grows the fresh and late windows by a board's lag, not the quiet time", () => {
    const nowAt = new Date('2026-11-01T14:00:00.000+09:00');
    const ago = (minutes: number, over: Partial<NoticePost> = {}) =>
      post({
        postedAt: toLocalIso(new Date(nowAt.getTime() - minutes * 60_000)),
        receivedAt: nowAt.toISOString(),
        ...over,
      });
    const lagged = { now: nowAt, lag: 30 };
    // A start word 2h29 late on a board 30 minutes behind: told; 2h31: not.
    expect(run([ago(149, { text: 'started' })], lagged)).toHaveLength(1);
    expect(run([ago(151, { text: 'started' })], lagged)).toEqual([]);
    // Three people 31-33 minutes ago, as the board shows them now: a burst.
    expect(run([ago(31), ago(32), ago(33)], lagged)).toMatchObject([{ why: 'burst', people: 3 }]);
    expect(run([ago(31), ago(32), ago(33)], { now: nowAt })).toEqual([]);
    // The quiet time stays 30 minutes from the last notice (a word told 10 minutes ago).
    const told = toLocalIso(new Date(nowAt.getTime() - 10 * 60_000));
    const said = ago(40, { text: 'started', receivedAt: told });
    const last = new Map([['s1', told]]);
    expect(run([ago(31, { text: 'started' })], { ...lagged, recent: [said], last })).toEqual([]);
  });

  it("reads a feed's lag and the posts fresh with it", () => {
    expect([readLag(30), readLag(29.5), readLag(500), readLag(-1), readLag('30')]).toEqual([
      30, 30, 180, 0, 0,
    ]);
    const nowAt = new Date('2026-11-01T14:00:00.000+09:00');
    const at = (minutes: number) => toLocalIso(new Date(nowAt.getTime() - minutes * 60_000));
    const posts = [34, 61].map((m) => ({ storeIds: ['s1'], postedAt: at(m) }));
    expect(noticeablePosts(posts, nowAt)).toEqual([]);
    expect(noticeablePosts(posts, nowAt, 30)).toEqual([posts[0]]);
    expect(freshSince(nowAt, 30)).toBe(at(60));
    // The stored posts 'starts' reads: the late window, the lag and a quiet time back.
    expect(startsReadSince(nowAt, 30)).toBe(at(180));
    expect(startsReadSince(nowAt)).toBe(at(150));
  });

  it('does not tell a store again for a late word posted before the last notice', () => {
    const clockAt = (hour: number, minute: number) =>
      `2026-11-01T${hour}:${String(minute).padStart(2, '0')}:00.000+09:00`;
    const nowAt = new Date(clockAt(14, 0));
    const notice = new Map([['s1', clockAt(13, 20)]]);
    const old = post({ text: 'started', postedAt: clockAt(13, 0), receivedAt: clockAt(14, 0) });
    expect(run([old], { now: nowAt, last: notice })).toEqual([]);
    const newer = post({ text: 'started', postedAt: clockAt(13, 21), receivedAt: clockAt(14, 0) });
    expect(run([newer], { now: nowAt, last: notice })).toMatchObject([{ post: newer }]);
  });

  it('still sees a word 2 hours late that opened the quiet time', () => {
    const clockAt = (hour: number, minute: number) =>
      `2026-11-01T${hour}:${String(minute).padStart(2, '0')}:00.000+09:00`;
    const nowAt = new Date(clockAt(14, 0));
    expect(startsReadSince(nowAt)).toBe(toLocalIso(new Date(clockAt(11, 30))));
    // Posted 11:35, in at 13:50 when it opened the quiet time: no burst's, so a new word waits.
    const opened = post({
      text: 'started',
      postedAt: clockAt(11, 35),
      receivedAt: clockAt(13, 50),
    });
    const word = post({ text: 'started', postedAt: clockAt(13, 59), receivedAt: clockAt(14, 0) });
    const last = new Map([['s1', clockAt(13, 50)]]);
    expect(run([word], { now: nowAt, recent: [opened], last })).toEqual([]);
    // It is too old to be told itself, and a new post reading it does not make it so.
    expect(startsPosts([opened], nowAt)).toEqual([]);
    expect(run([post()], { now: nowAt, recent: [opened] })).toEqual([]);
  });

  it('makes no burst on a place; a word there still tells', () => {
    const two = [post({ postedAt: at(20) }), post({ postedAt: at(25) })];
    const places = new Set(['s1']);
    expect(run([post()], { recent: two, places })).toEqual([]);
    expect(run([post({ text: 'started' })], { recent: two, places })).toHaveLength(1);
  });

  it('shows the line with the start word; a burst the newest post first line', () => {
    expect(startLineOf('KTA\n\nX started now\nmore', glossary)).toBe('X started now');
    expect(startLineOf('no word here\nsecond', glossary)).toBe('no word here');
    expect(startLineOf('', glossary)).toBe('');
    const word = post({ text: 'KTA\nX started' });
    expect(run([word])[0]!.line).toBe('X started');
    const two = [post({ postedAt: at(20) }), post({ postedAt: at(25) })];
    const third = post({ text: 'newest\nsecond' });
    expect(run([third], { recent: two })[0]!.line).toBe('newest');
  });

  it('reads the first line of a post, cut to about 80 characters', () => {
    expect(firstLineOf('\n  first  \nsecond')).toBe('first');
    expect(firstLineOf('')).toBe('');
    expect(firstLineOf('🦉'.repeat(100))).toBe(`${'🦉'.repeat(80)}…`);
    expect(firstLineOf('a'.repeat(80))).toBe('a'.repeat(80));
  });

  it("a person's choice defaults to everything; an unknown one too", () => {
    expect(storeNoticeModeOf(null)).toBe('all');
    expect(storeNoticeModeOf({})).toBe('all');
    expect(storeNoticeModeOf({ storeNoticeMode: 'nonsense' })).toBe('all');
    expect(storeNoticeModeOf({ storeNoticeMode: 'starts' })).toBe('starts');
    expect(storeNoticeModeOf({ storeNoticeMode: 'off' })).toBe('off');
  });

  it('marks the word kinds so they are never a code', () => {
    expect(glossary.filter(isWordOnly).map((g) => g.code)).toEqual([
      'started',
      'not started yet',
      'only the raffle',
      'apply',
    ]);
  });
});
