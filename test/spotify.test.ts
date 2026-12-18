import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret', SPOTIFY_MARKET: 'FR' });
const spotify = await import('../src/adapters/spotify.js');
import type { ArtistRow } from '../src/types.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
after(() => { globalThis.fetch = realFetch; Date.now = realNow; });

let forbid = true;
const calls: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(u.toString());
  if (u.hostname === 'accounts.spotify.com') {
    return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
  }
  if (forbid) return new Response('Active premium subscription required', { status: 403 });
  return new Response(JSON.stringify({ items: [{ id: 'a1', name: 'Hit', album_type: 'single', total_tracks: 1, release_date: '2026-12-01' }] }), { status: 200 });
}) as typeof fetch;

const artist = { id: 1, canonical_name: 'X', spotify_id: 'sp1' } as ArtistRow;

test('item 14: the market comes from SPOTIFY_MARKET', async () => {
  forbid = false;
  await spotify.fetchEvidenceForArtist(artist);
  const albums = calls.find((c) => c.includes('/artists/sp1/albums'))!;
  assert.equal(new URL(albums).searchParams.get('market'), 'FR');
});

test('item 14: a 403 pauses Spotify, which comes back after the cooldown', async () => {
  forbid = true;
  await assert.rejects(spotify.fetchEvidenceForArtist(artist));
  assert.equal(spotify.isAvailable(), false);

  // Still inside the cooldown: refused without a request.
  const before = calls.length;
  forbid = false;
  await assert.rejects(spotify.fetchEvidenceForArtist(artist));
  assert.equal(calls.length, before);

  // Two hours later it tries again and works.
  Date.now = () => realNow() + 2 * 3600_000;
  assert.equal(spotify.isAvailable(), true);
  const ev = await spotify.fetchEvidenceForArtist(artist);
  assert.equal(ev.length, 1);
});

test('artist albums: one request per group, limit 10, results merged without duplicates', async () => {
  forbid = false;
  const before = calls.length;
  const ev = await spotify.fetchEvidenceForArtist(artist);
  const albumCalls = calls.slice(before).filter((c) => c.includes('/artists/sp1/albums')).map((c) => new URL(c));
  assert.deepEqual(albumCalls.map((u) => u.searchParams.get('include_groups')).sort(), ['album', 'single']);
  for (const u of albumCalls) assert.equal(u.searchParams.get('limit'), '10');
  // The mock answers the same release to both requests: it must appear once.
  assert.equal(ev.length, 1);
});

test('a used-up quota pauses only that kind of request; a plain 429 pauses them all', async () => {
  const mock = globalThis.fetch;
  let body: unknown = { error: { status: 429, reason: 'QUOTA_EXCEEDED' } };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.hostname === 'accounts.spotify.com') return mock(input);
    if (u.pathname === '/v1/search' && body) return new Response(JSON.stringify({ artists: { items: [{ id: 'x', name: 'X' }] } }));
    return new Response(JSON.stringify(body ?? {}), { status: 429, headers: { 'Retry-After': '7200' } });
  }) as typeof fetch;
  try {
    await assert.rejects(spotify.fetchEvidenceForArtist(artist), /quota used up for albums/);
    assert.equal(spotify.isAvailable('albums'), false);
    assert.equal(spotify.isAvailable('search'), true);
    assert.equal(spotify.pausedUntil('search'), null);
    assert.equal(spotify.isAvailable(), false, 'source health still shows it');
    assert.equal((await spotify.searchArtists('X')).length, 1);

    body = null;
    await assert.rejects(spotify.searchArtists('X'), /rate limited/);
    assert.equal(spotify.isAvailable('artists'), false);
  } finally {
    globalThis.fetch = mock;
  }
});
