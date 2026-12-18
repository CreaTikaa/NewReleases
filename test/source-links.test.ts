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
/** Releases that the next dispatch would send: in the feed, at or above min_confidence, no notification row. */
function wouldAlert(artistId: number): string[] {
  return (db.prepare(`
    SELECT r.display_title FROM releases r JOIN subscriptions s ON s.artist_id = r.artist_id
    WHERE r.artist_id = ? AND r.state IN ('notified','pending') AND r.confidence_score >= s.min_confidence
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.release_id = r.id AND n.channel = 'discord')
  `).all(artistId) as { display_title: string }[]).map((r) => r.display_title);
}
function follow(artistId: number): void {
  db.prepare('INSERT INTO subscriptions (artist_id, min_confidence) VALUES (?, 0.5)').run(artistId);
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

test('an artist that only has MusicBrainz besides Spotify is linked too; one with Deezer is left alone', async () => {
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL').run(); // free the IDs linked above
  const a = addArtist('Marte', { spotify_id: 'sp-mb' });
  db.prepare(`UPDATE artists SET musicbrainz_id = 'mbid-marte' WHERE id = ?`).run(a);
  addRelease(a, 'Luz de Marte');
  addRelease(a, 'Sombra');
  assert.deepEqual(await links.linkOtherSources(a), ['deezer', 'itunes']);
  assert.equal(artist(a).deezer_id, '12');
  calls.length = 0;
  assert.deepEqual(await links.linkOtherSources(a, { force: true }), []);
  assert.equal(calls.length, 0);
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL WHERE id = ?').run(a);
});

test('pollInterval: Spotify at most once a day, the others as set', () => {
  assert.equal(scheduler.pollInterval('spotify', 120, 1), 1440, 'an older .env still says 120');
  assert.equal(scheduler.pollInterval('spotify', 1440, 4), 1440);
  assert.equal(scheduler.pollInterval('spotify', 2000, 1), 2000);
  assert.equal(scheduler.pollInterval('deezer', 60, 2), 120);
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

test('pickMutualMatch: one artist of that name on each side, and two shared titles', () => {
  const c = (id: string, titles: string[], name = 'Marte') => ({ id, name, titles });
  const two = ['Luz de Marte', 'Sombra'];
  assert.deepEqual(
    links.pickMutualMatch('Marte', [c('d', two), c('x', two, 'Marten')], [c('i', ['Luz de Marte - Single', 'Sombra - EP'])]),
    { deezer: 'd', itunes: 'i' },
  );
  assert.equal(links.pickMutualMatch('Marte', [c('d', two)], [c('i', ['Luz de Marte', 'Else'])]), null, 'one shared title');
  assert.equal(links.pickMutualMatch('Marte', [c('d', two), c('d2', [])], [c('i', two)]), null, 'two artists of that name on Deezer');
  assert.equal(links.pickMutualMatch('Marte', [c('d', two)], [c('i', two), c('i2', [])]), null, 'two artists of that name on iTunes');
  assert.equal(links.pickMutualMatch('Marte', [], [c('i', two)]), null);
  assert.equal(links.pickMutualMatch('\u30a2\u30c9', [c('d', two, '\u5225\u4eba')], [c('i', two, '\u5225\u4eba')]), null, 'names that normalize to nothing never match');
});

// --- The back catalog a new source brings must never alert ----------------------

// "Lune" exists once on Deezer and once on iTunes, with two releases in common;
// Deezer gives an old single complete enough to score above 0.8 on its own.
let spotifyUp = false;
let deezerDown = false;
const lune = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.hostname === 'api.spotify.com') {
    if (!spotifyUp) return json({ error: 'down' }, 404);
    return json({ items: u.searchParams.get('include_groups') === 'single' ? [{
      id: 'sp-old', name: 'Vieille Chanson', album_type: 'single', total_tracks: 1, release_date: '2017-03-01',
      external_urls: { spotify: 'https://open.spotify.com/album/sp-old' },
    }] : [] });
  }
  if (u.hostname === 'api.deezer.com') {
    if (u.pathname === '/search/artist') return json({ data: [{ id: 31, name: 'Lune' }, { id: 32, name: 'Lune Noire' }] });
    if (u.pathname === '/artist/31/albums') {
      // The titles lookup asks for 100; the poll is the one that can be down.
      if (deezerDown && u.searchParams.get('limit') !== '100') return json({}, 500);
      return json({ data: [
        { id: 311, title: 'Nuit', record_type: 'single', release_date: '2019-05-03', link: 'https://www.deezer.com/album/311' },
        { id: 312, title: 'Jour', record_type: 'single', release_date: '2019-06-03', link: 'https://www.deezer.com/album/312' },
      ] });
    }
    const album = /^\/album\/(31[12])/.exec(u.pathname);
    if (album) {
      const title = album[1] === '311' ? 'Nuit' : 'Jour';
      const track = { id: Number(album[1]) * 10, title, duration: 200, isrc: `FRX2019000${album[1].slice(1)}`, link: `https://www.deezer.com/track/${album[1]}0` };
      return json({ id: Number(album[1]), title, nb_tracks: 1, duration: 200, release_date: '2019-05-03', tracks: { data: [track] }, data: [track] });
    }
    return json({ data: [] });
  }
  if (u.hostname === 'itunes.apple.com') {
    if (u.pathname === '/search') return json({ results: [{ artistId: 41, artistName: 'Lune' }] });
    if (u.searchParams.get('entity') === 'album') {
      return json({ results: ['Nuit - Single', 'Jour - Single'].map((t) => ({ wrapperType: 'collection', collectionName: t })) });
    }
    return json({ results: [] });
  }
  return json({}, 404);
}) as typeof fetch;

/** An artist already synced and baselined with two Spotify releases, as in a normal follow. */
function addSynced(name: string, spotifyId: string): number {
  const id = addArtist(name, { spotify_id: spotifyId });
  follow(id);
  addRelease(id, 'Nuit');
  addRelease(id, 'Jour');
  db.prepare(`UPDATE releases SET release_date = '2025-01-01' WHERE artist_id = ?`).run(id);
  for (const r of db.prepare('SELECT id FROM releases WHERE artist_id = ?').all(id) as { id: number }[]) {
    for (const ch of ['email', 'discord']) {
      db.prepare(`INSERT INTO notifications (subscription_id, release_id, channel, status)
        SELECT id, ?, ?, 'muted' FROM subscriptions WHERE artist_id = ?`).run(r.id, ch, id);
    }
  }
  db.prepare(`UPDATE artists SET notify_baseline_at = '2026-01-01 00:00:00' WHERE id = ?`).run(id);
  return id;
}

test('linking clears the baseline in the same step, so the back catalog of the new source is muted', async () => {
  globalThis.fetch = lune;
  const id = addSynced('Lune', 'sp-lune');
  assert.deepEqual(await links.linkOtherSources(id, { force: true }), ['deezer', 'itunes']);
  assert.equal(artist(id).notify_baseline_at, null, 'cleared by the link');
  await scheduler.runArtistOnce(id);
  const top = db.prepare('SELECT MAX(confidence_score) AS s FROM releases WHERE artist_id = ?').get(id) as { s: number };
  assert.ok(top.s >= 0.8, `the old single scores like a new one (${top.s})`);
  assert.deepEqual(wouldAlert(id), []);
  assert.ok(artist(id).notify_baseline_at);
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL WHERE id = ?').run(id);
});

test('a linked source whose first poll fails still has its catalog muted when it answers', async () => {
  const id = addSynced('Lune', 'sp-lune-2');
  deezerDown = true;
  const r = await scheduler.runArtistOnce(id);
  assert.equal(r?.sources.find((s) => s.source === 'deezer')?.status, 'error');
  assert.ok(artist(id).notify_baseline_at, 'the baseline is set although Deezer gave nothing');
  deezerDown = false;
  db.prepare(`DELETE FROM evidence WHERE source_type = 'deezer'`).run();
  await scheduler.runArtistOnce(id);
  assert.ok((db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE artist_id = ?').get(id) as { n: number }).n > 0);
  assert.deepEqual(wouldAlert(id), []);
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL WHERE id = ?').run(id);
});

test('followed while Spotify is down: Deezer and iTunes confirm each other, and no old release alerts then or later', async () => {
  db.prepare(`DELETE FROM evidence WHERE source_type = 'deezer'`).run();
  const id = addArtist('Lune', { spotify_id: 'sp-lune-3' });
  follow(id);
  const r = await scheduler.runArtistOnce(id);
  assert.deepEqual(r?.linked, ['deezer', 'itunes']);
  assert.equal(artist(id).deezer_id, '31');
  assert.equal(artist(id).itunes_artist_id, '41');
  const status = Object.fromEntries(r!.sources.map((s) => [s.source, s.status]));
  assert.deepEqual(status, { musicbrainz: 'skipped', itunes: 'ok', spotify: 'error', deezer: 'ok', rss: 'skipped' });
  assert.ok(r!.newReleases >= 2);
  assert.deepEqual(wouldAlert(id), []);

  // Spotify answers again with a 2017 single the others don't have.
  spotifyUp = true;
  await scheduler.runArtistOnce(id);
  assert.ok(db.prepare(`SELECT 1 FROM releases WHERE artist_id = ? AND display_title = 'Vieille Chanson'`).get(id));
  assert.deepEqual(wouldAlert(id), []);

  // From then on, a new release does alert.
  const { ingestEvidence } = await import('../src/pipeline/ingest.js');
  ingestEvidence([{
    artist_id: id, source_type: 'spotify', source_key: 'sp-new', source_url: 'https://open.spotify.com/album/sp-new',
    published_at: null, raw_title: 'Toute Neuve',
    extracted_fields: { release_kind: 'single', track_count: 1, release_date: new Date().toISOString().slice(0, 10) },
  }]);
  assert.deepEqual(wouldAlert(id), ['Toute Neuve']);
  spotifyUp = false;
});

test('when Spotify works, an artist without releases is not linked by name alone', async () => {
  spotifyUp = true;
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL WHERE deezer_id = ?').run('31');
  const id = addArtist('Lune', { spotify_id: 'sp-lune-4' });
  const r = await scheduler.runArtistOnce(id);
  assert.deepEqual(r?.linked, []);
  assert.equal(artist(id).deezer_id, null);
  spotifyUp = false;
});

// --- Follow from one source, get them all ---------------------------------------

test('followed from Deezer: one pass adds Spotify, iTunes and MusicBrainz, also without album quota, and nothing old alerts', async () => {
  const before = globalThis.fetch;
  let albumQuota = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.hostname === 'api.spotify.com') {
      if (u.pathname === '/v1/search') return json({ artists: { items: [{ id: 'sp-lune', name: 'Lune' }] } });
      if (!u.pathname.endsWith('/albums')) return json({ id: 'sp-lune', name: 'Lune' });
      if (!albumQuota) {
        return new Response(JSON.stringify({ error: { reason: 'QUOTA_EXCEEDED' } }), { status: 429, headers: { 'Retry-After': '7200' } });
      }
    }
    if (u.hostname === 'musicbrainz.org') {
      if (u.pathname.endsWith('/artist')) return json({ artists: [{ id: 'mb-lune', name: 'Lune' }, { id: 'mb-other', name: 'Lune' }] });
      const own = u.toString().includes('mb-lune');
      const groups = (own ? ['Nuit', 'Jour'] : ['Autre']).map((title, i) => ({ id: `rg-${own}-${i}`, title, 'primary-type': 'Single', 'first-release-date': '2019-05-03' }));
      return json({ 'release-groups': groups, 'release-group-count': groups.length });
    }
    return lune(input);
  }) as typeof fetch;
  const realNow = Date.now;
  spotifyUp = true;
  deezerDown = false;
  db.prepare('UPDATE artists SET deezer_id = NULL, itunes_artist_id = NULL, musicbrainz_id = NULL').run();
  db.prepare(`UPDATE artists SET spotify_id = NULL, status = 'inactive'`).run();
  db.prepare('DELETE FROM evidence').run();
  try {
    const id = addArtist('Lune', { deezer_id: '31' });
    follow(id);
    const report = await scheduler.runArtistOnce(id);
    assert.deepEqual(report?.linked, ['itunes', 'musicbrainz']);
    const a = artist(id);
    assert.deepEqual([a.spotify_id, a.deezer_id, a.itunes_artist_id, a.musicbrainz_id], ['sp-lune', '31', '41', 'mb-lune']);
    assert.deepEqual(wouldAlert(id), []);

    // The album quota comes back: Spotify's old catalog arrives, muted.
    albumQuota = true;
    Date.now = () => realNow() + 3 * 3600_000;
    await scheduler.runArtistOnce(id);
    assert.ok(db.prepare(`SELECT 1 FROM evidence WHERE artist_id = ? AND source_type = 'spotify'`).get(id), 'catalog read');
    assert.deepEqual(wouldAlert(id), []);
  } finally {
    Date.now = realNow;
    globalThis.fetch = before;
  }
});
