import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv();
const { db } = await import('../src/db.js');
const { api } = await import('../src/routes/api.js');
const { localToday } = await import('../src/util.js');

const app = express();
app.use(express.json());
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => new Promise<void>((r) => server.close(() => r())));

const get = async (path: string) => (await fetch(`${base}${path}`)).json();
const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

/** Calendar day `n` days from today (negative = past), as the server counts days. */
function day(n: number): string {
  const [y, m, d] = localToday().split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function addArtist(name: string, opts: { hidden?: boolean } = {}): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, notify_baseline_at, hidden_at)
    VALUES (?, ?, '2026-01-01 00:00:00', ?)`).run(name, name.toLowerCase(), opts.hidden ? '2026-01-01' : null);
  const id = Number(r.lastInsertRowid);
  db.prepare('INSERT INTO subscriptions (artist_id) VALUES (?)').run(id);
  return id;
}
function addRelease(artistId: number, title: string, releaseDate: string | null, firstSeen = '2026-01-01 00:00:00'): number {
  const r = db.prepare(`INSERT INTO releases (artist_id, normalized_title, display_title, release_date, first_seen_at, state, confidence_score)
    VALUES (?, ?, ?, ?, ?, 'notified', 0.9)`).run(artistId, title.toLowerCase(), title, releaseDate, firstSeen);
  return Number(r.lastInsertRowid);
}

const a = addArtist('Recent Band');
const hiddenArtist = addArtist('Hidden Band', { hidden: true });
const today = addRelease(a, 'Out Today', day(0));
const twoDays = addRelease(a, 'Two Days Ago', day(-2));
addRelease(a, 'Ten Days Ago', day(-10));
addRelease(a, 'Sixty Days Ago', day(-60));
addRelease(a, 'Too Old', day(-120));
addRelease(a, 'Tomorrow', day(1));
addRelease(hiddenArtist, 'Hidden Song', day(-1));
// Undated: counts only when a poll found it after the artist's first import.
addRelease(a, 'Undated New', null, `${day(-1)} 12:00:00`);
addRelease(a, 'Undated Backlog', null, '2025-12-31 00:00:00');

const titles = (r: { releases: { display_title: string }[] }) => r.releases.map((x) => x.display_title).sort();

test('recent_days: out within the window, newest first, no future, no hidden artists', async () => {
  const r90 = await get('/releases?recent_days=90');
  assert.deepEqual(titles(r90), ['Out Today', 'Sixty Days Ago', 'Ten Days Ago', 'Two Days Ago', 'Undated New'].sort());
  assert.equal(r90.releases[0].display_title, 'Out Today');
  assert.deepEqual(titles(await get('/releases?recent_days=30')), ['Out Today', 'Ten Days Ago', 'Two Days Ago', 'Undated New'].sort());
  assert.deepEqual(titles(await get('/releases?recent_days=3')), ['Out Today', 'Two Days Ago', 'Undated New'].sort());
  assert.deepEqual(await get('/releases/recent-count?days=3'), { count: 3, days: 3 });
  assert.equal((await get('/releases/recent-count')).count, 5, 'default window is 90 days');
});

test('listened: a ticked release leaves Recent, stays in All, and can be unticked', async () => {
  const res = await post(`/releases/${twoDays}/listened`, { listened: true });
  assert.equal(res.status, 200);
  const first = (await res.json()).listened_at;
  assert.ok(first);
  assert.ok(!titles(await get('/releases?recent_days=90')).includes('Two Days Ago'));
  const all = await get(`/releases?artist_id=${a}`);
  const row = all.releases.find((x: { id: number }) => x.id === twoDays);
  assert.equal(row.listened_at, first);

  // Ticking again keeps the first date.
  assert.equal((await (await post(`/releases/${twoDays}/listened`, { listened: true })).json()).listened_at, first);
  assert.equal((await get('/releases/recent-count?days=90')).count, 4);

  await post(`/releases/${twoDays}/listened`, { listened: false });
  assert.ok(titles(await get('/releases?recent_days=90')).includes('Two Days Ago'));
});

test('listened: bad input is refused', async () => {
  assert.equal((await post('/releases/999999/listened', { listened: true })).status, 404);
  assert.equal((await post(`/releases/${today}/listened`, { listened: 'yes' })).status, 400);
  assert.equal((await post('/releases/abc/listened', { listened: true })).status, 400);
  assert.equal((await fetch(`${base}/releases?recent_days=0`)).status, 400);
});
