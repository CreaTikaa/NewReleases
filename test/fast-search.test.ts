import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { searchAll, searchMore, parseDirectLookup, FAST_SEARCH_BUDGET_MS } = await import('../src/artistResolver.js');
const { blockedReason, isAvailable, parsePlaylistId } = await import('../src/adapters/spotify.js');
const mbAdapter = await import('../src/adapters/musicbrainz.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const calls: string[] = [];
let mbDelayMs = 0;
let mbArtistStatus = 200;
const mbSentAt: number[] = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

let spotifyStatus = 200;
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(u.toString());
  if (u.hostname === 'open.spotify.com') {
    return u.searchParams.get('url') === 'https://open.spotify.com/artist/1McMsnEElThX1knmY4oliG'
      ? json({ title: 'Olivia Rodrigo', thumbnail_url: 'https://image-cdn-ak.spotifycdn.com/image/abc' })
      : new Response('Not found', { status: 404 });
  }
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.hostname === 'api.spotify.com' && spotifyStatus === 429) {
    return new Response(JSON.stringify({ error: { status: 429, reason: 'QUOTA_EXCEEDED' } }), { status: 429, headers: { 'Retry-After': '7200' } });
  }
  if (u.hostname === 'api.spotify.com' && u.pathname.startsWith('/v1/artists/')) return json({ id: u.pathname.slice(12), name: 'From the API' });
  if (u.hostname === 'api.spotify.com') {
    return json({ artists: { items: [{ id: 'sp1', name: 'Band', images: [{ url: 'https://img/sp.jpg' }] }] } });
  }
  if (u.hostname === 'api.deezer.com') {
    return json({ data: [{ id: 7, name: 'Band', picture_medium: 'https://img/dz.jpg', link: 'https://www.deezer.com/artist/7' }] });
  }
  if (u.hostname === 'musicbrainz.org') {
    mbSentAt.push(Date.now());
    if (mbDelayMs) await new Promise((r) => setTimeout(r, mbDelayMs));
    if (u.pathname.endsWith('/label')) return json({ labels: [{ id: 'l1', name: 'Band Records' }] });
    if (mbArtistStatus !== 200) return new Response('busy', { status: mbArtistStatus });
    return json({ artists: [{ id: 'mb1', name: 'Band' }] });
  }
  if (u.hostname === 'itunes.apple.com') return json({ results: [] });
  return new Response('unexpected', { status: 500 });
}) as typeof fetch;

test('Faster Search: no iTunes, no label search, labels marked as deferred', async () => {
  calls.length = 0;
  const r = await searchAll('Band', { fast: true });
  assert.equal(calls.some((c) => c.includes('itunes.apple.com')), false);
  assert.equal(calls.some((c) => c.includes('musicbrainz.org/ws/2/label')), false);
  assert.equal(r.labels_deferred, true);
  assert.deepEqual(r.timed_out, []);
  assert.equal(r.musicbrainz[0].id, 'mb1');
  assert.equal(r.musicbrainz[0].image, 'https://img/sp.jpg');
  assert.equal(r.spotify[0].id, 'sp1');
  assert.equal(r.deezer[0].id, '7');
});

test('Faster Search: a late MusicBrainz is left out, named, then served by searchMore from the same call', async () => {
  mbDelayMs = FAST_SEARCH_BUDGET_MS + 300;
  try {
    const t0 = Date.now();
    const r = await searchAll('Slow Band', { fast: true });
    const took = Date.now() - t0;
    assert.ok(took < FAST_SEARCH_BUDGET_MS + 200, `took ${took} ms`);
    assert.deepEqual(r.timed_out, ['musicbrainz']);
    assert.deepEqual(r.musicbrainz, []);
    assert.equal(r.deezer.length, 1);

    calls.length = 0;
    const more = await searchMore('Slow Band', true);
    assert.equal(calls.filter((c) => c.includes('musicbrainz.org/ws/2/artist')).length, 0, 'reuses the pending artist call');
    assert.deepEqual(more.musicbrainz?.map((h) => h.id), ['mb1']);
    assert.deepEqual(more.labels?.map((l) => l.id), ['l1']);
  } finally {
    mbDelayMs = 0;
  }
});

test('searchMore: a failed MusicBrainz artist call comes back as null, labels still arrive', async () => {
  mbArtistStatus = 404; // not retried by fetchWithRetry, unlike 503
  try {
    const more = await searchMore('Broken Band', true);
    assert.equal(more.musicbrainz, null);
    assert.deepEqual(more.labels?.map((l) => l.id), ['l1']);
  } finally {
    mbArtistStatus = 200;
  }
});

test('searchMore without artists only searches labels', async () => {
  calls.length = 0;
  const more = await searchMore('Band', false);
  assert.equal(more.musicbrainz, undefined);
  assert.deepEqual(more.labels?.map((l) => l.id), ['l1']);
  assert.equal(calls.filter((c) => c.includes('musicbrainz.org/ws/2/artist')).length, 0);
});

test('MusicBrainz calls made at the same moment still go out 1.1 s apart', async () => {
  await new Promise((r) => setTimeout(r, 1200));
  mbSentAt.length = 0;
  await Promise.all([
    mbAdapter.searchArtists('a', 1),
    mbAdapter.searchArtists('b', 1),
    mbAdapter.searchLabels('c', 1),
  ]);
  assert.equal(mbSentAt.length, 3);
  assert.ok(mbSentAt[1] - mbSentAt[0] >= 1050, `gap ${mbSentAt[1] - mbSentAt[0]} ms`);
  assert.ok(mbSentAt[2] - mbSentAt[1] >= 1050, `gap ${mbSentAt[2] - mbSentAt[1]} ms`);
});

test('the full search still asks iTunes and MusicBrainz labels', async () => {
  calls.length = 0;
  const r = await searchAll('Band');
  assert.ok(calls.some((c) => c.includes('itunes.apple.com')));
  assert.ok(calls.some((c) => c.includes('musicbrainz.org/ws/2/label')));
  assert.equal(r.labels_deferred, undefined);
});

test('a search asks Spotify once; MusicBrainz pictures come from same-name hits', async () => {
  for (const fast of [true, false]) {
    calls.length = 0;
    const r = await searchAll(`Band ${fast}`, { fast });
    assert.equal(calls.filter((c) => c.includes('api.spotify.com')).length, 1, `fast: ${fast}`);
    assert.equal(r.musicbrainz[0].image, 'https://img/sp.jpg');
    assert.equal(r.spotify_paused_until, undefined);
  }
});

test('parseDirectLookup: Spotify links with a language part', () => {
  const id = '1McMsnEElThX1knmY4oliG';
  for (const link of [
    `https://open.spotify.com/intl-fr/artist/${id}?si=4cba05a462c34012`,
    `https://open.spotify.com/intl-pt-br/artist/${id}`,
    `https://open.spotify.com/artist/${id}`,
    `spotify:artist:${id}`,
  ]) assert.deepEqual(parseDirectLookup(link), { platform: 'spotify', id }, link);
  assert.equal(parseDirectLookup(`https://open.spotify.com/intl-fr/album/${id}`), null);
  assert.equal(parsePlaylistId('https://open.spotify.com/intl-fr/playlist/37i9dQ'), '37i9dQ');
});

// Keep this one last: it leaves Spotify paused.
test('Spotify quota used up: the search says until when, and a pasted link still works', async () => {
  const link = 'https://open.spotify.com/intl-fr/artist/1McMsnEElThX1knmY4oliG?si=x';
  assert.equal((await searchAll(link)).spotify[0].name, 'From the API');
  assert.equal(calls.filter((c) => c.includes('/oembed')).length, 0, 'the page is only the fallback');

  spotifyStatus = 429;
  const r = await searchAll('Quota Band');
  assert.deepEqual(r.spotify, []);
  assert.equal(r.deezer.length, 1, 'the other sources still answer');
  const wait = Date.parse(r.spotify_paused_until ?? '') - Date.now();
  assert.ok(wait > 7190_000 && wait <= 7200_000, `paused for ${wait} ms`);
  assert.match(blockedReason('search'), /quota/);
  assert.equal(isAvailable('artists'), true, 'only searches are paused');

  calls.length = 0;
  const found = await searchAll(link);
  assert.deepEqual(found.spotify, [{
    id: '1McMsnEElThX1knmY4oliG', name: 'Olivia Rodrigo', image: 'https://image-cdn-ak.spotifycdn.com/image/abc',
    url: 'https://open.spotify.com/artist/1McMsnEElThX1knmY4oliG', popularity: undefined,
  }]);
  assert.equal(found.spotify_paused_until, undefined);
  assert.equal(calls.filter((c) => c.includes('api.spotify.com')).length, 1, 'artist lookups have their own quota: one try');
  calls.length = 0;
  assert.equal((await searchAll(link)).spotify.length, 1);
  assert.equal(calls.filter((c) => c.includes('api.spotify.com')).length, 0, 'then nothing while that one is paused too');

  const unknown = await searchAll('https://open.spotify.com/artist/doesnotexist');
  assert.deepEqual(unknown.spotify, []);
  assert.ok(unknown.spotify_paused_until);
});
