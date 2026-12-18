import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTempEnv } from './helpers.js';

useTempEnv({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret' });
const { db } = await import('../src/db.js');
const images = await import('../src/artistImages.js');

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const calls: string[] = [];
let spotifyImages: { url: string; width: number }[] = [];
let deezerPicture = 'https://cdn-images.dzcdn.net/images/artist/abc123/250x250-000000-80-0-0.jpg';
let deezerSearch: { id: number; name: string; picture_medium?: string }[] = [];
let wikidataP18: string | null = null;
globalThis.fetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  calls.push(`${u.hostname}${u.pathname}`);
  if (u.hostname === 'accounts.spotify.com') return json({ access_token: 't', expires_in: 3600 });
  if (u.hostname === 'api.spotify.com' && u.pathname.startsWith('/v1/artists/')) return json({ id: 'x', name: 'X', images: spotifyImages });
  if (u.hostname === 'api.deezer.com' && u.pathname.startsWith('/artist/')) return json({ id: 1, name: 'X', picture_medium: deezerPicture });
  if (u.hostname === 'api.deezer.com' && u.pathname === '/search/artist') return json({ data: deezerSearch });
  if (u.hostname === 'musicbrainz.org') return json({ relations: [{ type: 'wikidata', url: { resource: 'https://www.wikidata.org/wiki/Q42' } }] });
  if (u.hostname === 'www.wikidata.org') return json({ entities: { Q42: { claims: wikidataP18 ? { P18: [{ mainsnak: { datavalue: { value: wikidataP18 } } }] } : {} } } });
  if (u.hostname === 'itunes.apple.com') return json({ results: [{ artistId: 9, artistName: 'Only Apple', artistLinkUrl: 'https://music.apple.com/us/artist/only-apple/9' }] });
  if (u.hostname === 'music.apple.com') {
    return new Response('<html><head><meta property="og:image" content="https://is1-ssl.mzstatic.com/image/thumb/a/b.png/1200x630cw.png"></head></html>', { headers: { 'Content-Type': 'text/html' } });
  }
  return json({}, 404);
}) as typeof fetch;

function addArtist(name: string, ids: { spotify_id?: string; deezer_id?: string; musicbrainz_id?: string }): number {
  const r = db.prepare(`INSERT INTO artists (canonical_name, normalized_name, spotify_id, deezer_id, musicbrainz_id) VALUES (?, ?, ?, ?, ?)`)
    .run(name, name.toLowerCase(), ids.spotify_id ?? null, ids.deezer_id ?? null, ids.musicbrainz_id ?? null);
  return Number(r.lastInsertRowid);
}
const pic = (id: number) => (db.prepare('SELECT image_url FROM artists WHERE id = ?').get(id) as { image_url: string | null }).image_url;

test('pickArtistImage takes the smallest picture at least 120 px wide', () => {
  assert.equal(images.pickArtistImage([
    { url: 'https://i.scdn.co/image/640', width: 640 },
    { url: 'https://i.scdn.co/image/160', width: 160 },
    { url: 'https://i.scdn.co/image/320', width: 320 },
  ]), 'https://i.scdn.co/image/160');
  assert.equal(images.pickArtistImage([{ url: 'https://i.scdn.co/image/64', width: 64 }]), 'https://i.scdn.co/image/64');
  assert.equal(images.pickArtistImage([{ url: 'javascript:alert(1)', width: 300 }]), null);
  assert.equal(images.pickArtistImage([]), null);
});

test('Spotify picture first, Deezer when Spotify has none, nothing for a Deezer placeholder', async () => {
  spotifyImages = [{ url: 'https://i.scdn.co/image/sp160', width: 160 }];
  const both = addArtist('Both', { spotify_id: 'sp1', deezer_id: '1' });
  assert.equal(await images.refreshArtistImage(both), true);
  assert.equal(pic(both), 'https://i.scdn.co/image/sp160');

  spotifyImages = [];
  const deezerOnly = addArtist('Deezer Only', { spotify_id: 'sp2', deezer_id: '2' });
  await images.refreshArtistImage(deezerOnly);
  assert.equal(pic(deezerOnly), deezerPicture);

  deezerPicture = 'https://cdn-images.dzcdn.net/images/artist//250x250-000000-80-0-0.jpg';
  const none = addArtist('No Picture', { deezer_id: '3' });
  assert.equal(await images.refreshArtistImage(none), false);
  assert.equal(pic(none), null);
});

test('refresh is skipped until due, but runs again once the artist gets a Spotify ID', async () => {
  deezerPicture = 'https://cdn-images.dzcdn.net/images/artist/def456/250x250-000000-80-0-0.jpg';
  const a = addArtist('Later Linked', { deezer_id: '4' });
  await images.refreshArtistImage(a);
  assert.equal(pic(a), deezerPicture);

  calls.length = 0;
  assert.equal(await images.refreshArtistImage(a), false);
  assert.equal(calls.length, 0, 'not due yet: no request');

  spotifyImages = [{ url: 'https://i.scdn.co/image/linked', width: 160 }];
  db.prepare(`UPDATE artists SET spotify_id = 'sp4' WHERE id = ?`).run(a);
  assert.equal(await images.refreshArtistImage(a), true);
  assert.equal(pic(a), 'https://i.scdn.co/image/linked');

  // A lookup that finds nothing keeps the saved picture.
  spotifyImages = [];
  deezerPicture = '';
  await images.refreshArtistImage(a, { force: true });
  assert.equal(pic(a), 'https://i.scdn.co/image/linked');
});

const source = (id: number) => (db.prepare('SELECT image_source FROM artists WHERE id = ?').get(id) as { image_source: string | null }).image_source;

test('fallbacks: Deezer search by exact name, then Wikimedia via MusicBrainz, then Apple Music', async () => {
  spotifyImages = [];
  deezerSearch = [{ id: 5, name: 'Searchable', picture_medium: 'https://cdn-images.dzcdn.net/images/artist/s5/250x250.jpg' }, { id: 6, name: 'Searchable Tribute' }];
  const bySearch = addArtist('Searchable', { spotify_id: 'spA' });
  await images.refreshArtistImage(bySearch);
  assert.equal(pic(bySearch), 'https://cdn-images.dzcdn.net/images/artist/s5/250x250.jpg');
  assert.equal(source(bySearch), 'deezer');

  deezerSearch = [];
  wikidataP18 = 'Band on stage.jpg';
  const byWiki = addArtist('Wiki Band', { musicbrainz_id: 'mb-1' });
  await images.refreshArtistImage(byWiki);
  assert.equal(pic(byWiki), 'https://commons.wikimedia.org/wiki/Special:FilePath/Band%20on%20stage.jpg?width=200');
  assert.equal(source(byWiki), 'wikidata');

  wikidataP18 = null;
  const byApple = addArtist('Only Apple', { musicbrainz_id: 'mb-2' });
  await images.refreshArtistImage(byApple);
  assert.equal(pic(byApple), 'https://is1-ssl.mzstatic.com/image/thumb/a/b.png/320x320cc.jpg');
  assert.equal(source(byApple), 'apple');
});

test('ogImageFromHtml: either attribute order, relative URLs, nothing for javascript:', () => {
  assert.equal(images.ogImageFromHtml('<meta content="/img/a.jpg" property="og:image">', 'https://band.example/x/'), 'https://band.example/img/a.jpg');
  assert.equal(images.ogImageFromHtml("<meta property='og:image' content='https://cdn.example/a.jpg?x=1&amp;y=2'>", 'https://band.example/'), 'https://cdn.example/a.jpg?x=1&y=2');
  assert.equal(images.ogImageFromHtml('<meta property="og:image" content="javascript:alert(1)">', 'https://band.example/'), null);
  assert.equal(images.ogImageFromHtml('<title>none</title>', 'https://band.example/'), null);
});

test('detectImageType reads the first bytes, whatever the file claims to be', () => {
  assert.equal(images.detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'png');
  assert.equal(images.detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
  assert.equal(images.detectImageType(Buffer.from('GIF89a......')), 'gif');
  assert.equal(images.detectImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(images.detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
});
