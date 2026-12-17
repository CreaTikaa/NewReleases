import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { searchAll, searchLabels, FAST_SEARCH_BUDGET_MS } = await import('../src/artistResolver.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const calls: string[] = [];
let mbDelayMs = 0;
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
    if (mbDelayMs) await new Promise((r) => setTimeout(r, mbDelayMs));
    if (u.pathname.endsWith('/label')) return json({ labels: [{ id: 'l1', name: 'Band Records' }] });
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

test('Faster Search: a source slower than the budget is left out and named', async () => {
  mbDelayMs = FAST_SEARCH_BUDGET_MS + 500;
  try {
    const t0 = Date.now();
    const r = await searchAll('Band', { fast: true });
    const took = Date.now() - t0;
    assert.ok(took < FAST_SEARCH_BUDGET_MS + 200, `took ${took} ms`);
    assert.deepEqual(r.timed_out, ['musicbrainz']);
    assert.deepEqual(r.musicbrainz, []);
    assert.equal(r.deezer.length, 1);
  } finally {
    mbDelayMs = 0;
  }
});

test('searchLabels returns the label hits on their own', async () => {
  const labels = await searchLabels('Band');
  assert.deepEqual(labels.map((l) => l.id), ['l1']);
});

test('the full search still asks iTunes and MusicBrainz labels', async () => {
  calls.length = 0;
  const r = await searchAll('Band');
  assert.ok(calls.some((c) => c.includes('itunes.apple.com')));
  assert.ok(calls.some((c) => c.includes('musicbrainz.org/ws/2/label')));
  assert.equal(r.labels_deferred, undefined);
});
