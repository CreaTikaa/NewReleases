import { db } from './db.js';
import { sameArtistName, titleKey as anyTitleKey } from './util.js';
import * as deezer from './adapters/deezer.js';
import * as itunes from './adapters/itunes.js';
import * as mb from './adapters/musicbrainz.js';
import { refreshArtistImage } from './artistImages.js';
import type { ArtistRow } from './types.js';

/**
 * An artist is followed from one source, but every source should check it:
 * Deezer and iTunes do so every hour, while Spotify's quota allows about one
 * check a day (pollInterval). Here an artist gets the Deezer, iTunes and
 * MusicBrainz IDs it lacks, found by name and confirmed by release titles. The
 * titles are the ones already known, or, for an artist followed while Spotify
 * is down, the ones Deezer and iTunes have in common. Spotify itself is linked
 * by spotifyLinks.ts.
 */

/** Tried again a day later when nothing was found. */
const RETRY_MS = 24 * 60 * 60_000;
/** Same-named artists looked at per source (each costs one request). */
const MAX_CANDIDATES = 3;

export interface SourceCandidate { id: string; name: string; titles: string[] }

/** iTunes names singles and EPs "Title - Single" / "Title - EP". */
function titleKey(title: string): string {
  return anyTitleKey(title.replace(/\s+-\s+(single|ep)\s*$/i, ''));
}

/**
 * The candidate that is this artist: exactly the same name, and at least two
 * release titles in common (one when only one is known). Two candidates that
 * both qualify are ambiguous: null.
 */
export function pickSameArtist(name: string, knownTitles: string[], candidates: SourceCandidate[]): string | null {
  const known = new Set(knownTitles.map(titleKey).filter(Boolean));
  if (!known.size) return null;
  const need = Math.min(2, known.size);
  const matches = candidates.filter((c) => {
    if (!sameArtistName(c.name, name)) return false;
    const shared = new Set(c.titles.map(titleKey).filter((t) => known.has(t)));
    return shared.size >= need;
  });
  return matches.length === 1 ? matches[0].id : null;
}

/**
 * For an artist with no known titles: Deezer and iTunes confirm each other.
 * Only when each has exactly one artist with exactly this name, and the two
 * share at least two release titles.
 */
export function pickMutualMatch(
  name: string, deezerHits: SourceCandidate[], itunesHits: SourceCandidate[],
): { deezer: string; itunes: string } | null {
  const same = (l: SourceCandidate[]) => l.filter((c) => sameArtistName(c.name, name));
  const [dz, it] = [same(deezerHits), same(itunesHits)];
  if (dz.length !== 1 || it.length !== 1) return null;
  const known = new Set(dz[0].titles.map(titleKey).filter(Boolean));
  const shared = new Set(it[0].titles.map(titleKey).filter((t) => known.has(t)));
  return shared.size >= 2 ? { deezer: dz[0].id, itunes: it[0].id } : null;
}

/** Only Spotify covers this artist: no other source ID at all. */
export function onlySpotify(a: ArtistRow): boolean {
  return a.entity_type === 'artist' && !!a.spotify_id && !a.deezer_id && !a.itunes_artist_id
    && !a.musicbrainz_id && !a.rss_url;
}

async function deezerCandidates(name: string): Promise<SourceCandidate[]> {
  const hits = (await deezer.searchArtists(name, 10))
    .filter((h) => sameArtistName(h.name, name)).slice(0, MAX_CANDIDATES);
  const out: SourceCandidate[] = [];
  for (const h of hits) out.push({ id: String(h.id), name: h.name, titles: await deezer.getAlbumTitles(String(h.id)) });
  return out;
}

async function itunesCandidates(name: string): Promise<SourceCandidate[]> {
  const hits = (await itunes.searchArtists(name, 10))
    .filter((h) => sameArtistName(h.artistName, name)).slice(0, MAX_CANDIDATES);
  const out: SourceCandidate[] = [];
  for (const h of hits) out.push({ id: String(h.artistId), name: h.artistName, titles: await itunes.getAlbumTitles(String(h.artistId)) });
  return out;
}

async function musicbrainzCandidates(name: string): Promise<SourceCandidate[]> {
  const hits = (await mb.searchArtists(name, 10))
    .filter((h) => sameArtistName(h.name, name)).slice(0, MAX_CANDIDATES);
  const out: SourceCandidate[] = [];
  for (const h of hits) out.push({ id: h.id, name: h.name, titles: (await mb.listReleaseGroups(h.id)).map((g) => g.title) });
  return out;
}

const FIELD = { deezer: 'deezer_id', itunes: 'itunes_artist_id', musicbrainz: 'musicbrainz_id' } as const;
type LinkSource = keyof typeof FIELD;
const CANDIDATES: Record<LinkSource, (name: string) => Promise<SourceCandidate[]>> = {
  deezer: deezerCandidates, itunes: itunesCandidates, musicbrainz: musicbrainzCandidates,
};

/** True, and the try is recorded, unless the last one was less than a day ago. */
function claimTry(key: string, force: boolean | undefined): boolean {
  const last = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(key) as { value: string } | undefined;
  if (!force && last && Date.now() - Number(last.value) < RETRY_MS) return false;
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, String(Date.now()));
  return true;
}

/** Discarded releases count: they are the artist's too, only not shown. */
export function knownTitles(artistId: number): string[] {
  return (db.prepare('SELECT display_title FROM releases WHERE artist_id = ?').all(artistId) as { display_title: string }[]).map((r) => r.display_title);
}

/** Save a source ID. False when another followed artist already uses it (UNIQUE column). */
function saveLink(artist: ArtistRow, source: LinkSource, id: string): boolean {
  const field = FIELD[source];
  if (db.prepare(`SELECT 1 FROM artists WHERE ${field} = ?`).get(id)) return false;
  // The new source brings the whole back catalog. Clearing the baseline in the
  // same UPDATE makes the next baselineArtist mute it; with the old baseline
  // kept, that call does nothing and the catalog goes out as alerts.
  db.prepare(
    `UPDATE artists SET ${field} = ?, notify_baseline_at = NULL, updated_at = datetime('now') WHERE id = ?`,
  ).run(id, artist.id);
  console.log(`[links] ${artist.canonical_name}: linked ${source} ${id}`);
  return true;
}

/**
 * Link an artist to the sources it lacks, confirmed by the releases already
 * known; without any, it does nothing (see linkWithoutTitles). At most once a
 * day per artist unless `force`. Refreshes the picture after a link. Returns
 * the sources linked.
 */
export async function linkOtherSources(artistId: number, opts: { force?: boolean } = {}): Promise<string[]> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist || artist.entity_type !== 'artist') return [];
  const missing = (Object.keys(FIELD) as LinkSource[]).filter((source) => !artist[FIELD[source]]);
  const titles = knownTitles(artistId);
  if (!missing.length || !titles.length || !claimTry(`sourcelink:${artistId}`, opts.force)) return [];

  const linked: string[] = [];
  for (const source of missing) {
    try {
      const id = pickSameArtist(artist.canonical_name, titles, await CANDIDATES[source](artist.canonical_name));
      if (id && saveLink(artist, source, id)) linked.push(source);
    } catch (err) {
      console.warn(`[links] ${artist.canonical_name} (${source}):`, (err as Error).message);
    }
  }
  // A Deezer ID can bring the picture Spotify couldn't give.
  if (linked.length) await refreshArtistImage(artistId, { force: true }).catch(() => false);
  return linked;
}

/**
 * The same for an artist followed while Spotify is down: no release is known,
 * so Deezer and iTunes have to confirm each other (pickMutualMatch). Called
 * only after a failed Spotify check, because Spotify's own titles are better
 * proof. Its daily limit is separate, so a failed try here doesn't hold back
 * linkOtherSources once Spotify answers again.
 */
export async function linkWithoutTitles(artistId: number, opts: { force?: boolean } = {}): Promise<string[]> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist || !onlySpotify(artist) || knownTitles(artistId).length) return [];
  if (!claimTry(`sourcelink-mutual:${artistId}`, opts.force)) return [];

  const linked: string[] = [];
  try {
    const name = artist.canonical_name;
    const match = pickMutualMatch(name, await deezerCandidates(name), await itunesCandidates(name));
    if (!match) return [];
    for (const source of ['deezer', 'itunes'] as const) {
      if (saveLink(artist, source, match[source])) linked.push(source);
    }
  } catch (err) {
    console.warn(`[links] ${artist.canonical_name} (deezer + itunes):`, (err as Error).message);
  }
  if (linked.length) await refreshArtistImage(artistId, { force: true }).catch(() => false);
  return linked;
}
