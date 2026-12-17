import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { db } = await import('../src/db.js');
const { api } = await import('../src/routes/api.js');

const realFetch = globalThis.fetch;
const ID = '0TnOYISbd1XYRBk9myaseg';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mock = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.pathname === `/v1/artists/${ID}`) return json({ id: ID, name: 'Pitbull' });
  if (u.pathname.startsWith('/v1/artists/') && u.pathname.endsWith('/albums')) return json({ items: [] });
  if (u.pathname.startsWith('/v1/artists/')) return json({ error: { status: 404 } }, 404);
  return json({}, 404);
}) as typeof fetch;
globalThis.fetch = mock;

const app = express();
app.use(express.json());
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { globalThis.fetch = realFetch; return new Promise<void>((r) => server.close(() => r())); });

const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
function addArtist(name: string): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, notify_baseline_at) VALUES (?, ?, datetime('now'))`)
    .run(name, name.toLowerCase());
  return Number(r.lastInsertRowid);
}

test('POST /artists/:id/spotify links by URL; refuses bad links, unknown IDs and an ID held by another artist', async () => {
  const a = addArtist('Pitbull');
  const b = addArtist('Pitbull Tribute');
  assert.equal((await post(`/artists/${a}/spotify`, { url: 'https://example.com/x' })).status, 400);
  assert.equal((await post(`/artists/${a}/spotify`, { url: 'https://open.spotify.com/artist/aaaaaaaaaaaaaaaaaaaaaa' })).status, 404);
  const ok = await post(`/artists/${a}/spotify`, { url: `https://open.spotify.com/artist/${ID}?si=x` });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, spotify_id: ID, spotify_name: 'Pitbull' });
  assert.equal((db.prepare('SELECT spotify_id FROM artists WHERE id = ?').get(a) as { spotify_id: string }).spotify_id, ID);
  assert.equal((await post(`/artists/${b}/spotify`, { url: ID })).status, 409);
  assert.equal((await post('/artists/999999/spotify', { url: ID })).status, 404);
});
