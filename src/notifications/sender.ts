import nodemailer, { Transporter } from 'nodemailer';
import { config } from '../config.js';
import { db } from '../db.js';
import type { ReleaseRow } from '../types.js';
import { safeHttpUrl } from '../util.js';
import { resolveListenUrl } from '../spotifyLinks.js';

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (transporter) return transporter;
  if (!config.smtp.enabled) return null;
  transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
  return transporter;
}

export async function sendMail(to: string, subject: string, text: string, html?: string): Promise<void> {
  const t = getTransporter();
  if (!t) {
    console.log(`\n[mail-fallback] To: ${to}\nSubject: ${subject}\n\n${text}\n`);
    return;
  }
  await t.sendMail({ from: config.smtp.from, to, subject, text, html });
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/**
 * The link Discord and e-mail alerts send, the same as the Listen button's: the
 * release's Spotify page, else the link of the source that found it, else a
 * Spotify search.
 */
export async function listenUrl(releaseId: number, release: ReleaseRow): Promise<string | null> {
  try {
    const listen = await resolveListenUrl(releaseId);
    if (listen) return listen.url;
  } catch (err) {
    console.warn(`[notify] listen link for release ${releaseId} failed:`, (err as Error).message);
  }
  return safeHttpUrl(release.canonical_url);
}

function buildEmail(release: ReleaseRow, artistName: string, url: string | null): { subject: string; text: string; html: string } {
  const subject = `New release from ${artistName}: ${release.display_title}`;
  const lines = [
    `${artistName} just released a new track.`,
    '',
    `Title: ${release.display_title}`,
    release.release_date ? `Release date: ${release.release_date.slice(0, 10)}` : '',
    url ? `Listen: ${url}` : '',
  ].filter(Boolean);
  const text = lines.join('\n');
  const html = `
    <p style="color:#666;margin:0">${escape(artistName)}</p>
    <h2 style="margin:4px 0">${escape(release.display_title)}</h2>
    ${release.release_date ? `<p><b>Release date:</b> ${escape(release.release_date.slice(0, 10))}</p>` : ''}
    ${url ? `<p><a href="${escape(url)}">Listen</a></p>` : ''}
  `;
  return { subject, text, html };
}

// Discord webhooks accept ~30 messages/minute per channel; stay under that to
// avoid the rate-limit failures we saw blasting the backlog the first time.
let discordLastSentAt = 0;
async function discordGate(): Promise<void> {
  const since = Date.now() - discordLastSentAt;
  const min = 2100; // ~28 msgs/min
  if (since < min) await new Promise((r) => setTimeout(r, min - since));
  discordLastSentAt = Date.now();
}

export type DiscordMention = {
  text: string;
  allowed_mentions: { parse: string[]; users?: string[] };
};

/**
 * DISCORD_MENTION: "everyone" or "here" (with or without the @), a Discord
 * user ID, or "<@ID>". Anything else is not a mention (null).
 */
export function parseDiscordMention(raw: string | null | undefined): DiscordMention | null {
  const v = (raw ?? '').trim();
  if (/^@?everyone$/i.test(v)) return { text: '@everyone', allowed_mentions: { parse: ['everyone'] } };
  if (/^@?here$/i.test(v)) return { text: '@here', allowed_mentions: { parse: ['everyone'] } };
  const user = /^(?:<@!?)?(\d{17,20})>?$/.exec(v);
  if (user) return { text: `<@${user[1]}>`, allowed_mentions: { parse: [], users: [user[1]] } };
  return null;
}

/** Discord markdown and mention characters in titles show as typed. */
function discordText(s: string, max = 200): string {
  const cut = s.length > max ? `${s.slice(0, max - 1)}…` : s;
  return cut.replace(/[\\*_~`|<>@[\]()]/g, (c) => `\\${c}`);
}

/** A URL safe inside a markdown link: parentheses and spaces would end it early. */
function markdownLinkTarget(url: string): string {
  return url.replace(/[() ]/g, (c) => ({ '(': '%28', ')': '%29', ' ': '%20' }[c]!));
}

/**
 * The webhook payload. Everything sits in the embed: "New release from
 * Artist: Title", then a "Listen here" link, the date and the cover. Only the
 * ping goes in the message text, because Discord never pings from an embed.
 * allowed_mentions limits pings to the configured one.
 */
export function buildDiscordPayload(
  release: ReleaseRow,
  artistName: string,
  url: string | null,
  mention: DiscordMention | null,
): Record<string, unknown> {
  const description = [
    `New release from **${discordText(artistName)}**: ${discordText(release.display_title)}`,
    url ? `**[Listen here](${markdownLinkTarget(url)})**` : '',
  ].filter(Boolean).join('\n\n');
  const embed: Record<string, unknown> = {
    description,
    color: 0x3b82f6,
    fields: release.release_date
      ? [{ name: 'Release date', value: release.release_date.slice(0, 10), inline: true }]
      : [],
    thumbnail: safeHttpUrl(release.image_url) ? { url: safeHttpUrl(release.image_url) } : undefined,
    timestamp: new Date().toISOString(),
    footer: { text: 'NewReleases' },
  };
  return {
    ...(mention ? { content: mention.text } : {}),
    embeds: [embed],
    allowed_mentions: mention?.allowed_mentions ?? { parse: [] },
  };
}

let warnedBadMention = false;

async function sendDiscord(release: ReleaseRow, artistName: string, url: string | null): Promise<void> {
  if (!config.discord.enabled) return;
  const mention = parseDiscordMention(config.discord.mention);
  if (config.discord.mention && !mention && !warnedBadMention) {
    warnedBadMention = true;
    console.warn('[notify] DISCORD_MENTION is not everyone, here or a user ID: alerts go out without a ping');
  }
  await discordGate();
  const res = await fetch(config.discord.webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildDiscordPayload(release, artistName, url, mention)),
  });
  if (!res.ok) throw new Error(`Discord webhook -> ${res.status}`);
}

function cutoffKey(channel: 'email' | 'discord'): string {
  // v2: notifications now fire for everything shown in the feed (notified +
  // pending), not just high-confidence 'notified'. Bumping the key namespace
  // forces a one-time clean re-baseline so the broadened backlog isn't blasted.
  return `notify_cutoff_v2:${channel}`;
}

function getCutoff(channel: 'email' | 'discord'): string | null {
  const row = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(cutoffKey(channel)) as { value: string } | undefined;
  return row?.value ?? null;
}

function setCutoff(channel: 'email' | 'discord', iso: string): void {
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(cutoffKey(channel), iso);
}

// A release is "notifiable" once it shows in the feed (notified OR pending).
const NOTIFIABLE_STATES = `r.state IN ('notified','pending')`;

/**
 * When an artist is first followed, their entire back-catalog gets ingested at
 * once (all with first_seen_at ≈ now), which would otherwise blast every old
 * song as a "new release". Mute that initial catalog on every channel so only
 * releases discovered in *later* polls (genuinely new) fire. Idempotent via the
 * artists.notify_baseline_at flag. Runs once, right after the first poll.
 */
export function baselineArtist(artistId: number): void {
  const a = db.prepare('SELECT notify_baseline_at FROM artists WHERE id = ?').get(artistId) as
    | { notify_baseline_at: string | null }
    | undefined;
  if (!a || a.notify_baseline_at) return;

  const tx = db.transaction(() => {
    const pairs = db.prepare(`
      SELECT s.id AS sub_id, r.id AS release_id
      FROM releases r
      JOIN subscriptions s ON s.artist_id = r.artist_id
      WHERE r.artist_id = ? AND ${NOTIFIABLE_STATES}
    `).all(artistId) as { sub_id: number; release_id: number }[];
    const ins = db.prepare(
      `INSERT OR IGNORE INTO notifications (subscription_id, release_id, channel, status, attempt_count, last_attempt_at, delivered_at)
       VALUES (?, ?, ?, 'muted', 0, datetime('now'), datetime('now'))`,
    );
    for (const p of pairs) {
      ins.run(p.sub_id, p.release_id, 'email');
      ins.run(p.sub_id, p.release_id, 'discord');
    }
    db.prepare(`UPDATE artists SET notify_baseline_at = datetime('now') WHERE id = ?`).run(artistId);
  });
  tx();
}

/**
 * Make sure a channel that just got enabled doesn't blast the entire backlog.
 * The first time we see a channel without a cutoff stored, mark every release
 * currently shown in the feed as already-delivered on that channel and set the
 * cutoff to now. Subsequent dispatches only fire for releases first seen after
 * this point.
 */
export function ensureChannelInitialized(channel: 'email' | 'discord'): void {
  if (getCutoff(channel) != null) return;
  // Re-baseline data-driven (not wall-clock, to avoid timezone/skew gaps):
  // mute every notifiable release EXCEPT the single most recent, and set the
  // cutoff just below that newest one. That suppresses the historical backlog
  // while letting the latest detection fire once (proof the channel works)
  // and everything detected afterwards fires normally.
  const newestRow = db.prepare(
    `SELECT MAX(datetime(first_seen_at)) AS m FROM releases r WHERE ${NOTIFIABLE_STATES}`,
  ).get() as { m: string | null };
  const newest = newestRow.m ?? new Date().toISOString();

  const tx = db.transaction(() => {
    const pairs = db.prepare(`
      SELECT s.id AS sub_id, r.id AS release_id
      FROM releases r
      JOIN subscriptions s ON s.artist_id = r.artist_id
      WHERE ${NOTIFIABLE_STATES} AND datetime(r.first_seen_at) < datetime(?)
    `).all(newest) as { sub_id: number; release_id: number }[];
    const ins = db.prepare(
      `INSERT OR IGNORE INTO notifications (subscription_id, release_id, channel, status, attempt_count, last_attempt_at, delivered_at)
       VALUES (?, ?, ?, 'muted', 0, datetime('now'), datetime('now'))`,
    );
    for (const p of pairs) ins.run(p.sub_id, p.release_id, channel);
    // Cutoff is exclusive-below the newest release so it (and anything newer) fires.
    setCutoff(channel, newest);
  });
  tx();
  const muted = db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE channel = ? AND status = 'muted'`).get(channel) as { n: number };
  console.log(`[notify] ${channel} initialized; cutoff=${getCutoff(channel)}; muted backlog=${muted.n}`);
}

function defaultMinConfidence(): number {
  const v = config.defaults.minConfidence;
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.75;
}

async function dispatchOnChannel(
  channel: 'email' | 'discord',
): Promise<number> {
  ensureChannelInitialized(channel);
  // Times are compared through SQLite's datetime() on both sides. first_seen_at
  // is SQLite's 'YYYY-MM-DD HH:MM:SS' while a cutoff may be an ISO string
  // ('...T...Z'); compared as plain text, ' ' sorts before 'T', so every
  // release first seen on the cutoff's own day looked older than it.
  const cutoff = getCutoff(channel) ?? '0000-01-01T00:00:00Z';
  // The feed shows every release scored 0.25 or more. Alerts are stricter:
  // only releases at or above the subscription's min_confidence (set per
  // artist, DEFAULT_MIN_CONFIDENCE for new follows, 0.75 unless changed) and
  // first seen after the channel's cutoff. A release that later gains
  // evidence and crosses the threshold alerts then.
  const rows = db.prepare(`
    SELECT s.id AS sub_id,
           a.canonical_name AS artist_name,
           r.id AS release_id, r.*
    FROM releases r
    JOIN subscriptions s ON s.artist_id = r.artist_id
    JOIN artists a ON a.id = r.artist_id
    WHERE ${NOTIFIABLE_STATES}
      AND r.confidence_score >= COALESCE(s.min_confidence, ?)
      AND datetime(r.first_seen_at) >= datetime(?)
      AND (a.snoozed_until IS NULL OR datetime(a.snoozed_until) <= datetime('now'))
      AND NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.subscription_id = s.id
          AND n.release_id = r.id
          AND n.channel = ?
      )
  `).all(defaultMinConfidence(), cutoff, channel) as (Record<string, unknown> & { sub_id: number; release_id: number; artist_name: string })[];

  let sent = 0;
  for (const row of rows) {
    const ins = db.prepare(
      `INSERT OR IGNORE INTO notifications (subscription_id, release_id, channel, status, attempt_count, last_attempt_at)
       VALUES (?, ?, ?, 'sending', 1, datetime('now'))`,
    ).run(row.sub_id, row.release_id, channel);
    if (ins.changes === 0) continue;
    if (await deliver(channel, row)) sent++;
  }
  sent += await retryFailed(channel);
  return sent;
}

/** Send one alert and record the outcome. True when it went out. */
async function deliver(
  channel: 'email' | 'discord',
  row: { sub_id: number; release_id: number; artist_name: string },
): Promise<boolean> {
  const release = row as unknown as ReleaseRow;
  try {
    const url = await listenUrl(row.release_id, release);
    if (channel === 'email') {
      const { subject, text, html } = buildEmail(release, row.artist_name, url);
      await sendMail(config.notifyEmail, subject, text, html);
    } else {
      await sendDiscord(release, row.artist_name, url);
    }
    db.prepare(
      `UPDATE notifications SET status = 'delivered', delivered_at = datetime('now'), error = NULL
       WHERE subscription_id = ? AND release_id = ? AND channel = ?`,
    ).run(row.sub_id, row.release_id, channel);
    return true;
  } catch (err) {
    db.prepare(
      `UPDATE notifications SET status = 'failed', error = ?
       WHERE subscription_id = ? AND release_id = ? AND channel = ?`,
    ).run((err as Error).message, row.sub_id, row.release_id, channel);
    return false;
  }
}

// A failed alert (SMTP down, Discord 5xx or rate limit) is tried again up to
// MAX_ATTEMPTS times in all, waiting 5, 20, then 80 minutes between tries.
// Only rows marked 'failed' are retried, so a delivered alert is never sent
// twice. A row left in 'sending' by a crash mid-send is not retried either:
// it may have gone out.
export const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 5 * 60_000;

/** A SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO time as epoch ms. */
function parseDbTime(s: string | null): number {
  if (!s) return 0;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

async function retryFailed(channel: 'email' | 'discord'): Promise<number> {
  const rows = db.prepare(`
    SELECT n.subscription_id AS sub_id, n.attempt_count, n.last_attempt_at AS attempted_at,
           a.canonical_name AS artist_name,
           r.id AS release_id, r.*
    FROM notifications n
    JOIN subscriptions s ON s.id = n.subscription_id
    JOIN releases r ON r.id = n.release_id
    JOIN artists a ON a.id = r.artist_id
    WHERE n.channel = ? AND n.status = 'failed' AND n.attempt_count < ?
      AND ${NOTIFIABLE_STATES}
      AND r.confidence_score >= COALESCE(s.min_confidence, ?)
      AND (a.snoozed_until IS NULL OR datetime(a.snoozed_until) <= datetime('now'))
  `).all(channel, MAX_ATTEMPTS, defaultMinConfidence()) as (Record<string, unknown> & {
    sub_id: number; release_id: number; artist_name: string; attempt_count: number; attempted_at: string | null;
  })[];

  let sent = 0;
  for (const row of rows) {
    const wait = RETRY_BASE_MS * 4 ** (row.attempt_count - 1);
    if (Date.now() - parseDbTime(row.attempted_at) < wait) continue;
    // Claim the row; the status guard keeps two overlapping ticks from both sending.
    const claim = db.prepare(
      `UPDATE notifications SET status = 'sending', attempt_count = attempt_count + 1, last_attempt_at = datetime('now')
       WHERE subscription_id = ? AND release_id = ? AND channel = ? AND status = 'failed'`,
    ).run(row.sub_id, row.release_id, channel);
    if (claim.changes === 0) continue;
    if (await deliver(channel, row)) sent++;
  }
  return sent;
}

export async function dispatchPendingNotifications(): Promise<number> {
  let total = 0;
  if (config.notifyEmail) total += await dispatchOnChannel('email');
  if (config.discord.enabled) total += await dispatchOnChannel('discord');
  return total;
}
