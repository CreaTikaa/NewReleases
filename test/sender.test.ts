import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv, startServer } from './helpers.js';

// The Discord webhook points at a local server whose answer each test controls.
let status = 204;
const hook = await startServer(() => ({ status }));
after(() => hook.close());
useTempEnv({ DISCORD_WEBHOOK_URL: `${hook.url}/webhook`, DEFAULT_MIN_CONFIDENCE: '0.75' });

const { db } = await import('../src/db.js');
const sender = await import('../src/notifications/sender.js');

function addArtist(name: string, minConfidence?: number): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, notify_baseline_at) VALUES (?, ?, datetime('now'))`).run(name, name.toLowerCase());
  const id = Number(r.lastInsertRowid);
  if (minConfidence == null) db.prepare(`INSERT INTO subscriptions (artist_id) VALUES (?)`).run(id);
  else db.prepare(`INSERT INTO subscriptions (artist_id, min_confidence) VALUES (?, ?)`).run(id, minConfidence);
  return id;
}

function addRelease(artistId: number, title: string, score: number): number {
  const state = score >= 0.8 ? 'notified' : score >= 0.25 ? 'pending' : 'discarded';
  // first_seen_at uses SQLite's own datetime('now') format, as the real ingest does.
  const r = db.prepare(`INSERT INTO releases (artist_id, normalized_title, display_title, state, confidence_score, first_seen_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', '+1 second'))`).run(artistId, title.toLowerCase(), title, state, score);
  return Number(r.lastInsertRowid);
}

const sentTitles = () => hook.requests.map((r) =>
  (JSON.parse(r.body).embeds[0].description as string).split('\n')[0].replace(/^New release from .*?: /, ''));
const row = (releaseId: number) => db.prepare(`SELECT * FROM notifications WHERE release_id = ? AND channel = 'discord'`).get(releaseId) as
  { status: string; attempt_count: number; last_attempt_at: string } | undefined;

// No releases yet, so the channel cutoff is "now" as an ISO string.
sender.ensureChannelInitialized('discord');

test('items 7 and 13: alerts respect min_confidence and a same-day cutoff', async () => {
  const a = addArtist('Alpha');            // default threshold 0.75
  const b = addArtist('Beta', 0.4);        // lowered threshold
  addRelease(a, 'Alpha Low', 0.5);         // in the feed, below Alpha's threshold
  addRelease(a, 'Alpha High', 0.9);
  addRelease(b, 'Beta Mid', 0.5);
  await sender.dispatchPendingNotifications();
  assert.deepEqual(sentTitles().sort(), ['Alpha High', 'Beta Mid']);
});

test('item 12: a failed alert is retried after a backoff, a delivered one is never resent', async () => {
  hook.requests.length = 0;
  const a = addArtist('Gamma');
  const id = addRelease(a, 'Gamma Song', 0.9);
  status = 500;
  await sender.dispatchPendingNotifications();
  assert.equal(row(id)?.status, 'failed');
  assert.equal(row(id)?.attempt_count, 1);

  // Immediately again: still inside the backoff, no new request.
  await sender.dispatchPendingNotifications();
  assert.equal(hook.requests.length, 1);

  // Pretend the backoff has passed; the endpoint works again.
  db.prepare(`UPDATE notifications SET last_attempt_at = datetime('now', '-1 day') WHERE release_id = ?`).run(id);
  status = 204;
  await sender.dispatchPendingNotifications();
  assert.equal(row(id)?.status, 'delivered');
  assert.equal(row(id)?.attempt_count, 2);
  assert.equal(hook.requests.length, 2);

  // Delivered: nothing goes out again, whatever the clock says.
  db.prepare(`UPDATE notifications SET last_attempt_at = datetime('now', '-1 day') WHERE release_id = ?`).run(id);
  await sender.dispatchPendingNotifications();
  assert.equal(hook.requests.length, 2);
});

test('item 12: retries stop after a bounded number of attempts', async () => {
  hook.requests.length = 0;
  const a = addArtist('Delta');
  const id = addRelease(a, 'Delta Song', 0.9);
  status = 500;
  for (let i = 0; i < 8; i++) {
    db.prepare(`UPDATE notifications SET last_attempt_at = datetime('now', '-1 day') WHERE release_id = ?`).run(id);
    await sender.dispatchPendingNotifications();
  }
  const attempts = row(id)!.attempt_count;
  assert.ok(attempts >= 2 && attempts <= 5, `attempts=${attempts}`);
  assert.equal(hook.requests.length, attempts);
  assert.equal(row(id)?.status, 'failed');
});

test('DISCORD_MENTION: everyone, here, a user ID or <@ID>; anything else is no ping', () => {
  assert.deepEqual(sender.parseDiscordMention('everyone'), { text: '@everyone', allowed_mentions: { parse: ['everyone'] } });
  assert.deepEqual(sender.parseDiscordMention('@here'), { text: '@here', allowed_mentions: { parse: ['everyone'] } });
  assert.deepEqual(sender.parseDiscordMention(' 123456789012345678 '), { text: '<@123456789012345678>', allowed_mentions: { parse: [], users: ['123456789012345678'] } });
  assert.equal(sender.parseDiscordMention('<@!123456789012345678>')?.text, '<@123456789012345678>');
  assert.equal(sender.parseDiscordMention(''), null);
  assert.equal(sender.parseDiscordMention('crea'), null);
  assert.equal(sender.parseDiscordMention('12345'), null);
});

test('Discord payload: sentence and "Listen here" link in the embed, ping in the text, no ping from a title', () => {
  const release = { display_title: 'Hi @everyone <@1> *bold*', release_date: '2026-12-17', image_url: null } as never;
  const p = sender.buildDiscordPayload(release, 'Some_Artist', 'https://open.spotify.com/search/a%20b (c)', sender.parseDiscordMention('everyone')) as {
    content: string; allowed_mentions: unknown; embeds: { description: string; title?: string; url?: string }[];
  };
  assert.equal(p.content, '@everyone', 'only the ping in the message text');
  const [sentence, blank, link] = p.embeds[0].description.split('\n');
  assert.equal(sentence, 'New release from **Some\\_Artist**: Hi \\@everyone \\<\\@1\\> \\*bold\\*');
  assert.equal(blank, '');
  assert.equal(link, '**[Listen here](https://open.spotify.com/search/a%20b%20%28c%29)**');
  assert.equal(p.embeds[0].title, undefined);
  assert.deepEqual(p.allowed_mentions, { parse: ['everyone'] });

  const quiet = sender.buildDiscordPayload(release, 'A', null, null) as { content?: string; allowed_mentions: unknown; embeds: { description: string }[] };
  assert.equal('content' in quiet, false, 'no ping: no message text');
  assert.equal(quiet.embeds[0].description.split('\n').length, 1, 'no link: no "Listen here" line');
  assert.deepEqual(quiet.allowed_mentions, { parse: [] });
});
