import cron from 'node-cron';
import { db } from './db.js';
import { config } from './config.js';
import type { ArtistRow, RawEvidence } from './types.js';
import * as mb from './adapters/musicbrainz.js';
import * as itunes from './adapters/itunes.js';
import * as spotify from './adapters/spotify.js';
import * as deezer from './adapters/deezer.js';
import * as rss from './adapters/rss.js';
import { ingestEvidence } from './pipeline/ingest.js';
import { dispatchPendingNotifications, baselineArtist } from './notifications/sender.js';
import { linkArtistIfMissing } from './spotifyLinks.js';
import { refreshArtistImage } from './artistImages.js';
import { knownTitles, linkOtherSources, linkWithoutTitles, onlySpotify } from './sourceLinks.js';

type Adapter = (a: ArtistRow) => Promise<RawEvidence[]>;

const adapters: Record<string, { fn: Adapter; intervalMin: number }> = {
  musicbrainz: { fn: mb.fetchEvidenceForArtist, intervalMin: config.poll.musicbrainzMin },
  itunes: { fn: itunes.fetchEvidenceForArtist, intervalMin: config.poll.itunesMin },
  spotify: { fn: spotify.fetchEvidenceForArtist, intervalMin: config.poll.spotifyMin },
  deezer: { fn: deezer.fetchEvidenceForArtist, intervalMin: config.poll.deezerMin },
  rss: { fn: rss.fetchEvidenceForArtist, intervalMin: config.poll.rssMin },
};

function getState(key: string): number {
  const row = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? Number(row.value) || 0 : 0;
}

function setState(key: string, value: number): void {
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, String(value));
}

/**
 * Minutes between two polls of a source. Spotify gives a personal app a small
 * daily quota for these requests (two per poll), so it is asked at most once a
 * day, whatever the setting; Deezer and iTunes, linked to every artist they
 * know, catch new releases in between.
 */
const SPOTIFY_MIN = 24 * 60;
export function pollInterval(source: string, baseMin: number, mult: number): number {
  return source === 'spotify' ? Math.max(baseMin, SPOTIFY_MIN) : baseMin * mult;
}

function shouldRun(adapter: string, artistId: number, intervalMin: number): boolean {
  const key = `lastrun:${adapter}:${artistId}`;
  const last = getState(key);
  return Date.now() - last >= intervalMin * 60_000;
}

/**
 * This source has never given anything for this artist: no successful poll on
 * record and no evidence. Its first answer is then the back catalog, whether
 * the source was just linked or its earlier polls all failed.
 */
function isFirstCatalog(adapter: string, artistId: number): boolean {
  return !getState(`lastrun:${adapter}:${artistId}`)
    && !db.prepare('SELECT 1 FROM evidence WHERE artist_id = ? AND source_type = ? LIMIT 1').get(artistId, adapter);
}

function markRun(adapter: string, artistId: number): void {
  setState(`lastrun:${adapter}:${artistId}`, Date.now());
}

// --- Per-adapter health (shown in the UI's source-health panel) -------------

interface AdapterHealth {
  ok_count: number;
  err_count: number;
  last_ok: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

function readHealth(adapter: string): AdapterHealth {
  const row = db.prepare('SELECT value FROM adapter_state WHERE key = ?').get(`health:${adapter}`) as { value: string } | undefined;
  if (row) {
    try { return JSON.parse(row.value) as AdapterHealth; } catch { /* fall through */ }
  }
  return { ok_count: 0, err_count: 0, last_ok: null, last_error: null, last_error_at: null };
}

function recordHealth(adapter: string, ok: boolean, error?: string): void {
  const h = readHealth(adapter);
  if (ok) {
    h.ok_count++;
    h.last_ok = new Date().toISOString();
  } else {
    h.err_count++;
    h.last_error = (error ?? 'unknown error').slice(0, 300);
    h.last_error_at = new Date().toISOString();
  }
  db.prepare(
    `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(`health:${adapter}`, JSON.stringify(h));
}

export function adapterHealthReport(): Record<string, AdapterHealth & { interval_min: number }> {
  const out: Record<string, AdapterHealth & { interval_min: number }> = {};
  for (const [name, a] of Object.entries(adapters)) {
    out[name] = { ...readHealth(name), interval_min: a.intervalMin };
  }
  return out;
}

// --- Adaptive poll cadence ---------------------------------------------------
// Artists that haven't released anything in a long time get polled less often.
// ≤18 months since last release → full rate; ≤36 months → 2× interval;
// older/dormant → 4×. Artists with no catalog yet (just followed) stay at 1×.

export function cadenceMultiplier(artistId: number): number {
  const row = db.prepare(
    `SELECT MAX(COALESCE(release_date, first_seen_at)) AS m
     FROM releases WHERE artist_id = ? AND state != 'discarded'`,
  ).get(artistId) as { m: string | null };
  if (!row?.m) return 1;
  const t = Date.parse(row.m);
  if (!Number.isFinite(t)) return 1;
  const months = (Date.now() - t) / (30 * 86400000);
  if (months <= 18) return 1;
  if (months <= 36) return 2;
  return 4;
}

// Labels only make sense for sources that understand them.
const LABEL_CAPABLE = new Set(['musicbrainz', 'rss']);

/** What a source needs before it can check an artist. */
const SOURCE_READY: Record<string, (a: ArtistRow) => boolean> = {
  musicbrainz: (a) => !!a.musicbrainz_id,
  itunes: (a) => !!a.itunes_artist_id,
  spotify: (a) => config.spotify.enabled && !!a.spotify_id,
  deezer: (a) => !!a.deezer_id,
  rss: (a) => !!a.rss_url,
};

const SOURCE_LABEL: Record<string, string> = {
  musicbrainz: 'MusicBrainz', itunes: 'iTunes', spotify: 'Spotify', deezer: 'Deezer', rss: 'RSS',
};

/** One source's part of a check. "skipped": the source has nothing to go on for this artist, or isn't due. */
export interface SourceRun { source: string; status: 'ok' | 'error' | 'skipped'; error?: string }

async function runAdapterForArtist(name: string, artist: ArtistRow, intervalMult = 1): Promise<SourceRun> {
  const skipped: SourceRun = { source: name, status: 'skipped' };
  const a = adapters[name];
  if (!a || !SOURCE_READY[name]?.(artist)) return skipped;
  if (artist.entity_type === 'label' && !LABEL_CAPABLE.has(name)) return skipped;
  if (!shouldRun(name, artist.id, pollInterval(name, a.intervalMin, intervalMult))) return skipped;
  try {
    const evidence = await a.fn(artist);
    if (evidence.length) {
      const first = isFirstCatalog(name, artist.id);
      const sum = ingestEvidence(evidence);
      // The baseline may date from before this source answered (a failed poll
      // doesn't hold it back), so mute the catalog now. No await in between: a
      // dispatch can't run before it is muted.
      if (first) {
        db.prepare('UPDATE artists SET notify_baseline_at = NULL WHERE id = ?').run(artist.id);
        baselineArtist(artist.id);
      }
      console.log(`[${name}] ${artist.canonical_name}: +${sum.inserted} ev, ${sum.notified} notify, ${sum.held} hold`);
    }
    markRun(name, artist.id);
    recordHealth(name, true);
    return { source: name, status: 'ok' };
  } catch (err) {
    console.warn(`[${name}] error for ${artist.canonical_name}:`, (err as Error).message);
    recordHealth(name, false, (err as Error).message);
    return { source: name, status: 'error', error: (err as Error).message };
  }
}

/**
 * Link, then poll every source for one artist. The sources an artist lacks are
 * found from its known releases: for one just followed, those its first polls
 * gave. When Spotify fails before giving any, Deezer and iTunes are found from
 * what they have in common. New links are polled in the same pass. `artist` is
 * updated with the new IDs.
 */
async function syncArtist(
  artist: ArtistRow, intervalMult: number, opts: { force?: boolean } = {},
): Promise<{ linked: string[]; sources: SourceRun[] }> {
  const reload = () => Object.assign(artist, db.prepare('SELECT * FROM artists WHERE id = ?').get(artist.id));
  const isNew = !knownTitles(artist.id).length;
  let linked = isNew ? [] : await linkOtherSources(artist.id, opts);
  if (linked.length) reload();
  let sources: SourceRun[] = [];
  for (const name of Object.keys(adapters)) sources.push(await runAdapterForArtist(name, artist, intervalMult));

  if (isNew) {
    linked = await linkOtherSources(artist.id, opts);
    if (!linked.length && sources.some((s) => s.source === 'spotify' && s.status === 'error')) {
      linked = await linkWithoutTitles(artist.id, opts);
    }
    if (linked.length) {
      reload();
      const runs = new Map<string, SourceRun>();
      for (const name of linked) runs.set(name, await runAdapterForArtist(name, artist, intervalMult));
      sources = sources.map((s) => runs.get(s.source) ?? s);
    }
  }
  return { linked, sources };
}

export async function runAllOnce(): Promise<void> {
  // Artists never synced yet (just added) first, so they don't wait behind
  // the whole list.
  const artists = db.prepare(`
    SELECT * FROM artists WHERE status = 'active'
    ORDER BY (notify_baseline_at IS NULL) DESC, id
  `).all() as ArtistRow[];
  for (const artist of artists) {
    await syncArtist(artist, cadenceMultiplier(artist.id));
    // Right after a (possibly brand-new) artist's catalog is ingested, mute that
    // initial catalog so only later, genuinely-new releases will notify.
    baselineArtist(artist.id);
    // Artists without a Spotify ID get one here (retried daily when Spotify has no match).
    await linkArtistIfMissing(artist.id);
    // Sidebar picture: fetched once, then checked weekly.
    await refreshArtistImage(artist.id);
  }
  const sent = await dispatchPendingNotifications();
  if (sent) console.log(`[notify] sent ${sent} email(s)`);
}

/** What a per-artist "Check" did, for the line shown under the button. */
export interface CheckReport {
  linked: string[];
  sources: SourceRun[];
  newReleases: number;
  /** Nothing but Spotify covers this artist (still true after the check). */
  spotifyOnly: boolean;
}

const countReleases = (artistId: number) =>
  (db.prepare('SELECT COUNT(*) AS n FROM releases WHERE artist_id = ?').get(artistId) as { n: number }).n;

/** Force an immediate poll of one artist across all adapters (per-artist "Check now"). */
export async function runArtistOnce(artistId: number): Promise<CheckReport | null> {
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(artistId) as ArtistRow | undefined;
  if (!artist) return null;
  const before = countReleases(artistId);
  db.prepare("DELETE FROM adapter_state WHERE key LIKE 'lastrun:%:' || ?").run(String(artistId));
  const { linked, sources } = await syncArtist(artist, 1, { force: true });
  baselineArtist(artist.id);
  await linkArtistIfMissing(artist.id, { force: true });
  await refreshArtistImage(artist.id);
  await dispatchPendingNotifications();
  return { linked, sources, newReleases: countReleases(artistId) - before, spotifyOnly: onlySpotify(artist) };
}

const listOf = (names: string[]) => {
  const l = names.map((n) => SOURCE_LABEL[n] ?? n);
  return l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0] ?? '';
};

/** One or two sentences on what a check did. */
export function checkSummary(r: CheckReport): string {
  const ok = r.sources.filter((s) => s.status === 'ok').map((s) => s.source);
  const failed = r.sources.filter((s) => s.status === 'error');
  const parts: string[] = [];
  if (r.linked.length) parts.push(`Linked to ${listOf(r.linked)}.`);
  if (ok.length) {
    const n = r.newReleases;
    parts.push(`Checked ${listOf(ok)}: ${n ? `${n} new release${n > 1 ? 's' : ''}` : 'nothing new'}.`);
  }
  for (const f of failed) {
    const msg = (f.error ?? 'unknown error').replace(/\.$/, '');
    parts.push(`${SOURCE_LABEL[f.source] ?? f.source} failed: ${msg.length > 160 ? `${msg.slice(0, 159)}…` : msg}.`);
  }
  if (!ok.length && !failed.length) {
    parts.push('No source has an ID for this artist, so there is nothing to check.');
  } else if (!ok.length && r.spotifyOnly) {
    parts.push('Only Spotify knows this artist so far: Deezer and iTunes get linked once Spotify answers again.');
  }
  return parts.join(' ');
}

let tickRunning = false;

export function startScheduler(): void {
  // Quick tick every minute checks per-adapter intervals. A full sweep (Deezer
  // drills each album) can exceed 60s, so guard against overlapping ticks
  // stacking up.
  cron.schedule('* * * * *', () => {
    if (tickRunning) return;
    tickRunning = true;
    runAllOnce()
      .catch((err) => console.error('tick error:', err))
      .finally(() => { tickRunning = false; });
  });
  console.log('Scheduler started.');
}
