import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { db } = await import('../src/db.js');
const links = await import('../src/spotifyLinks.js');
const { sameArtistName, sameTitle } = await import('../src/util.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

// Spotify mock: answers per path; `albumsFail` makes the artist catalog fetch fail.
let searchItems: { tracks?: unknown[]; albums?: unknown[]; artists?: unknown[] } = {};
let albumsFail = false;
const calls: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(u.toString());
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.pathname === '/v1/search') {
    return json({
      tracks: { items: searchItems.tracks ?? [] },
      albums: { items: searchItems.albums ?? [] },
      artists: { items: searchItems.artists ?? [] },
    });
  }
  if (/\/v1\/artists\/[^/]+\/albums$/.test(u.pathname)) {
    if (albumsFail) return json({ error: { status: 500 } }, 500);
    const group = u.searchParams.get('include_groups');
    return json({ items: [{
      id: `old-${group}`, name: `Old ${group}`, album_type: group, total_tracks: 1, release_date: '2019-01-01',
      external_urls: { spotify: `https://open.spotify.com/album/old-${group}` },
    }] });
  }
  return json({}, 404);
}) as typeof fetch;
// The mock above, kept for the tests that swap globalThis.fetch.
const realFetchMock = globalThis.fetch;

function addArtist(name: string, spotifyId: string | null = null): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, spotify_id, notify_baseline_at)
    VALUES (?, ?, ?, datetime('now'))`).run(name, name.toLowerCase(), spotifyId);
  const id = Number(r.lastInsertRowid);
  db.prepare('INSERT INTO subscriptions (artist_id) VALUES (?)').run(id);
  return id;
}
function addRelease(artistId: number, title: string, kind = 'song', canonical: string | null = null): number {
  const r = db.prepare(`INSERT INTO releases (artist_id, normalized_title, display_title, release_kind, state, confidence_score, canonical_url)
    VALUES (?, ?, ?, ?, 'notified', 0.9, ?)`).run(artistId, title.toLowerCase(), title, kind, canonical);
  return Number(r.lastInsertRowid);
}
const track = (name: string, url: string, artists: { id: string; name: string }[]) =>
  ({ name, external_urls: { spotify: url }, artists });

test('pickReleaseMatch: same title and artist only; songs prefer tracks, singles prefer single albums', () => {
  const hits = [
    { type: 'album' as const, name: 'Song (feat. X)', url: 'A', album_type: 'single', artists: [{ id: 'a1', name: 'Band' }] },
    { type: 'track' as const, name: 'Song', url: 'T', artists: [{ id: 'a1', name: 'Band' }] },
    { type: 'track' as const, name: 'Song', url: 'OTHER', artists: [{ id: 'zz', name: 'Someone Else' }] },
  ];
  assert.equal(links.pickReleaseMatch(hits, 'Song', 'Band', null, 'song')?.url, 'T');
  assert.equal(links.pickReleaseMatch(hits, 'Song', 'Band', null, 'single')?.url, 'A');
  assert.equal(links.pickReleaseMatch(hits, 'Song', 'Band', 'a1', 'song')?.url, 'T');
  assert.equal(links.pickReleaseMatch(hits, 'Song', 'Band', 'nope', 'song'), null, 'artist ID known: names are not enough');
  assert.equal(links.pickReleaseMatch(hits, 'Other Song', 'Band', null, 'song'), null);
});

test('sameTitle and sameArtistName: letters of every script count', () => {
  for (const [a, b] of [
    ['うっせぇわ', '踊'],
    ['か', 'が'],
    ['花 (English Ver.)', '雪 (English Ver.)'],
    ['÷', '×'],
    ['Песня', 'Другая'],
    ['Song', '歌'],
  ]) assert.equal(sameTitle(a, b), false, `${a} / ${b}`);
  for (const [a, b] of [
    ['うっせぇわ', 'うっせぇわ'],
    ['ギラギラ', 'ｷﾞﾗｷﾞﾗ'], // half-width
    ['踊 (feat. 初音ミク)', '踊'],
    ['新時代 [feat. X]', '新時代'],
    ['Déjà Vu!', 'deja vu'],
    ['Don’t – Stop', "Don't - Stop (Official Music Video)"],
    ['Love ❤️', 'Love ❤'],
    ['÷', '÷'],
  ]) assert.equal(sameTitle(a, b), true, `${a} / ${b}`);
  assert.equal(sameArtistName('米津玄師', '宇多田ヒカル'), false);
  assert.equal(sameArtistName('米津玄師', '米津玄師'), true);
  assert.equal(sameArtistName('VANÈS', 'Vanes'), true);
  assert.equal(sameArtistName('!!!', '???'), false);
});

test('resolveListenUrl: another song with a Japanese title is not a match', async () => {
  const a = addArtist('Ado', 'ado1');
  const deezer = 'https://www.deezer.com/track/77';
  const rel = addRelease(a, 'うっせぇわ', 'song', deezer);
  const ado = [{ id: 'ado1', name: 'Ado' }];
  const other = track('踊', 'https://open.spotify.com/track/wrong', ado);
  try {
    searchItems = { tracks: [other] };
    assert.deepEqual(await links.resolveListenUrl(rel), { url: deezer, exact: false });
    searchItems = { tracks: [other, track('うっせぇわ', 'https://open.spotify.com/track/right', ado)] };
    assert.deepEqual(await links.resolveListenUrl(rel), { url: 'https://open.spotify.com/track/right', exact: true });
  } finally {
    searchItems = {};
  }
});

test('resolveListenUrl: exact match is saved and reused; no match gives an unsaved Spotify search', async () => {
  const a = addArtist('Band');
  const rel = addRelease(a, 'Song', 'song', 'https://www.deezer.com/track/1');
  searchItems = { tracks: [track('Song', 'https://open.spotify.com/track/s1', [{ id: 'a1', name: 'Band' }])] };
  assert.deepEqual(await links.resolveListenUrl(rel), { url: 'https://open.spotify.com/track/s1', exact: true });
  const saved = db.prepare('SELECT spotify_url FROM releases WHERE id = ?').get(rel) as { spotify_url: string };
  assert.equal(saved.spotify_url, 'https://open.spotify.com/track/s1');

  calls.length = 0;
  await links.resolveListenUrl(rel);
  assert.equal(calls.length, 0, 'saved link: no Spotify request');

  const rel2 = addRelease(a, 'Unknown Tune');
  searchItems = {};
  const r = await links.resolveListenUrl(rel2);
  assert.equal(r?.exact, false);
  assert.equal(r?.url, 'https://open.spotify.com/search/Band%20Unknown%20Tune');
  const row = db.prepare('SELECT spotify_url FROM releases WHERE id = ?').get(rel2) as { spotify_url: string | null };
  assert.equal(row.spotify_url, null);
  assert.equal(await links.resolveListenUrl(999999), null);
});

test('resolveListenUrl: without an exact Spotify page, the link of the source that found the release', async () => {
  const a = addArtist('Fallback');
  const saved = (id: number) =>
    (db.prepare('SELECT spotify_url FROM releases WHERE id = ?').get(id) as { spotify_url: string | null }).spotify_url;

  // Spotify answers, but with another song.
  const links4 = ['https://www.deezer.com/track/9', 'https://music.apple.com/fr/album/9', 'https://fallback.bandcamp.com/track/9', 'https://musicbrainz.org/release-group/9'];
  searchItems = { tracks: [track('Something Else', 'https://open.spotify.com/track/no', [{ id: 'f', name: 'Fallback' }])] };
  for (const [i, url] of links4.entries()) {
    const rel = addRelease(a, `Tune ${i}`, 'song', url);
    assert.deepEqual(await links.resolveListenUrl(rel), { url, exact: false });
    assert.equal(saved(rel), null, 'not saved: a later click tries Spotify again');
  }

  // Spotify fails, then doesn't answer at all.
  const rel = addRelease(a, 'Offline', 'song', links4[0]);
  const search = (answer: () => Promise<Response>) => {
    globalThis.fetch = (async (input: string | URL | Request) =>
      new URL(String(input)).pathname === '/v1/search' ? answer() : realFetchMock(input)) as typeof fetch;
  };
  try {
    search(async () => json({ error: 'down' }, 500));
    assert.deepEqual(await links.resolveListenUrl(rel), { url: links4[0], exact: false });
    links.setSearchTimeout(50);
    search(() => new Promise(() => {}));
    assert.deepEqual(await links.resolveListenUrl(rel), { url: links4[0], exact: false });
    // A stored link that isn't http(s) is never used.
    const bad = addRelease(a, 'Bad Link', 'song', 'javascript:alert(1)');
    assert.equal((await links.resolveListenUrl(bad))?.url, 'https://open.spotify.com/search/Fallback%20Bad%20Link');
  } finally {
    links.setSearchTimeout(5_000);
    globalThis.fetch = realFetchMock;
    searchItems = {};
  }
});

test('resolveListenUrl: Spotify evidence on the release is used without a search', async () => {
  const a = addArtist('Evident');
  const rel = addRelease(a, 'Tune');
  db.prepare(`INSERT INTO evidence (artist_id, release_id, source_type, source_key, source_url, raw_title)
    VALUES (?, ?, 'spotify', 'k1', 'https://open.spotify.com/album/ev1', 'Tune')`).run(a, rel);
  calls.length = 0;
  assert.deepEqual(await links.resolveListenUrl(rel), { url: 'https://open.spotify.com/album/ev1', exact: true });
  assert.equal(calls.filter((c) => c.includes('/v1/search')).length, 0);
});

test('linkMissingSpotifyArtists: one exact name links, its catalog is muted; ambiguous names are skipped', async () => {
  for (const id of (db.prepare('SELECT id FROM artists WHERE spotify_id IS NULL').all() as { id: number }[])) {
    db.prepare(`UPDATE artists SET status = 'inactive' WHERE id = ?`).run(id.id);
  }
  const solo = addArtist('Solo Act');
  addArtist('Twin');
  let n = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/search' && u.searchParams.get('type') === 'artist') {
      n++;
      const q = u.searchParams.get('q');
      const items = q === 'Solo Act'
        ? [{ id: 'sp-solo', name: 'Solo Act' }, { id: 'sp-x', name: 'Solo Act Tribute' }]
        : [{ id: 'sp-t1', name: 'Twin' }, { id: 'sp-t2', name: 'TWIN' }];
      return json({ artists: { items } });
    }
    return realFetchMock(input);
  }) as typeof fetch;

  const r = await links.linkMissingSpotifyArtists();
  assert.equal(n, 2);
  assert.deepEqual(r.linked, ['Solo Act']);
  assert.deepEqual(r.skipped, ['Twin']);
  const artist = db.prepare('SELECT spotify_id, notify_baseline_at FROM artists WHERE id = ?').get(solo) as { spotify_id: string; notify_baseline_at: string };
  assert.equal(artist.spotify_id, 'sp-solo');
  assert.ok(artist.notify_baseline_at);

  // Every release now in the feed for that artist is muted on both channels.
  const rels = db.prepare(`SELECT id FROM releases WHERE artist_id = ? AND state IN ('notified','pending')`).all(solo) as { id: number }[];
  assert.ok(rels.length > 0, 'the Spotify catalog was ingested');
  for (const { id } of rels) {
    const muted = db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE release_id = ? AND status = 'muted'`).get(id) as { n: number };
    assert.equal(muted.n, 2, `release ${id} muted on email and discord`);
  }
  const lastRun = db.prepare(`SELECT value FROM adapter_state WHERE key = ?`).get(`lastrun:spotify:${solo}`);
  assert.ok(lastRun, 'the scheduler will not poll Spotify for it right away');
});

test('linkMissingSpotifyArtists: a different Japanese name is not a match', async () => {
  const artist = addArtist('米津玄師');
  searchItems = { artists: [{ id: 'sp-other', name: '宇多田ヒカル' }] };
  const before = globalThis.fetch;
  globalThis.fetch = realFetchMock;
  try {
    assert.ok((await links.linkMissingSpotifyArtists()).skipped.includes('米津玄師'));
    const row = db.prepare('SELECT spotify_id FROM artists WHERE id = ?').get(artist) as { spotify_id: string | null };
    assert.equal(row.spotify_id, null);
  } finally {
    searchItems = {};
    globalThis.fetch = before;
    db.prepare(`UPDATE artists SET status = 'inactive' WHERE id = ?`).run(artist);
  }
});

test('linkMissingSpotifyArtists: a failed catalog fetch undoes the link', async () => {
  const failing = addArtist('Fragile');
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/search' && u.searchParams.get('type') === 'artist') {
      return json({ artists: { items: u.searchParams.get('q') === 'Fragile' ? [{ id: 'sp-fragile', name: 'Fragile' }] : [] } });
    }
    return realFetchMock(input);
  }) as typeof fetch;
  albumsFail = true;
  try {
    const r = await links.linkMissingSpotifyArtists();
    assert.ok(r.skipped.includes('Fragile'));
    const row = db.prepare('SELECT spotify_id FROM artists WHERE id = ?').get(failing) as { spotify_id: string | null };
    assert.equal(row.spotify_id, null);
    assert.equal(db.prepare(`SELECT 1 FROM adapter_state WHERE key = ?`).get(`lastrun:spotify:${failing}`), undefined);
  } finally {
    albumsFail = false;
  }
});

test('parseSpotifyArtistId: URL, intl URL, URI and bare ID; anything else is refused', () => {
  const id = '4Z8W4fKeB5YxbusRsdQVPb';
  assert.equal(links.parseSpotifyArtistId(`https://open.spotify.com/artist/${id}?si=abc`), id);
  assert.equal(links.parseSpotifyArtistId(`https://open.spotify.com/intl-fr/artist/${id}`), id);
  assert.equal(links.parseSpotifyArtistId(`spotify:artist:${id}`), id);
  assert.equal(links.parseSpotifyArtistId(id), id);
  assert.equal(links.parseSpotifyArtistId('https://open.spotify.com/album/4Z8W4fKeB5YxbusRsdQVPb'), null);
  assert.equal(links.parseSpotifyArtistId('https://evil.example/artist/4Z8W4fKeB5YxbusRsdQVPb'), null);
});

test('same-name Spotify artists: the one sharing titles with known releases wins; a tie stays unlinked', async () => {
  const echo = addArtist('Echo');
  addRelease(echo, 'Known Song');
  const tie = addArtist('Mirror');
  const albumRequests: string[] = [];
  addRelease(tie, 'Nothing In Common');
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/search' && u.searchParams.get('type') === 'artist') {
      const q = u.searchParams.get('q');
      const items = q === 'Echo'
        ? [{ id: 'echo-1', name: 'Echo' }, { id: 'echo-2', name: 'ECHO' }]
        : [{ id: 'mirror-1', name: 'Mirror' }, { id: 'mirror-2', name: 'Mirror' }];
      return json({ artists: { items } });
    }
    if (u.pathname === '/v1/search') {
      const tracks = (u.searchParams.get('q') ?? '').startsWith('Known Song')
        ? [track('Known Song', 'https://open.spotify.com/track/e2', [{ id: 'echo-2', name: 'ECHO' }]),
          track('Known Song (Cover)', 'https://open.spotify.com/track/e1', [{ id: 'echo-1', name: 'Echo' }])]
        : [];
      return json({ tracks: { items: tracks }, albums: { items: [] } });
    }
    if (u.pathname.endsWith('/albums')) albumRequests.push(u.pathname);
    return realFetchMock(input);
  }) as typeof fetch;

  assert.equal(await links.linkArtistIfMissing(echo), 'linked');
  assert.equal((db.prepare('SELECT spotify_id FROM artists WHERE id = ?').get(echo) as { spotify_id: string }).spotify_id, 'echo-2');
  assert.deepEqual([...new Set(albumRequests)], ['/v1/artists/echo-2/albums'], 'only the chosen artist\'s albums are read');
  assert.equal(await links.linkArtistIfMissing(tie), 'ambiguous');
  assert.equal(await links.linkArtistIfMissing(tie), 'waiting', 'ambiguous names wait a day before the next try');
  globalThis.fetch = realFetchMock;
});

test('same-name Spotify artists: Japanese titles only count as shared when they are the same', async () => {
  const id = addArtist('Haru');
  addRelease(id, '雪');
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(id) as Parameters<typeof links.findSpotifyArtist>[0];
  const catalogs: Record<string, string> = { 'haru-1': '夏', 'haru-2': '雪' };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/search') {
      return json({
        artists: { items: Object.keys(catalogs).map((h) => ({ id: h, name: 'Haru' })) },
        tracks: { items: Object.entries(catalogs).map(([h, t]) => track(t, `https://open.spotify.com/track/${h}`, [{ id: h, name: 'Haru' }])) },
      });
    }
    return realFetchMock(input);
  }) as typeof fetch;
  try {
    const match = await links.findSpotifyArtist(artist);
    assert.equal(match.status === 'found' && match.spotifyId, 'haru-2');
    catalogs['haru-2'] = '秋';
    assert.equal((await links.findSpotifyArtist(artist)).status, 'ambiguous');
  } finally {
    globalThis.fetch = realFetchMock;
    db.prepare(`UPDATE artists SET status = 'inactive' WHERE id = ?`).run(id);
  }
});

test('linkArtistIfMissing waits for the first poll, and retries an unmatched artist only after the delay', async () => {
  const fresh = addArtist('Brand New');
  db.prepare('UPDATE artists SET notify_baseline_at = NULL WHERE id = ?').run(fresh);
  calls.length = 0;
  assert.equal(await links.linkArtistIfMissing(fresh), 'waiting');
  assert.equal(calls.length, 0, 'no Spotify request before the first poll');

  db.prepare(`UPDATE artists SET notify_baseline_at = datetime('now') WHERE id = ?`).run(fresh);
  searchItems = { artists: [] };
  assert.equal(await links.linkArtistIfMissing(fresh), 'none');
  const next = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(`spotifylink:next:${fresh}`) as { value: string };
  assert.ok(Number(next.value) - Date.now() > 23 * 60 * 60_000, 'no match: next try in a day');
  assert.equal(await links.linkArtistIfMissing(fresh), 'waiting');
  assert.equal(await links.linkArtistIfMissing(fresh, { force: true }), 'none', '"Check now" skips the delay');
  searchItems = {};
});

test('an artist the name search misses is found through the artists credited on its known titles', async () => {
  const small = addArtist('Vanès');
  addRelease(small, 'You & Me');
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/search' && u.searchParams.get('type') === 'artist') {
      return json({ artists: { items: [{ id: 'famous', name: 'Vanessa' }] } });
    }
    if (u.pathname === '/v1/search') {
      return json({ tracks: { items: [track('You & Me', 'https://open.spotify.com/track/ym', [{ id: 'vanes-id', name: 'VANÈS' }, { id: 'feat', name: 'Guest' }])] }, albums: { items: [] } });
    }
    return realFetchMock(input);
  }) as typeof fetch;
  assert.equal(await links.linkArtistIfMissing(small), 'linked');
  assert.equal((db.prepare('SELECT spotify_id FROM artists WHERE id = ?').get(small) as { spotify_id: string }).spotify_id, 'vanes-id');
  globalThis.fetch = realFetchMock;
});
