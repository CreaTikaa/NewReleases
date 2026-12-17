import express, { Router } from 'express';
import {
  CUSTOM_IMAGE_MAX_BYTES, IMAGE_MIME_TYPES, customImageFile, imageMime, removeCustomImageFile,
  resetArtistImage, saveCustomImage, setCustomImageUrl,
} from '../artistImages.js';
import {
  BACKGROUND_MAX_BYTES, BACKGROUND_MIME_TYPES, backgroundFile, backgroundMime, getBackground,
  removeBackgroundImage, saveBackgroundImage, setBackgroundLook,
} from '../background.js';
import { z } from 'zod';
import { db } from '../db.js';
import { config } from '../config.js';
import { searchAll, searchMore, upsertArtist } from '../artistResolver.js';
import { resolveSpotifyUrl, linkArtistToSpotify, parseSpotifyArtistId } from '../spotifyLinks.js';
import { refreshArtistImage } from '../artistImages.js';
import type { ReleaseRow } from '../types.js';
import { runAllOnce, runArtistOnce, adapterHealthReport, checkSummary } from '../scheduler.js';
import { rescoreAll } from '../pipeline/ingest.js';
import { EDITABLE_KEYS, SECRET_KEYS, settingsView, writeEnv, readEnv, isSafeEnvValue } from '../settings.js';
import { parseDiscordMention } from '../notifications/sender.js';
import * as spotify from '../adapters/spotify.js';
import * as deezer from '../adapters/deezer.js';
import * as mb from '../adapters/musicbrainz.js';
import { verifyArtist, saveVerification } from '../verify.js';
import { normalizeArtistName, fetchWithRetry, localToday, safeHttpUrl } from '../util.js';
import type { ArtistRow } from '../types.js';

export const api = Router();

// Links shown in the UI: zod's url() alone accepts javascript: and data: URLs.
const httpUrl = z.string().url().refine((u) => safeHttpUrl(u) !== null, { message: 'Only http(s) URLs are allowed' });

api.get('/status', (_req, res) => {
  res.json({
    appName: config.appName,
    sources: {
      musicbrainz: true,
      itunes: true,
      spotify: config.spotify.enabled,
      deezer: true,
      rss: true,
      bandcamp: true,
    },
    notify_email: config.notifyEmail || null,
    smtp_enabled: config.smtp.enabled,
    discord_enabled: config.discord.enabled,
  });
});

// --- Settings ---
api.get('/settings', (_req, res) => {
  res.json({ settings: settingsView(), keys: EDITABLE_KEYS });
});

const SettingsPatchSchema = z.record(z.string(), z.string());
api.post('/settings', (req, res) => {
  const parsed = SettingsPatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const allowed = new Set(EDITABLE_KEYS as readonly string[]);
  const bad = Object.entries(parsed.data).filter(([, v]) => !isSafeEnvValue(v)).map(([k]) => k);
  if (bad.length) {
    return res.status(400).json({ error: `Line breaks are not allowed in settings: ${bad.join(', ')}` });
  }
  const mention = parsed.data.DISCORD_MENTION;
  if (mention && !parseDiscordMention(mention)) {
    return res.status(400).json({ error: 'DISCORD_MENTION must be everyone, here, a Discord user ID, or empty' });
  }
  const updates: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (!allowed.has(k)) continue;
    // Secret keys: '' = clear, '••••••••' = unchanged (skip), anything else = update
    if (SECRET_KEYS.has(k) && v === '••••••••') continue;
    updates[k] = v;
  }
  writeEnv(updates);
  res.json({ ok: true, restart_required: true, updated: Object.keys(updates) });
});

// --- Background picture (Settings > Background) --------------------------------
// GET: the picture's URL (or null) and its look. PUT {blur, zoom, dim} changes
// the look; POST with an image body (PNG, JPEG, GIF, WebP, up to 10 MB) sets the
// picture; DELETE removes it. Applies at once, no restart.
const rawBackground = express.raw({ type: BACKGROUND_MIME_TYPES, limit: BACKGROUND_MAX_BYTES });

api.get('/background', (_req, res) => res.json(getBackground()));

api.put('/background', (req, res) => {
  const parsed = z.object({
    blur: z.number().optional(), zoom: z.number().optional(), dim: z.number().optional(),
  }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'blur, zoom and dim must be numbers' });
  res.json(setBackgroundLook(parsed.data));
});

api.post('/background', (req, res, next) => {
  rawBackground(req, res, (err?: unknown) => {
    if (!err) return next();
    const status = (err as { status?: number }).status ?? 400;
    res.status(status).json({ error: status === 413 ? 'Image is larger than 10 MB' : 'Bad upload' });
  });
}, (req, res) => {
  if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'Send a PNG, JPEG, GIF or WebP image' });
  try {
    res.json(saveBackgroundImage(req.body));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

api.delete('/background', (_req, res) => {
  removeBackgroundImage();
  res.json(getBackground());
});

api.get('/background/image', (_req, res) => {
  const f = backgroundFile();
  if (!f) return res.status(404).end();
  res.setHeader('Content-Type', backgroundMime(f.ext));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(f.file);
});

// --- Backup / Import ---
api.get('/admin/export', (_req, res) => {
  const artists = db.prepare('SELECT * FROM artists').all();
  const subscriptions = db.prepare('SELECT * FROM subscriptions').all();
  res.setHeader('Content-Disposition', `attachment; filename="newreleases-backup-${new Date().toISOString().slice(0,10)}.json"`);
  res.json({ version: 1, exported_at: new Date().toISOString(), artists, subscriptions });
});

const ImportSchema = z.object({
  version: z.number().optional(),
  artists: z.array(z.record(z.string(), z.unknown())).optional(),
  subscriptions: z.array(z.record(z.string(), z.unknown())).optional(),
});

api.post('/admin/import', (req, res) => {
  const parsed = ImportSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { artists = [], subscriptions = [] } = parsed.data;
  let createdArtists = 0;
  let createdSubs = 0;
  const oldIdToNew = new Map<number, number>();
  const tx = db.transaction(() => {
    for (const a of artists) {
      const row = a as Record<string, unknown>;
      const name = String(row.canonical_name ?? '').trim();
      if (!name) continue;
      // Try to match by any external id; otherwise insert
      const existing = db.prepare(`
        SELECT id FROM artists WHERE
          (? IS NOT NULL AND musicbrainz_id = ?) OR
          (? IS NOT NULL AND spotify_id = ?) OR
          (? IS NOT NULL AND itunes_artist_id = ?) OR
          (? IS NOT NULL AND deezer_id = ?) OR
          (? IS NOT NULL AND bandcamp_subdomain = ?)
        LIMIT 1
      `).get(
        row.musicbrainz_id ?? null, row.musicbrainz_id ?? null,
        row.spotify_id ?? null, row.spotify_id ?? null,
        row.itunes_artist_id ?? null, row.itunes_artist_id ?? null,
        row.deezer_id ?? null, row.deezer_id ?? null,
        row.bandcamp_subdomain ?? null, row.bandcamp_subdomain ?? null,
      ) as { id: number } | undefined;

      let newId: number;
      if (existing) {
        newId = existing.id;
      } else {
        const r = db.prepare(`
          INSERT INTO artists (canonical_name, normalized_name, musicbrainz_id, spotify_id, itunes_artist_id, deezer_id, bandcamp_subdomain, official_site_url, rss_url, pinned_at, sort_position, hidden_at)
          VALUES (@canonical_name, @normalized_name, @musicbrainz_id, @spotify_id, @itunes_artist_id, @deezer_id, @bandcamp_subdomain, @official_site_url, @rss_url, @pinned_at, @sort_position, @hidden_at)
        `).run({
          canonical_name: name,
          normalized_name: String(row.normalized_name ?? name.toLowerCase()),
          musicbrainz_id: row.musicbrainz_id ?? null,
          spotify_id: row.spotify_id ?? null,
          itunes_artist_id: row.itunes_artist_id ?? null,
          deezer_id: row.deezer_id ?? null,
          bandcamp_subdomain: row.bandcamp_subdomain ?? null,
          official_site_url: safeHttpUrl(row.official_site_url),
          rss_url: safeHttpUrl(row.rss_url),
          pinned_at: row.pinned_at ?? null,
          sort_position: row.sort_position ?? null,
          hidden_at: row.hidden_at ?? null,
        });
        newId = r.lastInsertRowid as number;
        createdArtists++;
      }
      if (row.id != null) oldIdToNew.set(Number(row.id), newId);
    }
    for (const s of subscriptions) {
      const row = s as Record<string, unknown>;
      const oldArtistId = Number(row.artist_id);
      const artistId = oldIdToNew.get(oldArtistId) ?? oldArtistId;
      // Skip if artist doesn't exist now
      const has = db.prepare('SELECT 1 AS x FROM artists WHERE id = ?').get(artistId);
      if (!has) continue;
      const r = db.prepare(`
        INSERT INTO subscriptions (artist_id, mode, min_confidence)
        VALUES (?, ?, ?)
        ON CONFLICT(artist_id) DO UPDATE SET mode = excluded.mode, min_confidence = excluded.min_confidence
      `).run(artistId, String(row.mode ?? 'strict_new_songs'), Number(row.min_confidence ?? config.defaults.minConfidence));
      if (r.changes > 0) createdSubs++;
    }
  });
  tx();
  res.json({ ok: true, artists_added: createdArtists, subscriptions_added: createdSubs });
});

// --- Pin / Unpin / Hide / Unhide / Reorder ---
api.post('/artists/:id/pin', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  // Place at the head: assign sort_position = (min - 1) of existing pinned, default 0
  const min = db.prepare('SELECT MIN(sort_position) AS m FROM artists').get() as { m: number | null };
  const pos = (min.m ?? 0) - 1;
  db.prepare(`UPDATE artists SET sort_position = ?, pinned_at = datetime('now') WHERE id = ?`).run(pos, id);
  res.json({ ok: true });
});

api.post('/artists/:id/unpin', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  db.prepare(`UPDATE artists SET sort_position = NULL, pinned_at = NULL WHERE id = ?`).run(id);
  res.json({ ok: true });
});

const ReorderSchema = z.object({ order: z.array(z.number().int().positive()) });
/**
 * The order array represents the COMPLETE pinned list in display order.
 * Any artist not present in the array gets unpinned. Anything in the array
 * gets pinned_at + sort_position 0..N. This keeps semantics simple: drag UI
 * sends "here is the new pinned list" and the server makes it so.
 */
api.post('/artists/reorder', (req, res) => {
  const parsed = ReorderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const ids = parsed.data.order;
  const tx = db.transaction(() => {
    // Unpin anything currently pinned that isn't in the new list
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(
        `UPDATE artists SET sort_position = NULL, pinned_at = NULL
         WHERE sort_position IS NOT NULL AND id NOT IN (${placeholders})`,
      ).run(...ids);
    } else {
      db.prepare(`UPDATE artists SET sort_position = NULL, pinned_at = NULL WHERE sort_position IS NOT NULL`).run();
    }
    // Assign positions to the new pinned set
    ids.forEach((id, idx) => {
      db.prepare(
        `UPDATE artists SET sort_position = ?, pinned_at = COALESCE(pinned_at, datetime('now')) WHERE id = ?`,
      ).run(idx, id);
    });
  });
  tx();
  res.json({ ok: true });
});

api.post('/artists/:id/hide', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  db.prepare(`UPDATE artists SET hidden_at = datetime('now') WHERE id = ?`).run(id);
  res.json({ ok: true });
});

api.post('/artists/:id/unhide', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  db.prepare(`UPDATE artists SET hidden_at = NULL WHERE id = ?`).run(id);
  res.json({ ok: true });
});

// --- Spotify playlist bulk add ---
const PlaylistBulkSchema = z.object({
  url: z.string().min(1),
  mode: z.enum(['strict_new_songs', 'singles_and_featured', 'all_official_music']).optional(),
  min_confidence: z.number().min(0).max(1).optional(),
});

api.get('/spotify-playlist', async (req, res) => {
  const id = spotify.parsePlaylistId(String(req.query.url ?? ''));
  if (!id) return res.status(400).json({ error: 'Not a recognizable Spotify playlist URL' });
  if (!config.spotify.enabled) return res.status(400).json({ error: 'Spotify not configured' });
  try {
    const artists = await spotify.getPlaylistArtists(id);
    res.json({ playlist_id: id, artists });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

api.post('/spotify-playlist/follow', async (req, res) => {
  const parsed = PlaylistBulkSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const id = spotify.parsePlaylistId(parsed.data.url);
  if (!id) return res.status(400).json({ error: 'bad playlist URL' });
  if (!config.spotify.enabled) return res.status(400).json({ error: 'Spotify not configured' });
  try {
    const artists = await spotify.getPlaylistArtists(id);
    const mode = parsed.data.mode ?? config.defaults.mode;
    const minConf = parsed.data.min_confidence ?? config.defaults.minConfidence;
    let added = 0;
    for (const a of artists) {
      try {
        const artist = await upsertArtist({ canonical_name: a.name, spotify_id: a.id });
        db.prepare(
          `INSERT INTO subscriptions (artist_id, mode, min_confidence)
           VALUES (?, ?, ?)
           ON CONFLICT(artist_id) DO UPDATE SET mode = excluded.mode, min_confidence = excluded.min_confidence`,
        ).run(artist.id, mode, minConf);
        added++;
      } catch { /* keep going */ }
    }
    res.json({ ok: true, found: artists.length, added });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

api.get('/search', async (req, res) => {
  const q = z.string().min(1).max(120).safeParse(req.query.q);
  if (!q.success) return res.status(400).json({ error: 'q required' });
  try {
    res.json(await searchAll(q.data, { fast: req.query.fast === '1' }));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Faster Search leaves labels (and MusicBrainz artists that came too late)
// out of /search; the page asks for them here.
api.get('/search/more', async (req, res) => {
  const q = z.string().min(1).max(120).safeParse(req.query.q);
  if (!q.success) return res.status(400).json({ error: 'q required' });
  try {
    res.json(await searchMore(q.data, req.query.musicbrainz === '1'));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

const ArtistCreateSchema = z.object({
  canonical_name: z.string().min(1).max(200),
  musicbrainz_id: z.string().optional().nullable(),
  spotify_id: z.string().optional().nullable(),
  itunes_artist_id: z.string().optional().nullable(),
  deezer_id: z.string().optional().nullable(),
  bandcamp_subdomain: z.string().optional().nullable(),
  official_site_url: httpUrl.optional().nullable(),
  rss_url: httpUrl.optional().nullable(),
  entity_type: z.enum(['artist', 'label']).optional(),
  mode: z.enum(['strict_new_songs', 'singles_and_featured', 'all_official_music']).optional(),
  min_confidence: z.number().min(0).max(1).optional(),
});

api.post('/subscriptions', async (req, res) => {
  const parsed = ArtistCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  try {
    const artist = await upsertArtist(parsed.data);
    const mode = parsed.data.mode ?? config.defaults.mode;
    const minConf = parsed.data.min_confidence ?? config.defaults.minConfidence;
    db.prepare(
      `INSERT INTO subscriptions (artist_id, mode, min_confidence)
       VALUES (?, ?, ?)
       ON CONFLICT(artist_id) DO UPDATE SET mode = excluded.mode, min_confidence = excluded.min_confidence`,
    ).run(artist.id, mode, minConf);
    // Auto-verify in the background so the wrong-artist badge appears without a
    // manual "Verify artists" click. Fire-and-forget: MB's 1 req/s gate makes
    // this too slow to block the follow response on.
    if (artist.entity_type !== 'label' && !artist.verification_status) {
      verifyArtist(artist)
        .then((report) => saveVerification(artist.id, report))
        .catch(() => { /* best-effort */ });
    }
    res.json({ artist, mode, min_confidence: minConf });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Attach extra source IDs (Deezer, Spotify, etc.) onto an existing artist
// without overwriting any field that's already set.
const ArtistPatchSchema = z.object({
  musicbrainz_id: z.string().optional().nullable(),
  spotify_id: z.string().optional().nullable(),
  itunes_artist_id: z.string().optional().nullable(),
  deezer_id: z.string().optional().nullable(),
  bandcamp_subdomain: z.string().optional().nullable(),
  official_site_url: httpUrl.optional().nullable(),
  rss_url: httpUrl.optional().nullable(),
});
api.patch('/artists/:id/sources', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const parsed = ArtistPatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const entries = Object.entries(parsed.data).filter(([, v]) => v != null && v !== '');
  if (!entries.length) return res.json({ ok: true, changed: 0 });
  const setSql = entries.map(([k]) => `${k} = COALESCE(${k}, @${k})`).join(', ');
  const params: Record<string, unknown> = { id };
  for (const [k, v] of entries) params[k] = v;
  const r = db.prepare(`UPDATE artists SET ${setSql}, updated_at = datetime('now') WHERE id = @id`).run(params);
  res.json({ ok: true, changed: r.changes });
});

api.delete('/subscriptions/:artistId', (req, res) => {
  const id = Number(req.params.artistId);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  db.prepare('DELETE FROM subscriptions WHERE artist_id = ?').run(id);
  db.prepare('DELETE FROM artists WHERE id = ?').run(id);
  removeCustomImageFile(id);
  res.json({ ok: true });
});

// --- Artist pictures set by the user --------------------------------------------
// POST with an image body (PNG, JPEG, GIF, WebP, up to 5 MB) uploads one; POST
// with JSON {url} uses an image link instead; DELETE goes back to the automatic
// picture. Either way the weekly check leaves a custom picture alone.
const rawImage = express.raw({ type: IMAGE_MIME_TYPES, limit: CUSTOM_IMAGE_MAX_BYTES });
const artistIdParam = (raw: string): number | null => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 && db.prepare('SELECT 1 FROM artists WHERE id = ?').get(id) ? id : null;
};

api.post('/artists/:id/image', (req, res, next) => {
  rawImage(req, res, (err?: unknown) => {
    if (!err) return next();
    const status = (err as { status?: number }).status ?? 400;
    res.status(status).json({ error: status === 413 ? 'Image is larger than 5 MB' : 'Bad upload' });
  });
}, (req, res) => {
  const id = artistIdParam(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  try {
    if (Buffer.isBuffer(req.body)) return res.json({ ok: true, image_url: saveCustomImage(id, req.body) });
    const parsed = z.object({ url: z.string().min(1).max(2000) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'Send an image (PNG, JPEG, GIF or WebP) or {"url": "https://..."}' });
    res.json({ ok: true, image_url: setCustomImageUrl(id, parsed.data.url) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

api.delete('/artists/:id/image', async (req, res) => {
  const id = artistIdParam(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true, image_url: await resetArtistImage(id) });
});

api.get('/artists/:id/image', (req, res) => {
  const id = Number(req.params.id);
  const f = Number.isInteger(id) && id > 0 ? customImageFile(id) : null;
  if (!f) return res.status(404).end();
  res.setHeader('Content-Type', imageMime(f.ext));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  // The URL changes (?v=) with every upload.
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(f.file);
});

api.get('/subscriptions', (_req, res) => {
  const rows = db.prepare(`
    SELECT a.id AS artist_id, a.canonical_name, a.musicbrainz_id, a.spotify_id, a.itunes_artist_id,
           a.deezer_id, a.bandcamp_subdomain, a.official_site_url, a.rss_url,
           a.pinned_at, a.sort_position, a.hidden_at,
           a.snoozed_until, a.notes, a.entity_type,
           a.verification_status, a.verification_note, a.image_url, a.image_source,
           s.mode, s.min_confidence,
           (SELECT COUNT(*) FROM releases r
              WHERE r.artist_id = a.id AND r.state IN ('notified','pending')) AS release_count,
           (SELECT MAX(COALESCE(r.release_date, r.first_seen_at)) FROM releases r
              WHERE r.artist_id = a.id AND r.state IN ('notified','pending')) AS latest_release_at
    FROM subscriptions s
    JOIN artists a ON a.id = s.artist_id
    ORDER BY
      CASE WHEN a.sort_position IS NULL THEN 1 ELSE 0 END,
      a.sort_position ASC,
      a.canonical_name COLLATE NOCASE
  `).all();
  res.json({ subscriptions: rows });
});

// --- Recent releases (out, not listened yet) ----------------------------------
// Out in the window: dated from `recent_from` up to today (a future date is not
// out yet). An undated release counts by the day it was first seen, but only if
// a poll found it after the artist's first catalog import: otherwise following
// an artist would fill the list with its whole undated back catalog.
const RECENT_UNLISTENED_SQL = `r.listened_at IS NULL AND (
    date(r.release_date) BETWEEN @recent_from AND @today
    OR (date(r.release_date) IS NULL AND a.notify_baseline_at IS NOT NULL
        AND datetime(r.first_seen_at) > datetime(a.notify_baseline_at)
        AND date(r.first_seen_at) BETWEEN @recent_from AND @today)
  )`;

/** First day of a window of `days` days that ends today (local calendar). */
function recentFrom(days: number): string {
  const [y, m, d] = localToday().split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, d - (days - 1)));
  return from.toISOString().slice(0, 10);
}

api.get('/releases/recent-count', (req, res) => {
  const q = z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }).safeParse(req.query);
  if (!q.success) return res.status(400).json({ error: q.error.flatten() });
  const row = db.prepare(`
    SELECT COUNT(*) AS n
    FROM releases r
    JOIN artists a ON a.id = r.artist_id
    JOIN subscriptions s ON s.artist_id = a.id
    WHERE r.state IN ('notified', 'pending') AND a.hidden_at IS NULL AND ${RECENT_UNLISTENED_SQL}
  `).get({ today: localToday(), recent_from: recentFrom(q.data.days) }) as { n: number };
  res.json({ count: row.n, days: q.data.days });
});

const ListenedSchema = z.object({ listened: z.boolean() });
api.post('/releases/:id/listened', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
  const parsed = ListenedSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const row = db.prepare('SELECT listened_at FROM releases WHERE id = ?').get(id) as { listened_at: string | null } | undefined;
  if (!row) return res.status(404).json({ error: 'not found' });
  // Ticking an already-ticked release keeps its first date.
  const value = parsed.data.listened ? (row.listened_at ?? new Date().toISOString()) : null;
  db.prepare('UPDATE releases SET listened_at = ? WHERE id = ?').run(value, id);
  res.json({ ok: true, listened_at: value });
});

api.get('/releases', (req, res) => {
  const q = z.object({
    artist_id: z.coerce.number().int().positive().optional(),
    since: z.string().optional(),
    min_score: z.coerce.number().min(0).max(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    listen_later: z.coerce.number().optional(),
    upcoming: z.coerce.number().optional(),
    previews: z.coerce.number().optional(),
    recent_days: z.coerce.number().int().min(1).max(365).optional(),
  }).safeParse(req.query);
  if (!q.success) return res.status(400).json({ error: q.error.flatten() });
  const { artist_id, since, min_score, limit, listen_later, upcoming, previews, recent_days } = q.data;

  const where: string[] = [`r.state IN ('notified', 'pending')`];
  const params: Record<string, unknown> = {};
  if (artist_id) {
    where.push('r.artist_id = @artist_id');
    params.artist_id = artist_id;
  } else {
    // In the All view, exclude releases from hidden artists.
    where.push('a.hidden_at IS NULL');
  }
  if (since)     { where.push('COALESCE(r.release_date, r.first_seen_at) >= @since'); params.since = since; }
  if (min_score !== undefined) { where.push('r.confidence_score >= @min_score'); params.min_score = min_score; }
  if (listen_later) where.push('r.listen_later_at IS NOT NULL');
  if (recent_days) {
    where.push(RECENT_UNLISTENED_SQL);
    params.today = localToday();
    params.recent_from = recentFrom(recent_days);
  }
  if (upcoming) {
    // Four things were wrong with `r.release_date > date('now')`:
    //  1. date('now') is UTC. When the server's local timezone is ahead of UTC,
    //     the UTC day is still yesterday for a few hours after local midnight, so
    //     today's releases read as upcoming every night. localToday() is the
    //     server's own calendar day.
    //  2. It compared a full timestamp against a bare day as text, so
    //     '2026-08-31T12:00:00Z' > '2026-08-31' was true: a release dated today
    //     counted as upcoming if, and only if, its date happened to carry a time
    //     part. date() on both sides removes the coin flip.
    //  3. `>` is kept on purpose. Once the day has arrived a release is not
    //     upcoming any more, and the row has no hour and no territory, so it
    //     cannot claim the release is out either. Dated-today rows belong to
    //     neither filter and are marked 'Today' in the feed instead.
    //  4. Rows with no release_date at all stay out: date(NULL) is NULL, so the
    //     comparison is NULL and never matches. Undated is unknown, not future.
    where.push(`date(r.release_date) > @today`);
    params.today = localToday();
  }

  const from = `
    FROM releases r
    JOIN artists a ON a.id = r.artist_id
    JOIN subscriptions s ON s.artist_id = a.id
  `;
  // "Previews only" filters here, not in the browser. Filtering client-side ran
  // after LIMIT, so it thinned out the newest 200 rows instead of returning 200
  // playable ones, and an artist's older playable tracks never showed at all.
  // The rows it drops are counted so the feed can still say how many it hid.
  let withoutPreview: number | undefined;
  if (previews) {
    withoutPreview = (db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')} AND NULLIF(r.preview_url, '') IS NULL`)
      .get(params) as { n: number }).n;
    where.push("NULLIF(r.preview_url, '') IS NOT NULL"); // Deezer stored "" for unreleased tracks
  }

  const sql = `
    SELECT r.*, a.canonical_name AS artist_name
    ${from}
    WHERE ${where.join(' AND ')}
    ORDER BY COALESCE(r.release_date, r.first_seen_at) DESC, r.confidence_score DESC
    LIMIT @limit
  `;
  params.limit = limit ?? 100;
  const rows = db.prepare(sql).all(params) as (ReleaseRow & { artist_name: string })[];
  res.json({ releases: rows, without_preview: withoutPreview });
});

api.post('/admin/run-once', async (_req, res) => {
  try {
    await runAllOnce();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

api.post('/admin/rescore', (_req, res) => {
  res.json(rescoreAll());
});

// --- Identity verification (catch wrong same-named artists) ---

api.post('/artists/:id/verify', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const artist = db.prepare('SELECT * FROM artists WHERE id = ?').get(id) as ArtistRow | undefined;
  if (!artist) return res.status(404).json({ error: 'not found' });
  try {
    const report = await verifyArtist(artist);
    saveVerification(id, report);
    res.json({ artist_id: id, name: artist.canonical_name, ...report });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

api.post('/admin/verify-all', async (_req, res) => {
  const artists = db.prepare('SELECT * FROM artists').all() as ArtistRow[];
  const results: Array<Record<string, unknown>> = [];
  for (const artist of artists) {
    try {
      const report = await verifyArtist(artist);
      saveVerification(artist.id, report);
      results.push({ artist_id: artist.id, name: artist.canonical_name, status: report.status, note: report.note, mismatches: report.mismatches });
    } catch (err) {
      results.push({ artist_id: artist.id, name: artist.canonical_name, status: 'error', note: (err as Error).message });
    }
  }
  const summary = {
    verified: results.filter((r) => r.status === 'verified').length,
    mismatch: results.filter((r) => r.status === 'mismatch').length,
    unverified: results.filter((r) => r.status === 'unverified').length,
    error: results.filter((r) => r.status === 'error').length,
  };
  res.json({ summary, results });
});

// Apply MusicBrainz's verified IDs over the saved (wrong) ones, then wipe this
// artist's evidence/releases so the feed rebuilds from the correct catalog.
const FixSchema = z.object({
  spotify_id: z.string().optional().nullable(),
  deezer_id: z.string().optional().nullable(),
  itunes_artist_id: z.string().optional().nullable(),
});
api.post('/artists/:id/apply-fix', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const parsed = FixSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const entries = Object.entries(parsed.data).filter(([, v]) => v != null && v !== '');
  const tx = db.transaction(() => {
    for (const [k, v] of entries) {
      db.prepare(`UPDATE artists SET ${k} = ? WHERE id = ?`).run(v, id);
    }
    // Reset this artist's cached catalog + poll timers so the corrected sources re-pull cleanly.
    db.prepare('DELETE FROM evidence WHERE artist_id = ?').run(id);
    db.prepare('DELETE FROM releases WHERE artist_id = ?').run(id);
    db.prepare("DELETE FROM adapter_state WHERE key LIKE 'lastrun:%:' || ?").run(String(id));
  });
  tx();
  res.json({ ok: true, applied: entries.map(([k]) => k) });
});

// --- Snooze (mute notifications for an artist for N days) -------------------

const SnoozeSchema = z.object({ days: z.number().int().min(1).max(365).default(30) });
api.post('/artists/:id/snooze', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const parsed = SnoozeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  db.prepare(`UPDATE artists SET snoozed_until = datetime('now', '+' || ? || ' days') WHERE id = ?`)
    .run(parsed.data.days, id);
  const row = db.prepare('SELECT snoozed_until FROM artists WHERE id = ?').get(id) as { snoozed_until: string } | undefined;
  res.json({ ok: true, snoozed_until: row?.snoozed_until ?? null });
});

api.post('/artists/:id/unsnooze', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  db.prepare('UPDATE artists SET snoozed_until = NULL WHERE id = ?').run(id);
  res.json({ ok: true });
});

// --- Artist notes ------------------------------------------------------------

const NotesSchema = z.object({ notes: z.string().max(2000) });
api.patch('/artists/:id/notes', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const parsed = NotesSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const notes = parsed.data.notes.trim() || null;
  db.prepare(`UPDATE artists SET notes = ?, updated_at = datetime('now') WHERE id = ?`).run(notes, id);
  res.json({ ok: true, notes });
});

// --- Per-artist immediate poll ----------------------------------------------

api.post('/artists/:id/poll', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const report = await runArtistOnce(id);
    if (!report) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, report, summary: checkSummary(report) });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- Source health -----------------------------------------------------------

api.get('/health', (_req, res) => {
  res.json({
    adapters: adapterHealthReport(),
    spotify_configured: config.spotify.enabled,
    spotify_available: spotify.isAvailable(),
    spotify_blocked_reason: spotify.blockedReason() || null,
    lastfm_configured: config.lastfm.enabled,
  });
});

// --- Discover: similar artists via Deezer's related endpoint -----------------

const RELATED_TTL_MS = 7 * 86400000;

api.get('/discover', async (_req, res) => {
  try {
    const follows = db.prepare(
      `SELECT id, canonical_name, deezer_id, normalized_name FROM artists WHERE entity_type = 'artist'`,
    ).all() as { id: number; canonical_name: string; deezer_id: string | null; normalized_name: string }[];
    const followedDeezer = new Set(follows.map((f) => f.deezer_id).filter(Boolean));
    const followedNames = new Set(follows.map((f) => f.normalized_name));

    interface Suggestion { id: string; name: string; image?: string; fans?: number; related_to: string[] }
    const agg = new Map<string, Suggestion>();

    for (const f of follows) {
      if (!f.deezer_id) continue;
      const cacheKey = `related:deezer:${f.deezer_id}`;
      let related: { id: number; name: string; picture_medium?: string; picture_big?: string; nb_fan?: number }[] | null = null;
      const cached = db.prepare('SELECT value, updated_at FROM adapter_state WHERE key = ?').get(cacheKey) as
        | { value: string; updated_at: string } | undefined;
      if (cached && Date.now() - Date.parse(cached.updated_at + 'Z') < RELATED_TTL_MS) {
        try { related = JSON.parse(cached.value); } catch { related = null; }
      }
      if (!related) {
        try {
          related = await deezer.getRelatedArtists(f.deezer_id, 25);
          db.prepare(
            `INSERT INTO adapter_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
          ).run(cacheKey, JSON.stringify(related));
        } catch { continue; }
      }
      for (const r of related ?? []) {
        const rid = String(r.id);
        if (followedDeezer.has(rid)) continue;
        if (followedNames.has(normalizeArtistName(r.name))) continue;
        const cur = agg.get(rid) ?? { id: rid, name: r.name, image: r.picture_medium ?? r.picture_big, fans: r.nb_fan, related_to: [] };
        if (!cur.related_to.includes(f.canonical_name)) cur.related_to.push(f.canonical_name);
        agg.set(rid, cur);
      }
    }

    const suggestions = Array.from(agg.values())
      .sort((a, b) => (b.related_to.length - a.related_to.length) || ((b.fans ?? 0) - (a.fans ?? 0)))
      .slice(0, 60);
    res.json({ suggestions, based_on: follows.filter((f) => f.deezer_id).length });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- Bulk import from a plain list of names -----------------------------------

const ImportNamesSchema = z.object({
  names: z.array(z.string().min(1).max(200)).min(1).max(200),
});

api.post('/import/names', async (req, res) => {
  const parsed = ImportNamesSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const added: string[] = [];
  const ambiguous: { name: string; top_hit: string }[] = [];
  const notfound: string[] = [];

  for (const rawName of parsed.data.names) {
    const name = rawName.trim();
    if (!name) continue;
    const norm = normalizeArtistName(name);
    try {
      // Deezer first (fast, 60ms gate); exact normalized-name match required.
      const dzHits = await deezer.searchArtists(name, 3);
      const dzExact = dzHits.find((h) => normalizeArtistName(h.name) === norm);
      if (dzExact) {
        const artist = await upsertArtist({ canonical_name: dzExact.name, deezer_id: String(dzExact.id) });
        db.prepare(
          `INSERT INTO subscriptions (artist_id, mode, min_confidence) VALUES (?, ?, ?)
           ON CONFLICT(artist_id) DO NOTHING`,
        ).run(artist.id, config.defaults.mode, config.defaults.minConfidence);
        added.push(dzExact.name);
        continue;
      }
      // MusicBrainz fallback (1.1s gate, only for Deezer misses).
      const mbHits = await mb.searchArtists(name, 3);
      const mbExact = mbHits.find((h) => normalizeArtistName(h.name) === norm);
      if (mbExact) {
        const artist = await upsertArtist({ canonical_name: mbExact.name, musicbrainz_id: mbExact.id });
        db.prepare(
          `INSERT INTO subscriptions (artist_id, mode, min_confidence) VALUES (?, ?, ?)
           ON CONFLICT(artist_id) DO NOTHING`,
        ).run(artist.id, config.defaults.mode, config.defaults.minConfidence);
        added.push(mbExact.name);
        continue;
      }
      const top = dzHits[0]?.name ?? mbHits[0]?.name;
      if (top) ambiguous.push({ name, top_hit: top });
      else notfound.push(name);
    } catch {
      notfound.push(name);
    }
  }
  res.json({ ok: true, added, ambiguous, notfound });
});

// --- Last.fm: pull a user's top artists (feeds the bulk importer) -------------

api.get('/lastfm/top', async (req, res) => {
  if (!config.lastfm.enabled) return res.status(400).json({ error: 'Set LASTFM_API_KEY in Settings first.' });
  const user = String(req.query.user ?? '').trim();
  if (!user) return res.status(400).json({ error: 'user required' });
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  try {
    const url = new URL('https://ws.audioscrobbler.com/2.0/');
    url.searchParams.set('method', 'user.gettopartists');
    url.searchParams.set('user', user);
    url.searchParams.set('api_key', config.lastfm.apiKey);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', String(limit));
    const r = await fetchWithRetry(url.toString());
    if (!r.ok) return res.status(502).json({ error: `Last.fm -> ${r.status}` });
    const j = (await r.json()) as { topartists?: { artist?: { name: string; playcount?: string }[] }; error?: number; message?: string };
    if (j.error) return res.status(502).json({ error: j.message ?? `Last.fm error ${j.error}` });
    const artists = (j.topartists?.artist ?? []).map((a) => ({ name: a.name, playcount: Number(a.playcount) || 0 }));
    res.json({ user, artists });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

// --- Merge duplicate artists ---------------------------------------------------

const MergeSchema = z.object({ source_id: z.number().int().positive() });
api.post('/artists/:id/merge', (req, res) => {
  const targetId = Number(req.params.id);
  if (!Number.isFinite(targetId)) return res.status(400).json({ error: 'bad id' });
  const parsed = MergeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const sourceId = parsed.data.source_id;
  if (sourceId === targetId) return res.status(400).json({ error: 'cannot merge an artist into itself' });

  const target = db.prepare('SELECT * FROM artists WHERE id = ?').get(targetId) as ArtistRow | undefined;
  const source = db.prepare('SELECT * FROM artists WHERE id = ?').get(sourceId) as ArtistRow | undefined;
  if (!target || !source) return res.status(404).json({ error: 'artist not found' });

  const ID_FIELDS = ['musicbrainz_id', 'spotify_id', 'itunes_artist_id', 'deezer_id', 'bandcamp_subdomain'] as const;
  const tx = db.transaction(() => {
    // Free the source's unique IDs first so copying them to the target can't
    // violate the UNIQUE constraints.
    const savedIds: Partial<Record<(typeof ID_FIELDS)[number], string>> = {};
    for (const f of ID_FIELDS) {
      const v = source[f];
      if (v && !target[f]) savedIds[f] = v;
    }
    if (Object.keys(savedIds).length) {
      db.prepare(`UPDATE artists SET ${Object.keys(savedIds).map((k) => `${k} = NULL`).join(', ')} WHERE id = ?`).run(sourceId);
      db.prepare(`UPDATE artists SET ${Object.keys(savedIds).map((k) => `${k} = @${k}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`)
        .run({ ...savedIds, id: targetId });
    }
    db.prepare(`UPDATE artists SET
        official_site_url = COALESCE(official_site_url, ?),
        rss_url = COALESCE(rss_url, ?),
        notes = COALESCE(notes, ?)
      WHERE id = ?`).run(source.official_site_url, source.rss_url, source.notes, targetId);
    db.prepare('UPDATE evidence SET artist_id = ? WHERE artist_id = ?').run(targetId, sourceId);
    db.prepare('UPDATE releases SET artist_id = ? WHERE artist_id = ?').run(targetId, sourceId);
    db.prepare('DELETE FROM subscriptions WHERE artist_id = ?').run(sourceId);
    db.prepare('DELETE FROM artists WHERE id = ?').run(sourceId);
    db.prepare("DELETE FROM adapter_state WHERE key LIKE 'lastrun:%:' || ?").run(String(sourceId));
  });
  try {
    tx();
    res.json({ ok: true, merged_into: targetId, removed: sourceId });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- Listen-later queue ---------------------------------------------------------

api.post('/releases/:id/listen-later', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const row = db.prepare('SELECT listen_later_at FROM releases WHERE id = ?').get(id) as { listen_later_at: string | null } | undefined;
  if (!row) return res.status(404).json({ error: 'not found' });
  const newVal = row.listen_later_at ? null : new Date().toISOString();
  db.prepare('UPDATE releases SET listen_later_at = ? WHERE id = ?').run(newVal, id);
  res.json({ ok: true, listen_later_at: newVal });
});

// --- Link an artist to Spotify by hand ------------------------------------------
// For artists the automatic linking left alone (several Spotify artists with
// the name, or none). Takes the artist's Spotify URL, URI or ID.
api.post('/artists/:id/spotify', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
  const parsed = z.object({ url: z.string().min(1).max(300) }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'url required' });
  const spotifyId = parseSpotifyArtistId(parsed.data.url);
  if (!spotifyId) return res.status(400).json({ error: 'Not a Spotify artist link (open.spotify.com/artist/…)' });
  if (!db.prepare('SELECT 1 FROM artists WHERE id = ?').get(id)) return res.status(404).json({ error: 'not found' });
  if (!spotify.isAvailable()) return res.status(503).json({ error: 'Spotify is not configured or paused' });
  const sp = await spotify.getArtist(spotifyId);
  if (!sp) return res.status(404).json({ error: 'Spotify has no artist with that ID' });
  try {
    await linkArtistToSpotify(id, spotifyId);
    await refreshArtistImage(id).catch(() => false); // Spotify's picture replaces Deezer's
    res.json({ ok: true, spotify_id: spotifyId, spotify_name: sp.name });
  } catch (err) {
    const msg = (err as Error).message;
    res.status(/already linked/.test(msg) ? 409 : 502).json({ error: msg });
  }
});

// --- Listen on Spotify -------------------------------------------------------------
// The feed's "Listen" link. Redirects to the release's Spotify page, found and
// saved on first use, or to a Spotify search when Spotify has no exact match.
api.get('/releases/:id/listen', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
  const r = await resolveSpotifyUrl(id);
  if (!r) return res.status(404).json({ error: 'not found' });
  res.redirect(302, r.url);
});

// --- Preview URL resolution -------------------------------------------------------
// Deezer preview MP3s are signed and expire after a few hours, so previews stored
// at ingest time go dead. This endpoint returns a playable URL: stable (iTunes)
// URLs pass through; expiring Deezer ones are re-fetched fresh by track id and
// persisted. `?refresh=1` forces a re-fetch (used when playback errors).

const isExpiringPreviewUrl = (u: string | null | undefined): boolean => !!u && /dzcdn\.net/i.test(u);

api.get('/releases/:id/preview', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const force = String(req.query.refresh ?? '') === '1';
  const release = db.prepare('SELECT * FROM releases WHERE id = ?').get(id) as ReleaseRow | undefined;
  if (!release) return res.status(404).json({ error: 'not found' });

  // Stable URL and no forced refresh: nothing to do.
  if (release.preview_url && !isExpiringPreviewUrl(release.preview_url) && !force) {
    return res.json({ preview_url: release.preview_url, refreshed: false });
  }

  // 1) Prefer a stable iTunes preview from this release's evidence.
  const itEv = db.prepare(`
    SELECT extracted_fields_json FROM evidence
    WHERE release_id = ? AND source_type = 'itunes'
    ORDER BY observed_at DESC LIMIT 1
  `).get(id) as { extracted_fields_json: string } | undefined;
  if (itEv) {
    try {
      const f = JSON.parse(itEv.extracted_fields_json) as { preview_url?: string };
      if (f.preview_url && !isExpiringPreviewUrl(f.preview_url)) {
        db.prepare('UPDATE releases SET preview_url = ? WHERE id = ?').run(f.preview_url, id);
        return res.json({ preview_url: f.preview_url, refreshed: true });
      }
    } catch { /* ignore */ }
  }

  // 2) Re-sign via Deezer: the track id is embedded in the evidence source_key.
  const dzEv = db.prepare(`
    SELECT source_key FROM evidence
    WHERE release_id = ? AND source_type = 'deezer' AND source_key LIKE 'track:%'
    ORDER BY observed_at DESC LIMIT 1
  `).get(id) as { source_key: string } | undefined;
  if (dzEv) {
    const trackId = dzEv.source_key.slice('track:'.length);
    const fresh = await deezer.getTrack(trackId);
    if (fresh?.preview) {
      db.prepare('UPDATE releases SET preview_url = ? WHERE id = ?').run(fresh.preview, id);
      return res.json({ preview_url: fresh.preview, refreshed: true });
    }
  }

  // Nothing better found; return what we have (may be stale or null).
  res.json({ preview_url: release.preview_url, refreshed: false });
});

// --- Release cadence + "due" prediction -----------------------------------------

api.get('/artists/:id/cadence', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  const dates = (db.prepare(`
    SELECT DISTINCT substr(release_date, 1, 7) AS ym, substr(release_date, 1, 10) AS ymd
    FROM releases
    WHERE artist_id = ? AND state != 'discarded' AND release_date IS NOT NULL AND release_date <= date('now')
    ORDER BY ymd ASC
  `).all(id) as { ym: string; ymd: string }[]);

  const byYear = new Map<string, number>();
  for (const d of dates) {
    const y = d.ymd.slice(0, 4);
    byYear.set(y, (byYear.get(y) ?? 0) + 1);
  }
  const years = Array.from(byYear.entries()).map(([year, count]) => ({ year: Number(year), count }))
    .sort((a, b) => a.year - b.year).slice(-12);

  // Average gap: distinct release months so a 12-track album counts once.
  const months = Array.from(new Set(dates.map((d) => d.ym))).sort();
  let avgGapMonths: number | null = null;
  if (months.length >= 3) {
    const first = Date.parse(months[0] + '-01');
    const last = Date.parse(months[months.length - 1] + '-01');
    avgGapMonths = (last - first) / (30.44 * 86400000) / (months.length - 1);
  }
  const lastYmd = dates.length ? dates[dates.length - 1].ymd : null;
  const monthsSinceLast = lastYmd ? (Date.now() - Date.parse(lastYmd)) / (30.44 * 86400000) : null;
  const due = avgGapMonths != null && monthsSinceLast != null && monthsSinceLast > avgGapMonths * 1.25;

  res.json({
    years,
    release_months: months.length,
    avg_gap_months: avgGapMonths != null ? Math.round(avgGapMonths * 10) / 10 : null,
    months_since_last: monthsSinceLast != null ? Math.round(monthsSinceLast * 10) / 10 : null,
    last_release_date: lastYmd,
    due,
  });
});

// --- Stats dashboard --------------------------------------------------------------

api.get('/stats', (_req, res) => {
  const releasesByMonth = db.prepare(`
    SELECT substr(COALESCE(release_date, first_seen_at), 1, 7) AS month, COUNT(*) AS count
    FROM releases WHERE state != 'discarded'
      AND COALESCE(release_date, first_seen_at) >= date('now', '-24 months')
      AND COALESCE(release_date, first_seen_at) <= date('now', '+1 month')
    GROUP BY month ORDER BY month
  `).all();
  const scoreHist = db.prepare(`
    SELECT CAST(MIN(confidence_score * 10, 9) AS INTEGER) AS bin, COUNT(*) AS count
    FROM releases GROUP BY bin ORDER BY bin
  `).all();
  const evidenceBySource = db.prepare(
    'SELECT source_type, COUNT(*) AS count FROM evidence GROUP BY source_type ORDER BY count DESC',
  ).all();
  const notifications = db.prepare(
    'SELECT channel, status, COUNT(*) AS count FROM notifications GROUP BY channel, status',
  ).all();
  const topArtists = db.prepare(`
    SELECT a.canonical_name AS name, COUNT(*) AS count
    FROM releases r JOIN artists a ON a.id = r.artist_id
    WHERE r.state != 'discarded'
    GROUP BY r.artist_id ORDER BY count DESC LIMIT 10
  `).all();
  const totals = {
    artists: (db.prepare('SELECT COUNT(*) AS n FROM artists').get() as { n: number }).n,
    releases: (db.prepare(`SELECT COUNT(*) AS n FROM releases WHERE state != 'discarded'`).get() as { n: number }).n,
    evidence: (db.prepare('SELECT COUNT(*) AS n FROM evidence').get() as { n: number }).n,
    listen_later: (db.prepare('SELECT COUNT(*) AS n FROM releases WHERE listen_later_at IS NOT NULL').get() as { n: number }).n,
  };
  res.json({ totals, releases_by_month: releasesByMonth, score_histogram: scoreHist, evidence_by_source: evidenceBySource, notifications, top_artists: topArtists });
});

// --- Home Assistant summary ---------------------------------------------------------
// One small payload for HA's REST sensor (state = releases out in the last 7 days,
// the lists ride along as attributes). HA drops attributes over 16 KB from its
// recorder, so the lists stay short and every row carries only what a card shows.
// Rows without artwork borrow the artist's newest cover so the card never shows a
// blank square for a known artist.

api.get('/ha', (_req, res) => {
  const today = localToday();
  const weekAgo = localToday(new Date(Date.now() - 7 * 86400000));
  const cols = `
    r.id, r.display_title AS title, a.canonical_name AS artist, r.release_kind AS kind,
    substr(COALESCE(r.release_date, r.first_seen_at), 1, 10) AS date,
    r.canonical_url AS url, r.listen_later_at IS NOT NULL AS listen_later,
    NULLIF(r.preview_url, '') IS NOT NULL AS has_preview,
    COALESCE(r.image_url, (
      SELECT r2.image_url FROM releases r2
      WHERE r2.artist_id = r.artist_id AND r2.image_url IS NOT NULL
      ORDER BY COALESCE(r2.release_date, r2.first_seen_at) DESC LIMIT 1
    )) AS image
  `;
  const from = `
    FROM releases r
    JOIN artists a ON a.id = r.artist_id
    JOIN subscriptions s ON s.artist_id = a.id
    WHERE r.state IN ('notified', 'pending') AND a.hidden_at IS NULL
  `;
  type Row = { id: number; title: string; artist: string; kind: string; date: string; url: string | null; listen_later: number; has_preview: number; image: string | null };
  const shape = (rows: Row[]) => rows.map((r) => ({ ...r, listen_later: !!r.listen_later, has_preview: !!r.has_preview }));

  const latest = db.prepare(`SELECT ${cols} ${from}
    AND date(COALESCE(r.release_date, r.first_seen_at)) <= @today
    ORDER BY COALESCE(r.release_date, r.first_seen_at) DESC, r.confidence_score DESC LIMIT 12`).all({ today }) as Row[];
  const upcoming = db.prepare(`SELECT ${cols} ${from}
    AND date(r.release_date) > @today
    ORDER BY r.release_date ASC LIMIT 8`).all({ today }) as Row[];
  const listenLater = db.prepare(`SELECT ${cols} ${from}
    AND r.listen_later_at IS NOT NULL
    ORDER BY r.listen_later_at DESC LIMIT 8`).all() as Row[];
  const count = (extra: string, p: Record<string, unknown> = {}) =>
    (db.prepare(`SELECT COUNT(*) AS n ${from} ${extra}`).get(p) as { n: number }).n;

  const health = adapterHealthReport();
  // A source counts as late once it has missed two of its own polls.
  const late = Object.entries(health)
    .filter(([, h]) => !h.last_ok || Date.now() - Date.parse(h.last_ok) > 2 * h.interval_min * 60000)
    .map(([name]) => name);

  res.json({
    generated_at: new Date().toISOString(),
    counts: {
      week: count(`AND date(COALESCE(r.release_date, r.first_seen_at)) BETWEEN @weekAgo AND @today`, { weekAgo, today }),
      today: count(`AND date(r.release_date) = @today`, { today }),
      upcoming: count(`AND date(r.release_date) > @today`, { today }),
      listen_later: count(`AND r.listen_later_at IS NOT NULL`),
      artists: (db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as { n: number }).n,
    },
    sources: { total: Object.keys(health).length, late },
    latest: shape(latest),
    upcoming: shape(upcoming),
    listen_later: shape(listenLater),
  });
});
