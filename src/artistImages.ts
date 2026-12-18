import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { config, userAgent } from './config.js';
import * as spotify from './adapters/spotify.js';
import * as deezer from './adapters/deezer.js';
import * as musicbrainz from './adapters/musicbrainz.js';
import * as itunes from './adapters/itunes.js';
import { normalizeArtistName, safeHttpUrl } from './util.js';
import type { ArtistRow } from './types.js';

/** A found picture is checked again after a week. */
const REFRESH_MS = 7 * 24 * 60 * 60_000;
/** No picture found (or the lookup failed): try again after a day. */
const RETRY_MS = 24 * 60 * 60_000;

export type ImageSource = 'spotify' | 'deezer' | 'wikidata' | 'apple' | 'bandcamp' | 'site';
type Found = { url: string; source: ImageSource };
type ImageState = { at: number; source: ImageSource | null; spotifyId: string | null };
const stateKey = (artistId: number) => `artistimage:${artistId}`;

/** Spotify gives 640, 320 and 160 px: the smallest one at least 120 px wide. */
export function pickArtistImage(images: { url: string; width?: number }[] | undefined): string | null {
  if (!images?.length) return null;
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return safeHttpUrl((sorted.find((i) => (i.width ?? 0) >= 120) ?? sorted[sorted.length - 1]).url);
}

/** Deezer answers with an empty-hash placeholder URL for artists without a picture. */
const isDeezerPlaceholder = (u: string) => /\/images\/artist\/\//.test(u);

const sameName = (a: string, b: string) => normalizeArtistName(a) === normalizeArtistName(b);

/** og:image of an HTML page, resolved against the page URL. */
export function ogImageFromHtml(html: string, pageUrl: string): string | null {
  const m = /<meta\b[^>]*\b(?:property|name)=["']og:image(?::url)?["'][^>]*\bcontent=["']([^"']+)["']/i.exec(html)
    ?? /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\b(?:property|name)=["']og:image(?::url)?["']/i.exec(html);
  if (!m) return null;
  try {
    return safeHttpUrl(new URL(m[1].replace(/&amp;/g, '&'), pageUrl).href);
  } catch {
    return null;
  }
}

async function fetchOgImage(pageUrl: string): Promise<string | null> {
  const safe = safeHttpUrl(pageUrl);
  if (!safe) return null;
  const res = await fetch(safe, {
    headers: { 'User-Agent': userAgent(), Accept: 'text/html' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? '')) return null;
  const html = (await res.text()).slice(0, 512 * 1024);
  return ogImageFromHtml(html, res.url || safe);
}

/** Apple's artist picture as a 320 px square (its og:image is a 1200x630 card). */
export function appleSquare(url: string): string {
  return url.replace(/\/\d+x\d+[a-z]*\.(?:png|jpe?g|webp)$/i, '/320x320cc.jpg');
}

// One lookup per source, in the order they are tried. Each returns null when
// that source has no picture for the artist.
const SOURCES: { source: ImageSource; find: (a: ArtistRow) => Promise<string | null> }[] = [
  {
    source: 'spotify',
    find: async (a) => (a.spotify_id && spotify.isAvailable('artists')
      ? pickArtistImage((await spotify.getArtist(a.spotify_id))?.images)
      : null),
  },
  {
    source: 'deezer',
    find: async (a) => {
      let pic: string | undefined;
      if (a.deezer_id) {
        pic = (await deezer.getArtist(a.deezer_id))?.picture_medium;
      } else {
        const hits = (await deezer.searchArtists(a.canonical_name, 10)).filter((h) => sameName(h.name, a.canonical_name));
        if (hits.length === 1) pic = hits[0].picture_medium;
      }
      const url = safeHttpUrl(pic ?? null);
      return url && !isDeezerPlaceholder(url) ? url : null;
    },
  },
  {
    // MusicBrainz -> Wikidata (P18 "image") -> Wikimedia Commons thumbnail.
    source: 'wikidata',
    find: async (a) => {
      if (!a.musicbrainz_id) return null;
      const ids = await musicbrainz.getArtistExternalIds(a.musicbrainz_id);
      const q = ids?.urls.map((u) => /wikidata\.org\/wiki\/(Q\d+)$/.exec(u)?.[1]).find(Boolean);
      if (!q) return null;
      const res = await fetch(`https://www.wikidata.org/wiki/Special:EntityData/${q}.json`, {
        headers: { 'User-Agent': userAgent(), Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      type Claim = { mainsnak?: { datavalue?: { value?: unknown } } };
      const json = (await res.json()) as { entities?: Record<string, { claims?: { P18?: Claim[] } }> };
      const file = json.entities?.[q]?.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
      return typeof file === 'string' && file
        ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=200`
        : null;
    },
  },
  {
    // Apple Music artist page (by iTunes ID, else one exact-name search hit).
    source: 'apple',
    find: async (a) => {
      let link: string | undefined;
      if (a.itunes_artist_id) {
        link = (await itunes.getArtist(a.itunes_artist_id))?.artistLinkUrl;
      } else {
        const hits = (await itunes.searchArtists(a.canonical_name, 10)).filter((h) => sameName(h.artistName, a.canonical_name));
        if (hits.length === 1) link = hits[0].artistLinkUrl;
      }
      if (!link) return null;
      const og = await fetchOgImage(link);
      return og && /mzstatic\.com/.test(og) ? appleSquare(og) : null;
    },
  },
  {
    source: 'bandcamp',
    find: async (a) => (a.bandcamp_subdomain && /^[a-z0-9-]+$/i.test(a.bandcamp_subdomain)
      ? fetchOgImage(`https://${a.bandcamp_subdomain}.bandcamp.com/`)
      : null),
  },
  {
    source: 'site',
    find: async (a) => (a.official_site_url ? fetchOgImage(a.official_site_url) : null),
  },
];

/**
 * The artist's picture from the first source that has one: Spotify, Deezer,
 * Wikidata (via MusicBrainz), Apple Music, Bandcamp, the official site. A
 * source that fails is skipped. null when none has one.
 */
export async function fetchArtistImage(artist: ArtistRow): Promise<Found | null> {
  for (const s of SOURCES) {
    try {
      const url = await s.find(artist);
      if (url) return { url, source: s.source };
    } catch (err) {
      console.warn(`[images] ${s.source} for ${artist.canonical_name}:`, (err as Error).message);
    }
  }
  return null;
}

/**
 * Fetch and save the artist's picture (artists.image_url) when it is due: never
 * fetched, a week old, a day after finding none, or the artist got a Spotify ID
 * since the last try (Spotify's picture comes first). Called after each
 * artist's poll. A picture already saved is kept when the lookup finds nothing,
 * and a picture the user set (image_source 'custom') is never replaced.
 */
export async function refreshArtistImage(artistId: number, opts: { force?: boolean } = {}): Promise<boolean> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist || artist.image_source === 'custom') return false;
  const row = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(stateKey(artistId)) as { value: string } | undefined;
  let prev: ImageState | null = null;
  try { prev = row ? JSON.parse(row.value) as ImageState : null; } catch { prev = null; }
  const newSpotifyId = !!artist.spotify_id && spotify.isAvailable('artists') && prev?.spotifyId !== artist.spotify_id;
  const due = !prev || Date.now() - prev.at >= (prev.source ? REFRESH_MS : RETRY_MS);
  if (!opts.force && !due && !newSpotifyId) return false;

  const found = await fetchArtistImage(artist);
  // The user may have set a picture while the lookup ran.
  if (found) {
    db.prepare(`UPDATE artists SET image_url = ?, image_source = ? WHERE id = ? AND COALESCE(image_source, '') != 'custom'`)
      .run(found.url, found.source, artistId);
  }
  const next: ImageState = { at: Date.now(), source: found?.source ?? null, spotifyId: artist.spotify_id ?? null };
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(stateKey(artistId), JSON.stringify(next));
  return !!found;
}

// --- Pictures the user sets ---------------------------------------------------

export const CUSTOM_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as const;
export type ImageExt = keyof typeof IMAGE_TYPES;
export const IMAGE_MIME_TYPES = Object.values(IMAGE_TYPES);

/** The image type from the file's first bytes (not from what the browser claims). */
export function detectImageType(buf: Buffer): ImageExt | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

export const imageMime = (ext: ImageExt) => IMAGE_TYPES[ext];
const customDir = () => path.join(config.paths.data, 'artist-images');

/** The saved upload for an artist, if any. */
export function customImageFile(artistId: number): { file: string; ext: ImageExt } | null {
  for (const ext of Object.keys(IMAGE_TYPES) as ImageExt[]) {
    const file = path.join(customDir(), `${artistId}.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}

export function removeCustomImageFile(artistId: number): void {
  for (;;) {
    const f = customImageFile(artistId);
    if (!f) return;
    fs.rmSync(f.file, { force: true });
  }
}

/** Save an uploaded picture; it is served by GET /api/artists/:id/image. */
export function saveCustomImage(artistId: number, buf: Buffer): string {
  const ext = detectImageType(buf);
  if (!ext) throw new Error('Not a PNG, JPEG, GIF or WebP image');
  if (buf.length > CUSTOM_IMAGE_MAX_BYTES) throw new Error('Image is larger than 5 MB');
  fs.mkdirSync(customDir(), { recursive: true });
  removeCustomImageFile(artistId);
  fs.writeFileSync(path.join(customDir(), `${artistId}.${ext}`), buf);
  const url = `/api/artists/${artistId}/image?v=${Date.now()}`;
  db.prepare(`UPDATE artists SET image_url = ?, image_source = 'custom' WHERE id = ?`).run(url, artistId);
  return url;
}

/** Use an image link the user pasted (http or https). */
export function setCustomImageUrl(artistId: number, input: string): string {
  const url = safeHttpUrl(input.trim());
  if (!url) throw new Error('The link must start with http:// or https://');
  removeCustomImageFile(artistId);
  db.prepare(`UPDATE artists SET image_url = ?, image_source = 'custom' WHERE id = ?`).run(url, artistId);
  return url;
}

/** Drop the user's picture and look the artist's picture up again. */
export async function resetArtistImage(artistId: number): Promise<string | null> {
  removeCustomImageFile(artistId);
  db.prepare(`UPDATE artists SET image_url = NULL, image_source = NULL WHERE id = ?`).run(artistId);
  await refreshArtistImage(artistId, { force: true });
  return (db.prepare('SELECT image_url FROM artists WHERE id = ?').get(artistId) as { image_url: string | null } | undefined)?.image_url ?? null;
}
