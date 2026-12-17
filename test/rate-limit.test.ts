import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { fetchWithRetry } = await import('../src/util.js');
const spotify = await import('../src/adapters/spotify.js');

// A local server whose answers each test queues; an empty queue never answers.
const answers: { status: number; retryAfter?: string }[] = [];
let hits = 0;
const server = http.createServer((_req, res) => {
  hits++;
  const a = answers.shift();
  if (!a) return; // hang
  res.writeHead(a.status, a.retryAfter ? { 'Retry-After': a.retryAfter } : {});
  res.end('{}');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
after(() => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); });

test('a Retry-After of an hour is not waited out: the 429 comes back at once', async () => {
  answers.push({ status: 429, retryAfter: '3600' });
  hits = 0;
  const t0 = Date.now();
  const res = await fetchWithRetry(url);
  assert.equal(res.status, 429);
  assert.equal(hits, 1);
  assert.ok(Date.now() - t0 < 2000);
});

test('a short Retry-After is waited out and the request retried', async () => {
  answers.push({ status: 429, retryAfter: '1' }, { status: 200 });
  hits = 0;
  const res = await fetchWithRetry(url);
  assert.equal(res.status, 200);
  assert.equal(hits, 2);
});

test('a request that never answers times out instead of hanging', async () => {
  const t0 = Date.now();
  await assert.rejects(fetchWithRetry(url, {}, { retries: 0, timeoutMs: 300 }));
  assert.ok(Date.now() - t0 < 3000);
});

test('Spotify: a long 429 pauses the adapter for the time asked, and fails fast meanwhile', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.hostname === 'accounts.spotify.com') return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
    calls++;
    return new Response('{}', { status: 429, headers: { 'Retry-After': '7200' } });
  }) as typeof fetch;
  try {
    const artist = { id: 1, canonical_name: 'X', spotify_id: 'abc' } as never;
    const t0 = Date.now();
    await assert.rejects(spotify.fetchEvidenceForArtist(artist), /429/);
    assert.ok(Date.now() - t0 < 2000, 'no hour-long sleep');
    assert.equal(spotify.isAvailable(), false);
    assert.match(spotify.blockedReason(), /429.*7200 s/);
    const before = calls;
    await assert.rejects(spotify.fetchEvidenceForArtist(artist), /paused until/);
    assert.equal(calls, before, 'no request while paused');
  } finally {
    globalThis.fetch = realFetch;
  }
});
