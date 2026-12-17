import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { searchAll, searchMore, FAST_SEARCH_BUDGET_MS } = await import('../src/artistResolver.js');
const mbAdapter = await import('../src/adapters/musicbrainz.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const calls: string[] = [];
let mbDelayMs = 0;
let mbArtistStatus = 200;
const mbSentAt: number[] = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(u.toString());
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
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
