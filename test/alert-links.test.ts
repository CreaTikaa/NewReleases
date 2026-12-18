import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv, startServer } from './helpers.js';

// Discord alerts go to a local server; with no SMTP host, e-mails are printed.
const hook = await startServer(() => ({ status: 204 }));
after(() => hook.close());
useTempEnv({
  DISCORD_WEBHOOK_URL: `${hook.url}/webhook`, NOTIFY_EMAIL: 'me@example.com', SMTP_HOST: '',
  DEFAULT_MIN_CONFIDENCE: '0.75', SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret',
});
const { db } = await import('../src/db.js');
const sender = await import('../src/notifications/sender.js');

// Spotify is down; everything else (the local webhook) goes through.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
  new URL(String(input)).hostname.endsWith('spotify.com')
    ? new Response('{}', { status: 500 })
    : realFetch(input, init)) as typeof fetch;
const mails: string[] = [];
const realLog = console.log;
console.log = (...args: unknown[]) => {
  if (String(args[0]).includes('[mail-fallback]')) mails.push(String(args[0]));
  else realLog(...args);
};
after(() => { globalThis.fetch = realFetch; console.log = realLog; });

test('Discord and e-mail alerts link to the source that found the release when Spotify fails', async () => {
  sender.ensureChannelInitialized('discord');
  sender.ensureChannelInitialized('email');
  const artist = Number(db.prepare(`INSERT INTO artists (canonical_name, normalized_name, notify_baseline_at)
    VALUES ('Band', 'band', datetime('now'))`).run().lastInsertRowid);
  db.prepare('INSERT INTO subscriptions (artist_id) VALUES (?)').run(artist);
  const add = (title: string, url: string | null) => db.prepare(`INSERT INTO releases
    (artist_id, normalized_title, display_title, state, confidence_score, canonical_url, first_seen_at)
    VALUES (?, ?, ?, 'notified', 0.9, ?, datetime('now', '+1 second'))`).run(artist, title.toLowerCase(), title, url);
  add('With Link', 'https://www.deezer.com/track/1');
  add('No Link', null);
  await sender.dispatchPendingNotifications();

  const expected: Record<string, string> = {
    'With Link': 'https://www.deezer.com/track/1',
    'No Link': 'https://open.spotify.com/search/Band%20No%20Link',
  };
  assert.equal(hook.requests.length, 2);
  assert.equal(mails.length, 2);
  for (const [title, url] of Object.entries(expected)) {
    const embed = hook.requests.map((r) => JSON.parse(r.body).embeds[0].description as string).find((d) => d.includes(title));
    assert.ok(embed?.includes(`**[Listen here](${url})**`), `Discord, ${title}: ${embed}`);
    const mail = mails.find((m) => m.includes(title));
    assert.ok(mail?.includes(`Listen: ${url}`), `e-mail, ${title}: ${mail}`);
  }
});
