import { db } from './db.js';
import * as spotify from './adapters/spotify.js';
import * as deezer from './adapters/deezer.js';
import { safeHttpUrl } from './util.js';
import type { ArtistRow } from './types.js';

/** A found picture is checked again after a week. */
const REFRESH_MS = 7 * 24 * 60 * 60_000;
/** No picture found (or the lookup failed): try again after a day. */
const RETRY_MS = 24 * 60 * 60_000;

type ImageState = { at: number; source: 'spotify' | 'deezer' | null; spotifyId: string | null };
const stateKey = (artistId: number) => `artistimage:${artistId}`;

/** Spotify gives 640, 320 and 160 px: the smallest one at least 120 px wide. */
export function pickArtistImage(images: { url: string; width?: number }[] | undefined): string | null {
  if (!images?.length) return null;
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return safeHttpUrl((sorted.find((i) => (i.width ?? 0) >= 120) ?? sorted[sorted.length - 1]).url);
}

/** Deezer answers with an empty-hash placeholder URL for artists without a picture. */
const isDeezerPlaceholder = (u: string) => /\/images\/artist\/\//.test(u);

/** The artist's picture: Spotify first, then Deezer. null when neither has one. */
export async function fetchArtistImage(
  artist: Pick<ArtistRow, 'spotify_id' | 'deezer_id'>,
): Promise<{ url: string; source: 'spotify' | 'deezer' } | null> {
  if (artist.spotify_id && spotify.isAvailable()) {
    const url = pickArtistImage((await spotify.getArtist(artist.spotify_id))?.images);
    if (url) return { url, source: 'spotify' };
  }
  if (artist.deezer_id) {
    const d = await deezer.getArtist(artist.deezer_id);
    const url = safeHttpUrl(d?.picture_medium ?? null);
    if (url && !isDeezerPlaceholder(url)) return { url, source: 'deezer' };
  }
  return null;
}

/**
 * Fetch and save the artist's picture (artists.image_url) when it is due: never
 * fetched, a week old, a day after finding none, or the artist got a Spotify ID
 * since the last try (Spotify's picture replaces Deezer's). Called after each
 * artist's poll, so it costs one request per artist per week. A picture already
 * saved is kept when the new lookup finds nothing.
 */
export async function refreshArtistImage(artistId: number, opts: { force?: boolean } = {}): Promise<boolean> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist) return false;
  const row = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(stateKey(artistId)) as { value: string } | undefined;
  let prev: ImageState | null = null;
  try { prev = row ? JSON.parse(row.value) as ImageState : null; } catch { prev = null; }
  const newSpotifyId = !!artist.spotify_id && spotify.isAvailable() && prev?.spotifyId !== artist.spotify_id;
  const due = !prev || Date.now() - prev.at >= (prev.source ? REFRESH_MS : RETRY_MS);
  if (!opts.force && !due && !newSpotifyId) return false;

  let found: Awaited<ReturnType<typeof fetchArtistImage>> = null;
  try {
    found = await fetchArtistImage(artist);
  } catch (err) {
    console.warn(`[images] ${artist.canonical_name}:`, (err as Error).message);
  }
  if (found) db.prepare('UPDATE artists SET image_url = ? WHERE id = ?').run(found.url, artistId);
  const next: ImageState = { at: Date.now(), source: found?.source ?? null, spotifyId: artist.spotify_id ?? null };
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(stateKey(artistId), JSON.stringify(next));
  return !!found;
}
