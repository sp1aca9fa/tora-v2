// Alerts outside the app (requirements S17): Telegram (one bot for the app, set by an admin) and
// Discord (a webhook per person). Failures of the home PC's runs go out at once to admins; imports
// with rows not added and what waits on Actions go out in one daily summary per person. The PC or
// server sends failures after its runs (`pnpm alerts after-run`); the app's morning check (run by
// the server itself, or a hosting platform's cron job) sends "nothing ran" and the summaries, so they never arrive in the night. Watched
// items (S9 part 5): the buy zone and an ask under the target go out at once after the collect,
// sharp drops of owned and watched items in the summary.
import { decryptSecret, encryptSecret, keyedHash } from '@tora/auth';
import {
  ALERT_QUIET_DAYS,
  ASK_FLOOR,
  type AlertState,
  type BuyAlertData,
  type Notice,
  type NoticeImage,
  type NoticeKind,
  type NoticeRole,
  type NoticeStyle,
  buyNotice,
  discordPayloads,
  linesNotice,
  plainText,
  telegramHtml,
  SHARP_DROP_7D,
  SHARP_DROP_DAYS,
  type DataCheckDescribed,
  type SignalStats,
  alertPrefs,
  baseCurrency,
  dataCheckLine,
  fillText,
  fromMinor,
  judge,
  localDate,
  productClass,
  stepAlert,
  strategyOf,
  toLocalIso,
} from '@tora/core';
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { actionTotal, pendingActions } from './actions';
import { lastActivity, markAlerted, recordActivity, unalerted } from './activity';
import type { Db } from './client';
import { DATA_CHECK_HREF, runDataCheck } from './data-check';
import { checkDbBudget } from './db-usage';
import { type Lease, type LeaseOptions, holdLease } from './lease';
import { holdingBucket } from './valuation';
import { loadSourceRegistry, readSetting, saveSetting } from './registry';
import { VALUE_SERIES_BREAK_KEY, type ValueSeriesBreak } from './sales-recheck';
import {
  type Activity,
  type AlertChannel,
  type AlertChannelKind,
  type AlertLogEntry,
  type AlertLogStatus,
  type Product,
  type User,
  type Watch,
  activity,
  alertChannels,
  alertLog,
  appSettings,
  noticeMessages,
  holdings,
  products,
  signals,
  users,
  watches,
} from './schema';
import { productsWithBrokenListings, quietSources } from './sources';
import { MARKET_ALERT_ACTIONS } from './market-jobs';
import { getUserById } from './users';
import { type WishTold, wishEvents, wishSummary } from './wish-summary';
import { wishViews } from './wish-view';
import { latestSignals } from './signals';
import { askChecks } from './ask-check';
import { currentSupply, lowestAsk } from './supply';

export { ALERT_CHANNEL_KINDS, ALERT_LOG_STATUSES } from './schema';

/** The `alertText` messages of one language (flat keys, `{name}` placeholders). */
export type AlertTexts = Record<string, string>;

export interface AlertContext {
  /** `AUTH_SECRET`: channel targets and the bot token are encrypted with it. */
  secret: string;
  /** The messages of a language (falls back to English when one is missing). */
  texts: (locale: string) => AlertTexts | Promise<AlertTexts>;
  fetch?: typeof fetch;
  /** Logs what was sent (the CLI). */
  log?: (message: string) => void;
}

/** A stored time as the people read it: `YYYY-MM-DD HH:mm`. */
const shortTime = (iso: string) => iso.slice(0, 16).replace('T', ' ');

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

// ---- Settings ----

interface TelegramBotSetting {
  tokenEnc: string;
  username: string;
}

/** The app's Telegram bot (its @name), when an admin set one. */
export async function telegramBotName(db: Db): Promise<string | null> {
  return (await readSetting<TelegramBotSetting>(db, 'telegramBot'))?.username ?? null;
}

async function telegramToken(db: Db, secret: string): Promise<string | null> {
  const bot = await readSetting<TelegramBotSetting>(db, 'telegramBot');
  return bot ? decryptSecret(bot.tokenEnc, secret) : null;
}

async function telegram(
  token: string,
  method: string,
  body: Record<string, unknown> | FormData,
  fetchFn: typeof fetch,
): Promise<unknown> {
  const form = body instanceof FormData;
  const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    ...(form ? {} : { headers: { 'content-type': 'application/json' } }),
    body: form ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(form ? 60_000 : 15_000),
  });
  const json = (await res.json().catch(() => null)) as {
    ok?: boolean;
    result?: unknown;
    description?: string;
  } | null;
  if (!json?.ok)
    throw Object.assign(new Error(json?.description ?? `Telegram answered ${res.status}`), {
      status: res.status,
    });
  return json.result;
}

/**
 * Saves the app's Telegram bot (an admin pastes the token BotFather gave), checked with Telegram
 * first; null removes it (and every Telegram channel, which used it).
 */
export async function setTelegramBot(
  db: Db,
  token: string | null,
  secret: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ username: string } | { error: 'invalid' }> {
  if (token === null) {
    await db.delete(appSettings).where(eq(appSettings.key, 'telegramBot'));
    await db.delete(alertChannels).where(eq(alertChannels.kind, 'telegram'));
    return { username: '' };
  }
  const clean = token.trim();
  if (!/^\d+:[\w-]{20,}$/.test(clean)) return { error: 'invalid' };
  try {
    const me = (await telegram(clean, 'getMe', {}, fetchFn)) as { username?: string };
    if (!me.username) return { error: 'invalid' };
    await saveSetting(db, 'telegramBot', {
      tokenEnc: encryptSecret(clean, secret),
      username: me.username,
    } satisfies TelegramBotSetting);
    return { username: me.username };
  } catch {
    return { error: 'invalid' };
  }
}

/** The app's address, for links in messages (saved by the app when alerts are set up). */
export async function appUrl(db: Db): Promise<string | null> {
  return readSetting<string>(db, 'appUrl');
}

export async function setAppUrl(db: Db, url: string): Promise<void> {
  if ((await appUrl(db)) !== url) await saveSetting(db, 'appUrl', url);
}

// ---- Channels ----

export type ChannelView = Pick<
  AlertChannel,
  'id' | 'kind' | 'label' | 'forum' | 'mention' | 'lastSentAt' | 'lastError' | 'createdAt'
>;

export async function channelsOf(db: Db, userId: string): Promise<ChannelView[]> {
  return db
    .select({
      id: alertChannels.id,
      kind: alertChannels.kind,
      label: alertChannels.label,
      forum: alertChannels.forum,
      mention: alertChannels.mention,
      lastSentAt: alertChannels.lastSentAt,
      lastError: alertChannels.lastError,
      createdAt: alertChannels.createdAt,
    })
    .from(alertChannels)
    .where(eq(alertChannels.userId, userId))
    .orderBy(alertChannels.createdAt);
}

/** A Discord user id (17 to 20 digits). */
const DISCORD_USER = /^\d{17,20}$/;

/** The Discord user a channel's messages mention ('' none); false when it is no user id. */
export async function setChannelMention(
  db: Db,
  userId: string,
  id: string,
  mention: string,
): Promise<boolean> {
  const clean = mention.trim();
  if (clean && !DISCORD_USER.test(clean)) return false;
  await db
    .update(alertChannels)
    .set({ mention: clean || null, updatedAt: toLocalIso() })
    .where(
      and(
        eq(alertChannels.id, id),
        eq(alertChannels.userId, userId),
        eq(alertChannels.kind, 'discord'),
      ),
    );
  return true;
}

export async function removeChannel(db: Db, userId: string, id: string): Promise<void> {
  await db
    .delete(alertChannels)
    .where(and(eq(alertChannels.id, id), eq(alertChannels.userId, userId)));
}

async function addChannel(
  db: Db,
  userId: string,
  kind: AlertChannelKind,
  target: string,
  label: string | null,
  secret: string,
): Promise<string> {
  // The same chat or webhook twice would send everything twice.
  for (const c of await db
    .select()
    .from(alertChannels)
    .where(and(eq(alertChannels.userId, userId), eq(alertChannels.kind, kind)))) {
    if (decryptSecret(c.targetEnc, secret) === target) {
      await db.delete(alertChannels).where(eq(alertChannels.id, c.id));
    }
  }
  const [row] = await db
    .insert(alertChannels)
    .values({ userId, kind, targetEnc: encryptSecret(target, secret), label })
    .returning({ id: alertChannels.id });
  return row!.id;
}

const DISCORD_WEBHOOK =
  /^https:\/\/(?:canary\.|ptb\.)?(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;

/** Adds a Discord webhook (checked with Discord first). */
export async function addDiscordChannel(
  db: Db,
  userId: string,
  url: string,
  secret: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ id: string } | { error: 'invalid' | 'unreachable' }> {
  const clean = url.trim();
  if (!DISCORD_WEBHOOK.test(clean)) return { error: 'invalid' };
  try {
    const res = await fetchFn(clean, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok)
      return { error: res.status === 404 || res.status === 401 ? 'invalid' : 'unreachable' };
    const hook = (await res.json()) as { name?: string };
    return { id: await addChannel(db, userId, 'discord', clean, hook.name ?? null, secret) };
  } catch {
    return { error: 'unreachable' };
  }
}

/**
 * The code a person sends the bot to connect (`/start <code>`, from a t.me link): tied to them
 * and the day, so nothing needs storing.
 */
export function telegramCode(userId: string, secret: string, day = localDate()): string {
  return keyedHash(`telegram:${userId}:${day}`, secret).replace(/[^\w]/g, '').slice(0, 24);
}

/** The t.me link that opens the bot with the person's code. */
export async function telegramLink(db: Db, userId: string, secret: string): Promise<string | null> {
  const bot = await telegramBotName(db);
  return bot ? `https://t.me/${bot}?start=${telegramCode(userId, secret)}` : null;
}

/**
 * Finds the person's `/start <code>` among the bot's recent messages (Telegram keeps them a day)
 * and saves that chat.
 */
export async function connectTelegram(
  db: Db,
  userId: string,
  ctx: AlertContext,
): Promise<{ id: string; label: string } | { error: 'no_bot' | 'not_found' | 'unreachable' }> {
  const fetchFn = ctx.fetch ?? fetch;
  const token = await telegramToken(db, ctx.secret);
  if (!token) return { error: 'no_bot' };
  const yesterday = localDate(new Date(Date.now() - 86_400_000));
  const codes = new Set([
    telegramCode(userId, ctx.secret),
    telegramCode(userId, ctx.secret, yesterday),
  ]);
  let updates: {
    message?: { text?: string; chat?: { id: number; username?: string; first_name?: string } };
  }[];
  try {
    updates = (await telegram(
      token,
      'getUpdates',
      { allowed_updates: ['message'] },
      fetchFn,
    )) as typeof updates;
  } catch {
    return { error: 'unreachable' };
  }
  const found = updates
    .map((u) => u.message)
    .reverse()
    .find((m) => {
      const [command, code] = (m?.text ?? '').trim().split(/\s+/);
      return command === '/start' && codes.has(code ?? '');
    });
  if (!found?.chat) return { error: 'not_found' };
  const chat = found.chat;
  const label = chat.username ? `@${chat.username}` : (chat.first_name ?? String(chat.id));
  const id = await addChannel(db, userId, 'telegram', String(chat.id), label, ctx.secret);
  const user = await db.select().from(users).where(eq(users.id, userId));
  const texts = await textsFor(db, user[0] ?? null, ctx);
  await deliverTo(
    db,
    id,
    lines('test', null, [
      { text: texts.connected ?? 'Tora: alerts will arrive in this chat.', role: 'info' },
    ]),
    ctx,
    user[0]?.preferences?.notices?.styles?.test,
  );
  return { id, label };
}

// ---- Sending ----

/** Days a Telegram message is remembered for the replies to its posts. */
const MESSAGE_DAYS = 3;

async function deliver(
  db: Db,
  channel: AlertChannel,
  message: string | Notice,
  ctx: AlertContext,
  token: string | null,
  style?: NoticeStyle,
): Promise<void> {
  const fetchFn = ctx.fetch ?? fetch;
  const target = decryptSecret(channel.targetEnc, ctx.secret);
  const notice = typeof message === 'string' ? null : message;
  if (channel.kind === 'discord') {
    // No @everyone or role pings from text that came from data; the person's own mention only.
    const bodies = notice
      ? discordPayloads(notice, style)
      : [{ content: (message as string).slice(0, 2000), allowed_mentions: { parse: [] } }];
    if (!channel.forum) {
      for (const [i, body] of bodies.entries()) {
        const res = await discordPost(fetchFn, target, i === 0 ? mentioned(body, channel) : body);
        if (res.ok) continue;
        // A forum channel takes posts only: from now on it gets them.
        if (i === 0 && (await discordCode(res)) === FORUM_REFUSAL) {
          await db
            .update(alertChannels)
            .set({ forum: true })
            .where(eq(alertChannels.id, channel.id));
          return discordForum(db, channel, target, message, ctx, style);
        }
        throw new Error(`Discord answered ${res.status}`);
      }
      if (notice?.images?.length) await sendImages(channel, target, notice.images, ctx, token);
      return;
    }
    return discordForum(db, channel, target, message, ctx, style);
  }
  if (!token) throw new Error('No Telegram bot is set (Settings > Alerts)');
  // A split notice goes a card per message, the heading on the first and the link on the last.
  const parts: (Notice | null)[] = notice?.split
    ? notice.cards.map((c, i, all) => ({
        ...notice,
        head: i === 0 ? notice.head : null,
        link: i === all.length - 1 ? notice.link : null,
        cards: [c],
      }))
    : [notice];
  const keep = toLocalIso(new Date(Date.now() - MESSAGE_DAYS * 86_400_000));
  for (const part of parts) {
    // Cut HTML can be broken: a long message goes as plain text instead.
    const html = part && style?.format !== 'plain' ? telegramHtml(part, style) : null;
    const send =
      html && html.length <= 4096 ? html : part ? plainText(part, style) : (message as string);
    const card = part?.split ? part.cards[0] : undefined;
    const [answer] = card?.replyTo
      ? await db
          .select({ id: noticeMessages.messageId })
          .from(noticeMessages)
          .where(
            and(
              eq(noticeMessages.channelId, channel.id),
              eq(noticeMessages.postKey, card.replyTo),
              gte(noticeMessages.sentAt, keep),
            ),
          )
      : [];
    const sendMessage = async (text: string, asHtml: boolean) =>
      (await telegram(
        token,
        'sendMessage',
        {
          chat_id: target,
          text: text.slice(0, 4096),
          ...(asHtml ? { parse_mode: 'HTML' } : {}),
          link_preview_options: { is_disabled: true },
          ...(answer
            ? {
                reply_parameters: {
                  message_id: Number(answer.id),
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        },
        fetchFn,
      )) as { message_id?: number } | null;
    let result: { message_id?: number } | null;
    try {
      result = await sendMessage(send, send === html);
    } catch (error) {
      // HTML Telegram cannot read (400: can't parse entities) goes again once as plain text.
      if (send !== html || !part || (error as { status?: number }).status !== 400) throw error;
      result = await sendMessage(plainText(part, style), false);
    }
    if (card?.keys?.length && result?.message_id) {
      const sentAt = toLocalIso();
      for (const postKey of card.keys) {
        await db
          .insert(noticeMessages)
          .values({ channelId: channel.id, postKey, messageId: String(result.message_id), sentAt })
          .onConflictDoUpdate({
            target: [noticeMessages.channelId, noticeMessages.postKey],
            set: { messageId: String(result.message_id), sentAt },
          });
      }
      await db
        .delete(noticeMessages)
        .where(and(eq(noticeMessages.channelId, channel.id), lt(noticeMessages.sentAt, keep)));
    }
  }
  if (notice?.images?.length) await sendImages(channel, target, notice.images, ctx, token);
}

/** Discord's answer to a message without a post in a forum channel, and to a post since deleted. */
const FORUM_REFUSAL = 220001;
const UNKNOWN_CHANNEL = 10003;
/** A day of store posts starts at 5:00, as on the Now page (a late night's posts are the day before's). */
const DAY_START_HOURS = 5;

/** The error code in Discord's answer. */
const discordCode = async (res: Response) =>
  ((await res.json().catch(() => null)) as { code?: number } | null)?.code;

const discordPost = (fetchFn: typeof fetch, url: string, body: Record<string, unknown>) =>
  fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });

/** The message with the person's mention first (in a forum, only a mention notifies). */
function mentioned(body: Record<string, unknown>, channel: AlertChannel): Record<string, unknown> {
  if (!channel.mention) return body;
  return {
    ...body,
    // Discord takes 2000 characters at most, the mention included (cut after it, never before).
    content: [`<@${channel.mention}>`, body.content].filter(Boolean).join('\n').slice(0, 2000),
    allowed_mentions: { parse: [], users: [channel.mention] },
  };
}

/**
 * A Discord forum channel: store notices go a card per message, each into its location's post of
 * the day (made by the first one); other notices into one "Tora" post. Posts are found again for
 * MESSAGE_DAYS after their last message; one deleted in Discord is made again.
 */
async function discordForum(
  db: Db,
  channel: AlertChannel,
  target: string,
  message: string | Notice,
  ctx: AlertContext,
  style?: NoticeStyle,
): Promise<void> {
  const fetchFn = ctx.fetch ?? fetch;
  const notice = typeof message === 'string' ? null : message;
  const day = localDate(new Date(Date.now() - DAY_START_HOURS * 3_600_000));
  const parts = notice?.split
    ? notice.cards.map((c) => ({
        bodies: discordPayloads({ ...notice, link: null, cards: [c] }, style),
        key: `${c.thread ?? 'location'}:${day}`,
        name: `${c.title ?? 'Tora'} · ${day.slice(5)}`,
        images: (notice.images ?? []).filter((img) => img.key && c.keys?.includes(img.key)),
      }))
    : [
        {
          bodies: notice
            ? discordPayloads(notice, style)
            : [{ content: (message as string).slice(0, 2000), allowed_mentions: { parse: [] } }],
          key: 'other',
          name: 'Tora',
          images: notice?.images ?? [],
        },
      ];
  const keep = toLocalIso(new Date(Date.now() - MESSAGE_DAYS * 86_400_000));
  for (const part of parts) {
    const postKey = `thread:${part.key}`;
    let [post] = await db
      .select({ id: noticeMessages.messageId })
      .from(noticeMessages)
      .where(
        and(
          eq(noticeMessages.channelId, channel.id),
          eq(noticeMessages.postKey, postKey),
          gte(noticeMessages.sentAt, keep),
        ),
      );
    for (const body of part.bodies.map((b) => mentioned(b, channel))) {
      if (post) {
        const res = await discordPost(fetchFn, `${target}?thread_id=${post.id}`, body);
        if (res.ok) continue;
        if ((await discordCode(res)) !== UNKNOWN_CHANNEL)
          throw new Error(`Discord answered ${res.status}`);
        post = undefined;
      }
      const res = await discordPost(fetchFn, `${target}?wait=true`, {
        ...body,
        thread_name: part.name.slice(0, 100),
      });
      if (!res.ok) throw new Error(`Discord answered ${res.status}`);
      // A forum post's first message is in the post (its channel).
      const made = (await res.json().catch(() => null)) as { channel_id?: string } | null;
      if (made?.channel_id) post = { id: made.channel_id };
    }
    if (!post) continue;
    const sentAt = toLocalIso();
    await db
      .insert(noticeMessages)
      .values({ channelId: channel.id, postKey, messageId: post.id, sentAt })
      .onConflictDoUpdate({
        target: [noticeMessages.channelId, noticeMessages.postKey],
        set: { messageId: post.id, sentAt },
      });
    if (part.images.length)
      await sendImages(channel, `${target}?thread_id=${post.id}`, part.images, ctx, null);
  }
  await db
    .delete(noticeMessages)
    .where(and(eq(noticeMessages.channelId, channel.id), lt(noticeMessages.sentAt, keep)));
}

/**
 * Bytes of pictures sent in one message at most: Discord takes 10 MB a message (a server without
 * boosts); Telegram's limits allow more.
 */
const IMAGE_BATCH_BYTES = { discord: 10_000_000, telegram: 20_000_000 } as const;

/**
 * A notice's pictures, after its text, in as few messages as their size allows. A picture that
 * does not go never fails the notice (its text went): the log says why.
 */
async function sendImages(
  channel: AlertChannel,
  target: string,
  images: NoticeImage[],
  ctx: AlertContext,
  token: string | null,
): Promise<void> {
  const fetchFn = ctx.fetch ?? fetch;
  const batches: NoticeImage[][] = [];
  const most = IMAGE_BATCH_BYTES[channel.kind];
  for (const img of images) {
    const last = batches.at(-1);
    const size = (last ?? []).reduce((n, i) => n + i.bytes.length, 0);
    if (last && last.length < 10 && size + img.bytes.length <= most) last.push(img);
    else batches.push([img]);
  }
  const file = (img: NoticeImage) =>
    new Blob([new Uint8Array(img.bytes)], { type: img.contentType });
  for (const batch of batches) {
    try {
      const form = new FormData();
      if (channel.kind === 'discord') {
        form.append('payload_json', JSON.stringify({ allowed_mentions: { parse: [] } }));
        batch.forEach((img, i) => form.append(`files[${i}]`, file(img), img.name));
        const res = await fetchFn(target, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`Discord answered ${res.status}`);
      } else if (token) {
        form.append('chat_id', target);
        if (batch.length === 1) {
          form.append('photo', file(batch[0]!), batch[0]!.name);
          await telegram(token, 'sendPhoto', form, fetchFn);
        } else {
          form.append(
            'media',
            JSON.stringify(batch.map((_, i) => ({ type: 'photo', media: `attach://p${i}` }))),
          );
          batch.forEach((img, i) => form.append(`p${i}`, file(img), img.name));
          await telegram(token, 'sendMediaGroup', form, fetchFn);
        }
      }
    } catch (error) {
      ctx.log?.(`alerts: pictures to ${channel.kind} not sent: ${errorText(error)}`);
    }
  }
}

/** Sends to one channel; remembers when it worked or why it failed. */
async function deliverTo(
  db: Db,
  channelId: string,
  text: string | Notice,
  ctx: AlertContext,
  style?: NoticeStyle,
) {
  const [channel] = await db.select().from(alertChannels).where(eq(alertChannels.id, channelId));
  if (!channel) return false;
  const token = channel.kind === 'telegram' ? await telegramToken(db, ctx.secret) : null;
  const now = toLocalIso();
  // The history keeps what was sent as plain text, in the person's style.
  // A history row that cannot be written never turns a delivery into a failure.
  const log = (status: AlertLogStatus, error: string | null) =>
    db
      .insert(alertLog)
      .values({
        userId: channel.userId,
        channelId: channel.id,
        channelKind: channel.kind,
        channelLabel: channel.label,
        kind: typeof text === 'string' ? null : text.kind,
        text: typeof text === 'string' ? text : plainText(text, style),
        status,
        error,
        sentAt: now,
      })
      .catch((e: unknown) => ctx.log?.(`alerts: history not written: ${errorText(e)}`));
  try {
    await deliver(db, channel, text, ctx, token, style);
    await db
      .update(alertChannels)
      .set({ lastSentAt: now, lastError: null, updatedAt: now })
      .where(eq(alertChannels.id, channel.id));
    await log('sent', null);
    return true;
  } catch (error) {
    await db
      .update(alertChannels)
      .set({ lastError: errorText(error), updatedAt: now })
      .where(eq(alertChannels.id, channel.id));
    await log('failed', errorText(error));
    ctx.log?.(`alerts: ${channel.kind} of a user failed: ${errorText(error)}`);
    return false;
  }
}

export interface AlertLogFilter {
  kind?: NoticeKind | null;
  channel?: AlertChannelKind | null;
  status?: AlertLogStatus | null;
  /** Local dates (YYYY-MM-DD), both included. */
  from?: string | null;
  to?: string | null;
  /** Older than this time (the next page). */
  before?: string | null;
  limit?: number;
}

/** A person's alert history (Settings > Alerts > History), newest first. */
export async function listAlertLog(
  db: Db,
  userId: string,
  filter: AlertLogFilter = {},
): Promise<AlertLogEntry[]> {
  return db
    .select()
    .from(alertLog)
    .where(
      and(
        eq(alertLog.userId, userId),
        filter.kind ? eq(alertLog.kind, filter.kind) : undefined,
        filter.channel ? eq(alertLog.channelKind, filter.channel) : undefined,
        filter.status ? eq(alertLog.status, filter.status) : undefined,
        filter.from ? gte(alertLog.sentAt, filter.from) : undefined,
        // The whole last day: every time on it sorts before the next day.
        filter.to ? lt(alertLog.sentAt, nextDay(filter.to)) : undefined,
        filter.before ? lt(alertLog.sentAt, filter.before) : undefined,
      ),
    )
    .orderBy(desc(alertLog.sentAt), desc(alertLog.id))
    .limit(filter.limit ?? 50);
}

const nextDay = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** Days the alert history keeps. */
export const ALERT_LOG_DAYS = 180;

/** Drops history rows older than `ALERT_LOG_DAYS` (the morning check); how many. */
export async function pruneAlertLog(db: Db, now = new Date()): Promise<number> {
  const cut = toLocalIso(new Date(now.getTime() - ALERT_LOG_DAYS * 86_400_000));
  const gone = await db
    .delete(alertLog)
    .where(lt(alertLog.sentAt, cut))
    .returning({ id: alertLog.id });
  return gone.length;
}

/** A person's style for a kind of notice (Settings > Alerts > Customize notices). */
async function styleFor(
  db: Db,
  userId: string,
  kind: NoticeKind,
): Promise<NoticeStyle | undefined> {
  const [row] = await db
    .select({ preferences: users.preferences })
    .from(users)
    .where(eq(users.id, userId));
  return row?.preferences?.notices?.styles?.[kind];
}

/** Sends a notice to every channel of a person, in their style; how many it reached. */
export async function sendToUser(
  db: Db,
  userId: string,
  notice: Notice,
  ctx: AlertContext,
): Promise<number> {
  const style = await styleFor(db, userId, notice.kind);
  let sent = 0;
  for (const c of await channelsOf(db, userId)) {
    if (await deliverTo(db, c.id, notice, ctx, style)) sent++;
  }
  return sent;
}

/** A notice of plain lines of one kind (a card each). */
const lines = (
  kind: NoticeKind,
  head: string | null,
  items: { text: string; role?: NoticeRole; url?: string | null; title?: string | null }[],
  link: string | null = null,
) => linesNotice(kind, head, items, link);

/** "Send a test" for one channel. */
export async function sendTest(db: Db, user: User, channelId: string, ctx: AlertContext) {
  const [channel] = await db
    .select({ id: alertChannels.id })
    .from(alertChannels)
    .where(and(eq(alertChannels.id, channelId), eq(alertChannels.userId, user.id)));
  if (!channel) return false;
  const texts = await textsFor(db, user, ctx);
  return deliverTo(
    db,
    channel.id,
    lines('test', null, [{ text: texts.test ?? 'Tora: test message.', role: 'info' }]),
    ctx,
    user.preferences?.notices?.styles?.test,
  );
}

/** A person's messages' language: their choice, else the app's primary. */
export async function localeFor(db: Db, user: User | null): Promise<string> {
  const languages = (await loadSourceRegistry(db)).languages;
  const chosen = alertPrefs(user?.preferences).language;
  return chosen && (chosen === languages?.primary || chosen === languages?.secondary)
    ? chosen
    : (languages?.primary ?? 'en');
}

/** A person's messages: their chosen language, else the app's primary. */
export async function textsFor(db: Db, user: User | null, ctx: AlertContext): Promise<AlertTexts> {
  const locale = await localeFor(db, user);
  // The person's own wording (Customize notices) over the app's.
  const own = user?.preferences?.notices?.texts?.[locale] ?? {};
  return { ...(await ctx.texts('en')), ...(await ctx.texts(locale)), ...own };
}

/** Amounts in the base currency, in a person's language. */
export async function moneyFor(db: Db, user: User): Promise<(minor: number) => string> {
  const [locale, registry] = await Promise.all([localeFor(db, user), loadSourceRegistry(db)]);
  const base = baseCurrency(registry);
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency: base });
  return (minor) => format.format(fromMinor(minor, base));
}

/** A condition in a few words for a message: "graded:PSA:10" -> "PSA 10". */
export const conditionWords = (bucket: string) =>
  bucket.replace(/^(graded|raw|sealed|cond):/, '').replaceAll(':', ' ');

/** Admins who want failures, with at least one channel. */
async function adminsToAlert(db: Db): Promise<User[]> {
  const admins = await db
    .select()
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt)));
  return admins.filter((a) => alertPrefs(a.preferences).failures);
}

export const linkUrl = (base: string | null, href: string | null) =>
  base && href ? `${base.replace(/\/$/, '')}${href}` : null;

/** Lines of a run's log that are only noise for a person (pnpm's wrapper, progress bars). */
const LOG_NOISE =
  /^(\$ |\[ELIFECYCLE\]|Error: ERR_PNPM|\s*[×│]|\[[█░]|Database: |collect failed \(exit|backup failed \(exit|alerts failed|\(node:\d+\) ExperimentalWarning: |\(Use `node --trace-warnings)/;

/** The line scripts/collect-cron.sh writes between the collect's lines and the backup's. */
const BACKUP_STARTS = '--- backup ---';

/**
 * Why a step stopped, from the collect log (scripts/collect-cron.sh): its last meaningful lines in
 * the run that started last (after its "=== <time>" header). Null when nothing says: a step that
 * was killed wrote no reason, and the other step's lines are not it.
 */
export function stoppedReason(log: string, step: 'collect' | 'backup'): string | null {
  const start = log.lastIndexOf('\n=== ');
  const run = (start >= 0 ? log.slice(start + 1) : log).split('\n').slice(1);
  const mark = run.indexOf(BACKUP_STARTS);
  if (step === 'backup' && mark < 0) return null;
  const lines = (
    step === 'backup' ? run.slice(mark + 1) : run.slice(0, mark < 0 ? undefined : mark)
  )
    .map((l) => l.trim())
    .filter((l) => l && !LOG_NOISE.test(l));
  const reason = lines.slice(-2).join(' ');
  return reason ? reason.slice(0, 300) : null;
}

/** The reason when the log says none. 128 + 9: killed, on a server almost always for lack of memory. */
export const exitReason = (code: number) =>
  code === 137 ? 'exit code 137 (killed, probably out of memory)' : `exit code ${code}`;

/** Lines of a self check message; the first 10, then how many more (the link shows them all). */
const DATA_CHECK_LINES = 10;

/** The card about a failed (or missed) run, in one person's language. */
function failureCard(
  t: AlertTexts,
  entry: Activity,
  base: string | null,
  money: (minor: number) => string,
): { text: string; role: NoticeRole; url: string | null } {
  const d = entry.detail as Record<string, unknown>;
  const lines: string[] = [];
  if (entry.kind === 'collect') {
    lines.push(
      d.exitCode
        ? fillText(t.collectStopped!, {
            code: Number(d.exitCode),
            reason: String(d.error ?? `exit code ${Number(d.exitCode)}`),
          })
        : t.collectFailed!,
    );
    for (const s of (d.sources as { source: string; status: string }[] | undefined) ?? []) {
      if (s.status !== 'ok')
        lines.push(
          fillText(t.sourceLine!, {
            source: s.source,
            status: t[`status_${s.status}`] ?? s.status,
          }),
        );
    }
    if (t.logHint) lines.push(t.logHint);
  } else if (entry.kind === 'backup') {
    lines.push(fillText(t.backupFailed!, { error: String(d.error ?? '') }));
  } else if (entry.kind === 'check') {
    if (entry.action === 'listings_gone') {
      const listings = (d.listings as { source: string; name: string; error: string }[]) ?? [];
      lines.push(fillText(t.listingsGone!, { count: listings.length }));
      for (const l of listings.slice(0, 20))
        lines.push(
          fillText(t.listingGoneLine!, { source: l.source, name: l.name, error: l.error }),
        );
    } else if (entry.action === 'quiet_source') {
      lines.push(fillText(t.sourceQuiet!, { sources: ((d.sources as string[]) ?? []).join(', ') }));
    } else if (entry.action === 'self_check') {
      lines.push(fillText(t.selfCheck!, { items: ((d.fixed as string[]) ?? []).join(', ') }));
    } else if (entry.action === 'data_check') {
      const findings = (d.findings as DataCheckDescribed[]) ?? [];
      lines.push(t.dataCheckTitle!);
      for (const f of findings.slice(0, DATA_CHECK_LINES)) {
        const line = dataCheckLine(f, money, conditionWords);
        lines.push(fillText(t[line.key]!, line.params));
      }
      if (findings.length > DATA_CHECK_LINES) {
        lines.push(fillText(t.dataCheckMore!, { count: findings.length - DATA_CHECK_LINES }));
      }
    } else if (entry.action === 'data_check_failed') {
      lines.push(
        d.since
          ? fillText(t.dataCheckStopped!, { day: String(d.since), days: Number(d.days ?? 0) })
          : fillText(t.dataCheckFailed!, { error: String(d.error ?? '') }),
      );
    } else if (entry.action === 'db_budget') {
      const millions = (n: unknown) => (Number(n ?? 0) / 1e6).toFixed(1);
      lines.push(
        fillText(t.dbBudget!, {
          read: millions(d.read),
          projected: millions(d.projected),
          budget: millions(d.budget),
        }),
      );
    } else {
      const params = {
        hours: Number(d.hours ?? 0),
        last: d.last ? shortTime(String(d.last)) : '-',
      };
      lines.push(fillText(entry.action === 'no_backup' ? t.noBackup! : t.noCollect!, params));
    }
  }
  return {
    text: lines.join('\n'),
    role:
      entry.kind === 'check' &&
      entry.action !== 'self_check' &&
      entry.action !== 'data_check_failed'
        ? 'warning'
        : 'bad',
    url: linkUrl(base, entry.href),
  };
}

/**
 * Sends failed collects and backups (and missed-run checks) not alerted yet to admins, at most
 * once a day per kind (the schedule retries every hour); marks them alerted. One call at a time
 * (`FAILURE_LEASE_KEY`, as the watch alerts): the morning check and a collect's after-run may
 * overlap, and both would send the same entries before either marked them. A call that gives up
 * waiting sends nothing; the entries stay unmarked for the next. Known limit: an admin whose send
 * stalled past the lease (over about 11 minutes) may get an entry twice from the pass that took over.
 */
export async function alertFailures(
  db: Db,
  ctx: AlertContext,
  since: string,
  options: LeaseOptions = {},
): Promise<number> {
  const lease = await holdLease(db, FAILURE_LEASE_KEY, options);
  if (!lease) {
    ctx.log?.('failure alerts: skipped, another pass running');
    return 0;
  }
  try {
    return await failurePass(db, ctx, since, lease);
  } finally {
    await lease.release();
  }
}

export const FAILURE_LEASE_KEY = 'failureAlertLease';

async function failurePass(
  db: Db,
  ctx: AlertContext,
  since: string,
  lease: Lease,
): Promise<number> {
  // A day back at least: an entry no channel took (all down) is sent by a later call, whose own
  // `since` is newer.
  const dayBack = toLocalIso(new Date(Date.now() - 24 * 3_600_000));
  const from = dayBack < since ? dayBack : since;
  const entries = (
    await Promise.all(
      (['collect', 'backup', 'check'] as const).map((kind) =>
        unalerted(db, { kind, userId: null, since: from }),
      ),
    )
  )
    .flat()
    // Listings set aside, quiet sources and odd data are not a failure of a run, but someone must
    // look.
    .filter(
      (e) =>
        e.level === 'failed' ||
        e.action === 'listings_gone' ||
        e.action === 'quiet_source' ||
        e.action === 'data_check',
    );
  if (entries.length === 0) return 0;
  const today = localDate();
  const sentToday = (await readSetting<Record<string, string>>(db, 'alertsSentToday')) ?? {};
  const capKey = (e: Activity) => (e.action ? `${e.kind}:${e.action}` : e.kind);
  // The self check tells a finding once and never again, so its cap goes by the morning an entry
  // belongs to: yesterday's going out late must not use up today's, which would be lost for good.
  const capDay = (e: Activity) => (e.action === 'data_check' ? e.occurredAt.slice(0, 10) : today);
  const toSend = entries.filter((e) => sentToday[capKey(e)] !== capDay(e));
  let sent = 0;
  if (toSend.length) {
    const base = await appUrl(db);
    let reachable = false;
    for (const admin of await adminsToAlert(db)) {
      // Another pass took over (this one ran past its lease): it sends what is left unmarked.
      if (!(await lease.renew())) {
        ctx.log?.('failure alerts: stopped, another pass took over');
        return sent;
      }
      if ((await channelsOf(db, admin.id)).length) reachable = true;
      const t = await textsFor(db, admin, ctx);
      const money = await moneyFor(db, admin);
      sent += await sendToUser(
        db,
        admin.id,
        lines(
          'admin',
          null,
          toSend.map((e) => failureCard(t, e, base, money)),
        ),
        ctx,
      );
    }
    // Every channel failed: not marked, so the next run tries again (no admin with a channel:
    // nothing to try again).
    if (reachable && sent === 0) {
      await markAlerted(
        db,
        entries.filter((e) => !toSend.includes(e)).map((e) => e.id),
      );
      return 0;
    }
    for (const e of toSend) {
      const stamped = sentToday[capKey(e)];
      if (!stamped || stamped < capDay(e)) sentToday[capKey(e)] = capDay(e);
    }
    await saveSetting(db, 'alertsSentToday', sentToday);
  }
  await markAlerted(
    db,
    entries.map((e) => e.id),
  );
  return sent;
}

/**
 * Daytime reads (S36 B4): a marketplace that refused or stopped, and a job runner that could not
 * run, to admins at once (scripts/market-jobs-cron.sh, after every run; `after-run` catches up).
 * Entries of the last 7 days not alerted yet; marked unless every channel failed.
 */
export async function alertMarketRefusals(
  db: Db,
  ctx: AlertContext,
  now = new Date(),
): Promise<number> {
  const since = toLocalIso(new Date(now.getTime() - 7 * 86_400_000));
  const entries = (await unalerted(db, { kind: 'admin', since })).filter((e) =>
    MARKET_ALERT_ACTIONS.includes(e.action ?? ''),
  );
  if (entries.length === 0) return 0;
  const base = await appUrl(db);
  let sent = 0;
  let reachable = false;
  for (const admin of await adminsToAlert(db)) {
    if ((await channelsOf(db, admin.id)).length) reachable = true;
    const t = await textsFor(db, admin, ctx);
    const items = entries.map((e) => {
      const d = (e.detail ?? {}) as Record<string, string | number | null>;
      const text = fillText(t[e.action!] ?? e.action!, {
        source: d.source ?? '',
        perDay: d.perDay ?? '',
        at: d.waitUntil ? shortTime(String(d.waitUntil)) : '',
        error: d.error ?? '',
      });
      return { text, role: 'bad' as const, url: linkUrl(base, e.href) };
    });
    sent += await sendToUser(db, admin.id, lines('admin', null, items), ctx);
  }
  if (reachable && sent === 0) return 0;
  await markAlerted(
    db,
    entries.map((e) => e.id),
  );
  return sent;
}

/**
 * Failed steps where the server never left `from`: their own activity action and text (the
 * generic ones say it went back). `ci`: GitHub CI failed on the new version; `uncommitted`: the
 * repo had uncommitted changes, so the update was refused.
 */
const STAYED: Record<string, { action: string; text: string }> = {
  ci: { action: 'serverUpdateCiFailed', text: 'updateCiFailed' },
  uncommitted: { action: 'serverUpdateRefused', text: 'updateRefused' },
};

/** What GitHub said while a new version waited for its CI run. */
export type UpdateWaitStatus = 'pending' | 'unknown';

/**
 * A server's automatic update (its update script, `pnpm alerts update`): in the activity log; a
 * failure goes to admins at once (the server went back to the version before, or never left it:
 * STAYED). `waiting`: the server has gone 24 h without updating while GitHub CI was not green
 * (the script asks once per wait); it keeps running `from`. `retry`: the script trying again an
 * alert no channel took: the activity entry is written only if the last one of its kind is not
 * this same update. Returns the messages sent and the channels that failed (the script tries
 * again when every one failed).
 */
export async function alertServerUpdate(
  db: Db,
  ctx: AlertContext,
  update: {
    from: string;
    to: string;
    failed: string | null;
    waiting?: UpdateWaitStatus | null;
    retry?: boolean;
  },
): Promise<{ sent: number; failed: number }> {
  const { from, to, failed, waiting } = update;
  const stayed = failed ? STAYED[failed] : undefined;
  const action = waiting
    ? 'serverUpdateWaiting'
    : failed
      ? (stayed?.action ?? 'serverUpdateFailed')
      : 'serverUpdate';
  const last = update.retry ? await lastActivity(db, 'admin', { action }) : null;
  if (!last || last.detail.from !== from || last.detail.to !== to) {
    await recordActivity(db, {
      kind: 'admin',
      action,
      level: waiting ? 'problem' : failed ? 'failed' : 'ok',
      detail: { ...(failed ? { step: failed } : {}), from, to },
      href: '/settings/activity',
    });
  }
  if (!failed && !waiting) return { sent: 0, failed: 0 };
  let sent = 0;
  let tried = 0;
  for (const admin of await adminsToAlert(db)) {
    tried += (await channelsOf(db, admin.id)).length;
    const t = await textsFor(db, admin, ctx);
    const line = waiting
      ? {
          text: fillText(t.updateWaiting!, {
            to,
            from,
            status: (waiting === 'pending' ? t.ciPending : t.ciUnknown) ?? waiting,
          }),
          role: 'warning' as const,
        }
      : {
          text: fillText(t[stayed?.text ?? 'updateFailed']!, { step: failed!, from, to }),
          role: 'bad' as const,
        };
    sent += await sendToUser(db, admin.id, lines('admin', null, [line]), ctx);
  }
  return { sent, failed: tried - sent };
}

/**
 * Something a server's own scripts noticed (a private ops script: its address stopped answering
 * and was set up again, ...): in the activity log, and with `tell` to admins at once (the text as
 * the script wrote it).
 */
export async function alertServerEvent(
  db: Db,
  ctx: AlertContext,
  event: {
    title: string;
    text?: string | null;
    level: 'ok' | 'problem' | 'failed';
    tell?: boolean;
  },
): Promise<number> {
  const { title, text, level, tell } = event;
  await recordActivity(db, {
    kind: 'admin',
    action: 'serverEvent',
    level,
    detail: { event: title, ...(text ? { text } : {}) },
    href: '/settings/activity',
  });
  if (!tell) return 0;
  let sent = 0;
  for (const admin of await adminsToAlert(db)) {
    sent += await sendToUser(
      db,
      admin.id,
      lines('admin', null, [
        {
          text: `Tora: ${title}${text ? `. ${text}` : ''}`,
          role: level === 'failed' ? 'bad' : 'info',
        },
      ]),
      ctx,
    );
  }
  return sent;
}

/** Why a sign-in failed: told to the account's channels, never on the page (2026-10-30). */
export type LoginFailureReason =
  'password' | 'disabled' | 'notSetUp' | 'devices' | 'code' | 'locked' | 'unknownUser';

/**
 * At most one sign-in alert per account in this time (failures with the right password apart,
 * so they are never held behind a wrong one; one more for unknown names); the rest counted. Kept
 * in the server process: one process on a self-hosted server; on a hosting platform each
 * instance keeps its own, so more may go out there.
 */
export const LOGIN_ALERT_QUIET_MS = 15 * 60_000;
const loginAlerted = new Map<string, { at: number; held: number }>();

/**
 * A failed sign-in (2026-10-30): the page says only that it failed; the reason, where it came
 * from and when go to the account's channels (an account without channels, a disabled one or an
 * unknown name: to admins). One message per account per 15 minutes, the ones held back counted
 * in the next (the lockout caps attempts, not "too many attempts" answers).
 */
export async function alertLoginFailure(
  db: Db,
  ctx: AlertContext,
  failure: {
    reason: LoginFailureReason;
    userId: string | null;
    /** As typed (normalized). */
    username: string;
    ip: string;
    device: string;
    /** For `devices`: the account's devices now. */
    devices?: string[];
    /** The password was right (a failure after it): someone else may know it. */
    passwordKnown: boolean;
  },
  now = new Date(),
): Promise<number> {
  const key = `${failure.userId ?? ''}${failure.passwordKnown ? ':known' : ''}`;
  const last = loginAlerted.get(key);
  if (last && now.getTime() - last.at < LOGIN_ALERT_QUIET_MS) {
    last.held++;
    return 0;
  }
  const held = last?.held ?? 0;
  loginAlerted.set(key, { at: now.getTime(), held: 0 });

  const user = failure.userId ? await getUserById(db, failure.userId) : null;
  const text = (t: AlertTexts) => {
    const why = fillText(t[`login_${failure.reason}`] ?? failure.reason, {
      devices: (failure.devices ?? []).join(', '),
    });
    return [
      fillText(t.loginFailed ?? 'Tora: a sign-in to {user} failed: {why}', {
        // A name nobody has, as its length only: it may be a password typed in the name field.
        user: user
          ? user.username
          : fillText(t.loginUnknownName ?? 'a name of {n} characters', {
              n: [...failure.username].length,
            }),
        why,
      }),
      fillText(t.loginFrom ?? 'From {ip} ({device}), {at}.', {
        ip: failure.ip,
        device: failure.device,
        at: shortTime(toLocalIso(now)),
      }),
      held ? fillText(t.loginHeld ?? '{n} more failed since the last message.', { n: held }) : '',
      // The password was right: someone else knowing it is the urgent case. Admins told for
      // someone else get their own advice.
      user
        ? ((failure.passwordKnown
            ? own
              ? t.loginPasswordKnown
              : t.loginPasswordKnownAdmin
            : own
              ? t.loginNotYou
              : '') ?? '')
        : '',
    ]
      .filter(Boolean)
      .join(' ');
  };
  let own = false;
  const send = async (to: User) => {
    own = to.id === user?.id;
    return sendToUser(
      db,
      to.id,
      lines('admin', null, [{ text: text(await textsFor(db, to, ctx)), role: 'bad' }]),
      ctx,
    );
  };

  if (user && !user.disabledAt) {
    const sent = await send(user);
    if (sent) return sent;
  }
  let sent = 0;
  for (const admin of await adminsToAlert(db)) sent += await send(admin);
  return sent;
}

/** Hours without a run before the daily check says so. */
const MISSED_HOURS = 26;

/**
 * The app's daily check: when no collect or no backup was recorded for over a day (the PC is
 * off, or its schedule stopped), the database's month heads past its budget, or a source's runs
 * suddenly find nothing, records it and alerts admins. Nothing before the first run.
 */
export async function checkMissedRuns(
  db: Db,
  ctx: AlertContext,
  now = new Date(),
): Promise<string[]> {
  const missed: string[] = [];
  // Tora's check of its own data (S30), first and on its own: nothing else here can stop it, and
  // its failing is said, never a quiet pass. Sent by `alertFailures` below, or the next run's.
  try {
    if ((await runDataCheck(db, now))?.length) missed.push('data_check');
  } catch (error) {
    ctx.log?.(`alerts: self check failed: ${errorText(error)}`);
    await recordActivity(db, {
      kind: 'check',
      action: 'data_check_failed',
      level: 'failed',
      detail: { error: errorText(error) },
      href: DATA_CHECK_HREF,
    }).catch((e: unknown) => ctx.log?.(`alerts: self check not recorded: ${errorText(e)}`));
    missed.push('data_check_failed');
  }
  // Whatever fails below, what was recorded above still goes out, and the failure still surfaces.
  try {
    for (const kind of ['collect', 'backup'] as const) {
      const last = await lastActivity(db, kind);
      if (!last) continue;
      const hours = Math.floor((now.getTime() - Date.parse(last.occurredAt)) / 3_600_000);
      if (hours < MISSED_HOURS) continue;
      // Once a day, even when the check runs twice.
      const said = await lastActivity(db, 'check', { action: `no_${kind}` });
      if (said && now.getTime() - Date.parse(said.occurredAt) < 20 * 3_600_000) continue;
      await recordActivity(db, {
        kind: 'check',
        action: `no_${kind}`,
        level: 'failed',
        detail: { last: last.occurredAt, hours },
        href: kind === 'collect' ? '/settings/collectors' : '/settings/activity',
      });
      missed.push(kind);
    }
    // The hosted database's rows read this month against the admin's budget (S19).
    if (await checkDbBudget(db, now)) missed.push('db_budget');
    // Sources whose runs suddenly find nothing (S15), once a day while they stay quiet.
    const quiet = await quietSources(db, now);
    const said = quiet.length ? await lastActivity(db, 'check', { action: 'quiet_source' }) : null;
    if (quiet.length && !(said && now.getTime() - Date.parse(said.occurredAt) < 20 * 3_600_000)) {
      await recordActivity(db, {
        kind: 'check',
        action: 'quiet_source',
        level: 'problem',
        detail: { sources: quiet },
        href: '/settings/collectors',
      });
      missed.push('quiet_source');
    }
  } catch (error) {
    // Said here too: a failure in `alertFailures` below would replace this one.
    ctx.log?.(`alerts: morning check failed: ${errorText(error)}`);
    throw error;
  } finally {
    // A short wait at most: the hosted daily job is killed at 60 s and sends the summaries after
    // this; a pass still holding the lease sends these entries, or the next call does.
    await alertFailures(db, ctx, toLocalIso(new Date(now.getTime() - 3_600_000)), {
      maxWaitMs: MISSED_RUNS_LEASE_WAIT_MS,
    });
  }
  return missed;
}

/** How long the morning check waits for another failure alert pass (`checkMissedRuns`). */
export const MISSED_RUNS_LEASE_WAIT_MS = 20_000;

/** The morning check's hour on a long-lived server (app time). */
export const MORNING_CHECK_HOUR = 8;

/**
 * The morning check on a long-lived server (a self-hosted app; a hosted one has its cron job):
 * once a day from 08:00 app time, the "nothing ran" checks and the daily summaries. True when it
 * ran now.
 */
export async function morningCheck(db: Db, ctx: AlertContext, now = new Date()): Promise<boolean> {
  const local = toLocalIso(now);
  if (Number(local.slice(11, 13)) < MORNING_CHECK_HOUR) return false;
  const day = local.slice(0, 10);
  if ((await readSetting<string>(db, 'morningCheckDay')) === day) return false;
  await saveSetting(db, 'morningCheckDay', day);
  // One step failing never skips the others (the day is already marked done); the first error
  // is thrown after them, for the caller's log.
  const steps = [
    ['missed runs', () => checkMissedRuns(db, ctx, now)],
    ['summaries', () => sendSummaries(db, ctx, now)],
    ['history', () => pruneAlertLog(db, now)],
  ] as const;
  let failed: unknown = null;
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      ctx.log?.(`alerts: morning check (${name}) failed: ${errorText(error)}`);
      failed ??= error;
    }
  }
  if (failed) throw failed;
  return true;
}

/** Hours between two summaries of one person (the PC and the app's check may both try). */
export const SUMMARY_GAP_HOURS = 20;

/** Rows of an import that were not added: already in Tora, left out, or with a problem. */
function notAdded(entry: Activity) {
  const o = ((entry.detail as Record<string, unknown>).outcomes ?? {}) as Record<string, number>;
  return {
    existing: o.existing ?? 0,
    skipped: o.skipped ?? 0,
    problem: o.problem ?? 0,
    imported: o.imported ?? 0,
  };
}

/**
 * The daily summary of each person with a channel: their imports since the last summary that did
 * not add every row, and how much waits on their Actions page. Nothing to say, nothing sent.
 */
export async function sendSummaries(db: Db, ctx: AlertContext, now = new Date()): Promise<number> {
  const state = (await readSetting<Record<string, string>>(db, 'alertSummaries')) ?? {};
  // Sharp drops already shown: person -> item and condition -> day.
  const dropsShown =
    (await readSetting<Record<string, Record<string, string>>>(db, 'alertDrops')) ?? {};
  // Game wishes' events already told: person -> wish -> keys (`wish-summary.ts`).
  const wishShown = (await readSetting<Record<string, WishTold>>(db, WISH_SHOWN_KEY)) ?? {};
  const wishBefore = JSON.stringify(wishShown);
  const base = await appUrl(db);
  let sent = 0;
  const people = await db.select().from(users).where(isNull(users.disabledAt));
  for (const user of people) {
    if ((await channelsOf(db, user.id)).length === 0) continue;
    const last = state[user.id];
    if (last && now.getTime() - Date.parse(last) < SUMMARY_GAP_HOURS * 3_600_000) continue;
    const prefs = alertPrefs(user.preferences);
    const t = await textsFor(db, user, ctx);
    const cards: { text: string; role?: NoticeRole; url?: string | null; title?: string | null }[] =
      [];
    const imports: Activity[] = [];
    if (prefs.imports) {
      const since = last ?? toLocalIso(new Date(now.getTime() - 86_400_000));
      for (const e of await db
        .select()
        .from(activity)
        .where(
          and(
            eq(activity.kind, 'import'),
            eq(activity.userId, user.id),
            isNull(activity.alertedAt),
            gte(activity.occurredAt, since),
          ),
        )
        .orderBy(activity.occurredAt)) {
        imports.push(e);
        const n = notAdded(e);
        if (n.existing + n.skipped + n.problem === 0) continue;
        cards.push({
          text: fillText(t.summaryImport!, {
            method: t[`method_${e.action}`] ?? e.action ?? '',
            ...n,
          }),
          role: 'info',
          url: linkUrl(base, e.href),
        });
      }
    }
    if (prefs.actions) {
      const items = await pendingActions(db, user.id, user.noticeLevels, {
        admin: user.role === 'admin',
      });
      const count = actionTotal(items);
      if (count) {
        cards.push({
          text: fillText(t.summaryActions!, { count }),
          role: 'info',
          url: linkUrl(base, '/actions'),
        });
      }
      // Admins: items whose page is gone, until someone links a new one (S10).
      const gone = user.role === 'admin' ? (await productsWithBrokenListings(db)).length : 0;
      if (gone) {
        cards.push({
          text: fillText(t.summaryGone!, { count: gone }),
          role: 'warning',
          url: linkUrl(base, '/actions'),
        });
      }
    }
    const drops = prefs.drops ? await sharpDrops(db, user.id, dropsShown[user.id] ?? {}, now) : [];
    if (drops.length) {
      const money = await moneyFor(db, user);
      cards.push({
        title: t.summaryDrops ?? 'Sharp drops (15% or more in a week):',
        text: drops
          .map(
            (d) =>
              fillText(t.summaryDrop ?? '{name}: {price}, {pct} in 7 days', {
                name: d.product.name + (d.bucket ? ` (${conditionWords(d.bucket)})` : ''),
                price: money(d.fair),
                pct: `${Math.round(d.change * 100)}%`,
              }) + (base ? `\n${linkUrl(base, `/products/${d.product.id}`)}` : ''),
          )
          .join('\n'),
        role: 'warning',
      });
    }
    // Game wishes (S36 C3, C4), for people with buy alerts on (the spec's "Assumed"). An error there
    // leaves out only this person's wish part (fix round 1, item 1): the rest of their summary goes
    // as before the part existed, their wish memory stays as it was, the others go on. No wish part
    // and nothing thrown (buy alerts off, no game wish left): the memory goes, so an event that
    // ended meanwhile is told again (item 7).
    let wish: Awaited<ReturnType<typeof wishPart>> = null;
    let wishFailed = false;
    if (prefs.buy) {
      try {
        wish = await wishPart(db, user, t, wishShown[user.id] ?? {}, now, base);
      } catch (error) {
        wishFailed = true;
        ctx.log?.(`alerts: a person's wishes left out of the summary: ${errorText(error)}`);
      }
    }
    if (wish) {
      if (Object.keys(wish.told).length) wishShown[user.id] = wish.told;
      else delete wishShown[user.id];
      if (wish.card) cards.push(wish.card);
    } else if (!wishFailed) delete wishShown[user.id];
    if (cards.length === 0) continue;
    const delivered = await sendToUser(db, user.id, lines('summary', t.summaryTitle!, cards), ctx);
    if (delivered === 0) continue;
    if (wish?.card) wishShown[user.id] = wish.withNew;
    sent += delivered;
    state[user.id] = toLocalIso(now);
    if (drops.length) {
      const today = localDate(now);
      dropsShown[user.id] = {
        ...dropsShown[user.id],
        ...Object.fromEntries(drops.map((d) => [d.key, today])),
      };
    }
    await markAlerted(
      db,
      imports.map((e) => e.id),
    );
  }
  await saveSetting(db, 'alertSummaries', state);
  await saveSetting(db, 'alertDrops', dropsShown);
  if (JSON.stringify(wishShown) !== wishBefore) await saveSetting(db, WISH_SHOWN_KEY, wishShown);
  return sent;
}

const WISH_SHOWN_KEY = 'alertWishShown';
/** How long a fact recorded on a wished game is news for the summary (S36 C3; to start). */
const WISH_FACT_NEWS_MS = 3 * 86_400_000;

/**
 * A person's "Wishes" card: one line per game wish with something new (its name, the condition
 * when the item has several wishes, the new events, the link to its page). `told` is the memory
 * pruned to what is still true; `withNew` the memory once this card is delivered.
 */
async function wishPart(
  db: Db,
  user: User,
  t: AlertTexts,
  told: WishTold,
  now: Date,
  base: string | null,
) {
  // One small read first: a person with no wish on a game item reads nothing more (fix round 1,
  // item 2); a game item can still turn out not a game (its rules), which the view tells.
  const ids = (
    await db
      .select({ id: watches.id })
      .from(watches)
      .innerJoin(products, eq(products.id, watches.productId))
      .where(and(eq(watches.userId, user.id), eq(products.category, 'game')))
  ).map((r) => r.id);
  if (!ids.length) return null;
  const views = [...(await wishViews(db, user.id, ids, { now, detail: true })).values()];
  if (!views.some((v) => v.state !== 'not_game')) return null;
  const [money, registry] = await Promise.all([moneyFor(db, user), loadSourceRegistry(db)]);
  const label = new Map(registry.sources.map((s) => [s.key, s.label] as const));
  // A recorded fact is news for 3 days and told once in them (the memory's key), whatever became of
  // the summaries in between: one that failed or left the wishes out does not lose it.
  const since = toLocalIso(new Date(now.getTime() - WISH_FACT_NEWS_MS));
  const part = wishSummary(views, told, (v) =>
    wishEvents(v, since, t, money, (s) => label.get(s) ?? s),
  );
  const card = part.lines.length
    ? {
        title: t.summaryWishes ?? 'Wishes:',
        text: part.lines
          .map(({ view, texts }) => {
            const several = views.filter((v) => v.product.id === view.product.id).length > 1;
            const name =
              view.product.name +
              (several && view.watch.bucket ? ` (${conditionWords(view.watch.bucket)})` : '');
            const url = linkUrl(base, `/watchlist/${view.watch.id}`);
            return `${name}: ${texts.join('; ')}` + (url ? `\n${url}` : '');
          })
          .join('\n'),
        role: 'info' as NoticeRole,
      }
    : null;
  return { card, told: part.told, withNew: part.withNew };
}

/**
 * A watch's alert memory, read back. A game's target state may still carry `checked` (S36 A2),
 * written before game wishes got their own pass (S36 C3); nothing here reads a game's now.
 */
type WatchAlertState = { zone?: AlertState; target?: AlertState & { checked?: true } };

/**
 * Watched items' alerts, at once after the nightly collect (S9 part 5): a watch whose verdict
 * turned Good price (by its person's strategy; with little data only when the watch allows it),
 * and a watch whose lowest ask went under its target. Each again only after 14 days out. Only
 * today's numbers count (a collect that failed says nothing). Every watch's memory is kept up to
 * date, also for people without a channel or with these alerts off, so turning them on later
 * does not send old news; a watch whose alert no channel took keeps its old memory (tried again).
 * One pass at a time (`WATCH_LEASE_KEY`): two collects ending close together would otherwise both
 * read the memory before either wrote it, and send the same alert twice.
 */
export async function sendWatchAlerts(
  db: Db,
  ctx: AlertContext,
  now = new Date(),
  options: LeaseOptions = {},
): Promise<{ sent: number; alerts: number }> {
  const lease = await holdLease(db, WATCH_LEASE_KEY, options);
  if (!lease) {
    // The other pass is still going: it tells what it read (A15).
    ctx.log?.('watch alerts: skipped, another pass running');
    return { sent: 0, alerts: 0 };
  }
  try {
    return await watchAlertPass(db, ctx, now, lease, options.clock ?? Date.now);
  } finally {
    await lease.release();
  }
}

export const WATCH_LEASE_KEY = 'watchAlertLease';

async function watchAlertPass(
  db: Db,
  ctx: AlertContext,
  now: Date,
  lease: Lease,
  clock: () => number,
): Promise<{ sent: number; alerts: number }> {
  const today = localDate(now);
  const rows = await db
    .select({
      watch: watches,
      product: products,
      user: users,
      raw: sql<string | null>`${watches.alertState}`,
    })
    .from(watches)
    .innerJoin(products, eq(products.id, watches.productId))
    .innerJoin(users, eq(users.id, watches.userId))
    .where(isNull(users.disabledAt));
  if (rows.length === 0) return { sent: 0, alerts: 0 };
  const ids = [...new Set(rows.map((r) => r.product.id))];
  const [stats, supply, checks] = await Promise.all([
    latestSignals(
      db,
      rows.map((r) => ({ productId: r.product.id, bucket: r.watch.bucket || null })),
      now,
    ),
    currentSupply(db, ids, now),
    askChecks(
      db,
      rows.map((r) => r.product),
    ),
  ]);
  const base = await appUrl(db);
  const sourceLabel = new Map(
    (await loadSourceRegistry(db)).sources.map((s) => [s.key, s.label] as const),
  );
  const byUser = new Map<
    string,
    {
      user: User;
      items: BuyAlertData[];
      states: { watch: Watch; raw: string | null; state: WatchAlertState }[];
    }
  >();
  const reachable = new Map<string, boolean>();
  let alerts = 0;
  // Renewed at most once a minute while reading (each watch may cost a few reads), and before each
  // person's message; a lease another pass took stops this one (what it held back goes next time).
  let renewed = clock();
  const stillOurs = async (every: number) => {
    if (clock() - renewed < every) return true;
    renewed = clock();
    if (await lease.renew()) return true;
    ctx.log?.('watch alerts: stopped, another pass took over');
    return false;
  };
  for (const { watch, product, user, raw } of rows) {
    // Nothing was sent: no alerts to count for the after-run's log (fix round 1, item 6).
    if (!(await stillOurs(60_000))) return { sent: 0, alerts: 0 };
    // A wish on a game alerts by its own rules (S36 C3, `sendWishAlerts`): no zone, no target.
    if (checks.isGame(product.id)) continue;
    const state: WatchAlertState = { ...(watch.alertState ?? {}) };
    const signal = stats.get(`${product.id}|${watch.bucket}`);
    const fresh = signal?.day === today ? (signal.stats as SignalStats) : null;
    const items: BuyAlertData[] = [];
    const money = await moneyFor(db, user);
    const name =
      product.name +
      (rows.filter((r) => r.user.id === user.id && r.product.id === product.id).length > 1 &&
      watch.bucket
        ? ` (${conditionWords(watch.bucket)})`
        : '');
    const href = `/products/${product.id}/buy${watch.bucket ? `?condition=${encodeURIComponent(watch.bucket)}` : ''}`;
    if (fresh) {
      const j = judge(fresh, strategyOf(user.preferences, productClass(product)));
      const good = j.verdict === 'good' && (watch.alertLimited || j.limited.length === 0);
      const step = stepAlert(state.zone, good, today);
      state.zone = step.state;
      if (step.send && fresh.fair !== null && j.zone.top !== null) {
        items.push({
          name,
          zone: {
            price: money(fresh.fair),
            zone: money(j.zone.top),
            limited: j.limited.length > 0,
          },
          url: linkUrl(base, href),
        });
      }
    }
    // Today's asks only: a source that read nothing tonight says nothing. An ask under half the
    // fair value is more likely something else (parts, one pack), as on Opportunities (S27);
    // without a fair value every ask counts.
    const fair = (signal?.stats as SignalStats | undefined)?.fair ?? null;
    const todays = (supply.get(product.id) ?? []).filter(
      (r) =>
        r.day === today &&
        (fair === null || r.lowestAskBase === null || r.lowestAskBase >= fair * ASK_FLOOR),
    );
    const ask = lowestAsk(checks.usable(todays), watch.bucket);
    if (watch.targetPriceBase && ask) {
      const under = ask.lowestAskBase !== null && ask.lowestAskBase <= watch.targetPriceBase;
      const step = stepAlert(state.target, under, today);
      state.target = step.state;
      if (step.send) {
        items.push({
          name,
          target: {
            price: money(ask.lowestAskBase!),
            source: sourceLabel.get(ask.source) ?? ask.source,
            target: money(watch.targetPriceBase),
          },
          url: ask.url ?? linkUrl(base, href),
        });
      }
    }
    const changed = JSON.stringify(state) !== JSON.stringify(watch.alertState ?? {});
    const buy = items.length > 0 && alertPrefs(user.preferences).buy;
    if (buy && !reachable.has(user.id)) {
      reachable.set(user.id, (await channelsOf(db, user.id)).length > 0);
    }
    // A watch with an alert for someone with a channel keeps its old memory until a channel took
    // the alert (a failed send goes again on a rerun); every other watch's memory is kept now.
    const held = buy && reachable.get(user.id) === true;
    if (changed && !held) await saveWatchState(db, watch, raw, state);
    if (!buy) continue;
    alerts += items.length;
    const entry = byUser.get(user.id) ?? { user, items: [], states: [] };
    entry.items.push(...items);
    if (changed && held) entry.states.push({ watch, raw, state });
    byUser.set(user.id, entry);
  }
  let sent = 0;
  for (const { user, items, states } of byUser.values()) {
    if (!(await stillOurs(0))) break;
    const t = await textsFor(db, user, ctx);
    const delivered = await sendToUser(db, user.id, buyNotice(t, items), ctx);
    if (delivered === 0) continue;
    sent += delivered;
    for (const s of states) await saveWatchState(db, s.watch, s.raw, s.state);
  }
  return { sent, alerts };
}

/**
 * Writes a watch's alert memory by compare-and-set on what the pass read (A14, as the wish pass's
 * `writeIfSame`): a save during the pass (a new target or condition restarts that memory) stands.
 * One that left the condition and the zone memory as read (a note, a NULL memory saved as the
 * empty one, a new target) keeps the pass's zone part, written on its fresh text once, so a Good
 * price alert sent during the save is not sent again; the target part only when the target and
 * its memory are as read too. Any other miss is skipped; the next pass computes again.
 */
async function saveWatchState(
  db: Db,
  watch: Watch,
  raw: string | null,
  state: WatchAlertState,
): Promise<void> {
  const write = async (
    from: string | null,
    alertState: Watch['alertState'],
    price: number | null = watch.targetPriceBase,
  ) =>
    (
      await db
        .update(watches)
        .set({ alertState })
        .where(
          and(
            eq(watches.id, watch.id),
            sql`${watches.alertState} IS ${from}`,
            sql`${watches.targetPriceBase} IS ${price}`,
            eq(watches.bucket, watch.bucket),
          ),
        )
        .returning({ id: watches.id })
    ).length > 0;
  if (await write(raw, state)) return;
  const [fresh] = await db
    .select({
      raw: sql<string | null>`${watches.alertState}`,
      state: watches.alertState,
      price: watches.targetPriceBase,
      bucket: watches.bucket,
    })
    .from(watches)
    .where(eq(watches.id, watch.id));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!fresh || fresh.bucket !== watch.bucket || !same(fresh.state?.zone, watch.alertState?.zone))
    return;
  const sameTarget =
    fresh.price === watch.targetPriceBase && same(fresh.state?.target, watch.alertState?.target);
  await write(
    fresh.raw,
    { ...fresh.state, zone: state.zone, ...(sameTarget && { target: state.target }) },
    fresh.price,
  );
}

/**
 * Sharp drops for a person's daily summary (S9 part 5): owned and watched items whose market
 * value fell 15 % or more in 7 days (from the saved daily numbers), each item at most once in 14
 * days (`shown`: item and condition -> day last shown). A re-check of stored sales changes which sales
 * count for an item, so a number is never compared with a stored row up to that day (`valueSeriesBreak`).
 * That day's own row counts as before the run: the night's collect wrote it first. So a fall in the
 * week after a run is told about a week late, and a fall on the run's own night not at all.
 */
export async function sharpDrops(
  db: Db,
  userId: string,
  shown: Record<string, string>,
  now = new Date(),
): Promise<{ key: string; product: Product; bucket: string; fair: number; change: number }[]> {
  const today = localDate(now);
  const day = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86_400_000);
  const pairs = new Map<string, { product: Product; bucket: string }>();
  for (const { holding, product } of await db
    .select({ holding: holdings, product: products })
    .from(holdings)
    .innerJoin(products, eq(products.id, holdings.productId))
    .where(and(eq(holdings.userId, userId), eq(holdings.status, 'owned')))) {
    const bucket = holdingBucket(holding, product) ?? '';
    pairs.set(`${product.id}|${bucket}`, { product, bucket });
  }
  for (const { watch, product } of await db
    .select({ watch: watches, product: products })
    .from(watches)
    .innerJoin(products, eq(products.id, watches.productId))
    .where(eq(watches.userId, userId))) {
    pairs.set(`${product.id}|${watch.bucket}`, { product, bucket: watch.bucket });
  }
  if (pairs.size === 0) return [];
  const ids = [...new Set([...pairs.values()].map((p) => p.product.id))];
  const from = localDate(new Date(now.getTime() - 10 * 86_400_000));
  const byPair = new Map<string, { day: string; fair: number | null }[]>();
  for (let i = 0; i < ids.length; i += 200) {
    for (const r of await db
      .select({
        productId: signals.productId,
        bucket: signals.bucket,
        day: signals.day,
        stats: signals.stats,
      })
      .from(signals)
      .where(and(inArray(signals.productId, ids.slice(i, i + 200)), gte(signals.day, from)))) {
      const key = `${r.productId}|${r.bucket}`;
      if (!pairs.has(key)) continue;
      const list = byPair.get(key) ?? [];
      list.push({ day: r.day, fair: (r.stats as SignalStats).fair });
      byPair.set(key, list);
    }
  }
  const breaks = (await readSetting<ValueSeriesBreak>(db, VALUE_SERIES_BREAK_KEY)) ?? {};
  const out = [];
  for (const [key, list] of byPair) {
    list.sort((a, b) => a.day.localeCompare(b.day));
    const last = list.at(-1)!;
    // Today's or yesterday's numbers, against those of 7 days before (a day either way).
    if (last.fair === null || day(today) - day(last.day) > 1) continue;
    const seriesBreak = breaks[pairs.get(key)!.product.id] ?? '';
    const before = list.find(
      (r) =>
        Math.abs(day(last.day) - day(r.day) - SHARP_DROP_DAYS) <= 1 &&
        r.fair &&
        r.day > seriesBreak,
    );
    if (!before?.fair) continue;
    const change = last.fair / before.fair - 1;
    if (change > SHARP_DROP_7D) continue;
    if (shown[key] && day(today) - day(shown[key]) < ALERT_QUIET_DAYS) continue;
    const pair = pairs.get(key)!;
    out.push({ key, product: pair.product, bucket: pair.bucket, fair: last.fair, change });
  }
  return out.sort((a, b) => a.change - b.change);
}
