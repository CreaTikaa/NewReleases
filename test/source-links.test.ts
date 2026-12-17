import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { db } = await import('../src/db.js');
const links = await import('../src/sourceLinks.js');
const scheduler = await import('../src/scheduler.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// Deezer and iTunes each know two artists named "Marte"; only one per source
// shares her releases. Spotify answers 404 (down for this test).
const calls: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(`${u.hostname}${u.pathname}${u.search}`);
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.hostname === 'api.spotify.com') return json({ error: 'down' }, 404);
  if (u.hostname === 'api.deezer.com') {
    if (u.pathname === '/search/artist') {
      return json({ data: [{ id: 11, name: 'Marte' }, { id: 12, name: 'MARTE' }, { id: 13, name: 'Malte Marten' }] });
    }
    if (u.pathname === '/artist/11/albums') return json({ data: [{ title: 'Other Record' }, { title: 'Intro' }] });
    if (u.pathname === '/artist/12/albums') return json({ data: [{ title: 'Luz de Marte' }, { title: 'Sombra (feat. X)' }] });
    if (u.pathname.startsWith('/artist/')) return json({ id: 12, name: 'Marte', picture_medium: 'https://cdn-images.dzcdn.net/images/artist/abc/250x250.jpg' });
    return json({ data: [] });
  }
  if (u.hostname === 'itunes.apple.com') {
    if (u.pathname === '/search') {
      return json({ results: [{ artistId: 21, artistName: 'Marte' }, { artistId: 22, artistName: 'Marte' }] });
    }
    const id = u.searchParams.get('id');
    if (u.searchParams.get('entity') === 'album') {
      const titles = id === '22' ? ['Luz de Marte - Single', 'Sombra - EP'] : ['Something Else'];
      return json({ results: [{ wrapperType: 'artist' }, ...titles.map((t) => ({ wrapperType: 'collection', collectionName: t }))] });
    }
    return json({ results: [] });
  }
  return json({}, 404);
}) as typeof fetch;

function addArtist(name: string, ids: Record<string, string> = {}): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, spotify_id, deezer_id, itunes_artist_id)
    VALUES (?, ?, ?, ?, ?)`).run(name, name.toLowerCase(), ids.spotify_id ?? null, ids.deezer_id ?? null, ids.itunes_artist_id ?? null);
  return Number(r.lastInsertRowid);
}
function addRelease(artistId: number, title: string): void {
  db.prepare(`INSERT INTO releases (artist_id, normalized_title, display_title, state, confidence_score)
    VALUES (?, ?, ?, 'notified', 0.9)`).run(artistId, title.toLowerCase(), title);
}
const artist = (id: number) => db.prepare('SELECT * FROM artists WHERE id = ?').get(id) as Record<string, string | null>;

test('pickSameArtist: same name and two shared titles; ambiguous or one title is not enough', () => {
  const known = ['Luz de Marte', 'Sombra', 'Third'];
  const c = (id: string, name: string, titles: string[]) => ({ id, name, titles });
  assert.equal(links.pickSameArtist('Marte', known, [
    c('a', 'Marte', ['Luz de Marte']),
    c('b', 'Marte', ['Luz de Marte - Single', 'Sombra (feat. Y)']),
    c('c', 'Marten', ['Luz de Marte', 'Sombra']),
  ]), 'b');
  assert.equal(links.pickSameArtist('Marte', known, [
    c('a', 'Marte', ['Luz de Marte', 'Sombra']),
    c('b', 'marte', ['Sombra', 'Third']),
  ]), null, 'two candidates qualify: ambiguous');
  assert.equal(links.pickSameArtist('Marte', ['Only Song'], [c('a', 'Marte', ['Only Song'])]), 'a', 'one known title: one match is enough');
  assert.equal(links.pickSameArtist('Marte', [], [c('a', 'Marte', ['x'])]), null, 'no known titles: never');
});

test('a Spotify-only artist without releases yet is left alone', async () => {
  const id = addArtist('Nobody Yet', { spotify_id: 'sp-empty' });
  calls.length = 0;
  assert.deepEqual(await links.linkOtherSources(id, { force: true }), []);
  assert.equal(calls.length, 0, 'no request without titles to compare');
});

test('Check on a Spotify-only artist links Deezer and iTunes by name and titles, then checks them', async () => {
  const id = addArtist('Marte', { spotify_id: 'sp-marte' });
  addRelease(id, 'Luz de Marte');
  addRelease(id, 'Sombra');
  const report = await scheduler.runArtistOnce(id);
  assert.ok(report);
  assert.deepEqual(report.linked, ['deezer', 'itunes']);
  assert.equal(artist(id).deezer_id, '12');
  assert.equal(artist(id).itunes_artist_id, '22');
  assert.equal(artist(id).image_url, 'https://cdn-images.dzcdn.net/images/artist/abc/250x250.jpg', 'picture from the linked Deezer artist');
  const byName = Object.fromEntries(report.sources.map((s) => [s.source, s.status]));
  assert.deepEqual(byName, { musicbrainz: 'skipped', itunes: 'ok', spotify: 'error', deezer: 'ok', rss: 'skipped' });
  const summary = scheduler.checkSummary(report);
  assert.match(summary, /^Linked to Deezer and iTunes\. Checked iTunes and Deezer: /);
  assert.match(summary, /Spotify failed: Spotify \/artists\/sp-marte\/albums -> 404\./);
  assert.equal(report.spotifyOnly, false);
});

test('an ID another artist already has is not linked twice', async () => {
  const id = addArtist('Marte', { spotify_id: 'sp-marte-2' });
  addRelease(id, 'Luz de Marte');
  addRelease(id, 'Sombra');
  assert.deepEqual(await links.linkOtherSources(id, { force: true }), []);
  assert.equal(artist(id).deezer_id, null);
});

test('the link is tried at most once a day unless forced', async () => {
  const id = addArtist('Daily Check', { spotify_id: 'sp-daily' });
  addRelease(id, 'A Song');
  await links.linkOtherSources(id);
  calls.length = 0;
  await links.linkOtherSources(id);
  assert.equal(calls.length, 0);
});

test('checkSummary: nothing to check, and the Spotify-only hint', () => {
  assert.equal(
    scheduler.checkSummary({ linked: [], sources: [{ source: 'spotify', status: 'skipped' }], newReleases: 0, spotifyOnly: false }),
    'No source has an ID for this artist, so there is nothing to check.',
  );
  assert.equal(
    scheduler.checkSummary({
      linked: [], newReleases: 0, spotifyOnly: true,
      sources: [{ source: 'spotify', status: 'error', error: 'Spotify paused until 2026-12-18T13:19:59.819Z: rate limited (429).' }],
    }),
    'Spotify failed: Spotify paused until 2026-12-18T13:19:59.819Z: rate limited (429). '
      + 'Only Spotify knows this artist so far: Deezer and iTunes get linked once Spotify answers again.',
  );
  assert.equal(
    scheduler.checkSummary({ linked: [], sources: [{ source: 'deezer', status: 'ok' }], newReleases: 2, spotifyOnly: false }),
    'Checked Deezer: 2 new releases.',
  );
});
