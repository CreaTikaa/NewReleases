import { db } from '../db.js';
import type {
  ArtistRow,
  EvidenceRow,
  ExtractedFields,
  RawEvidence,
  ReleaseRow,
  ReleaseKind,
  SourceType,
  SubscriptionMode,
} from '../types.js';
import { cleanText, safeHttpUrl, titleKey } from '../util.js';
import { scoreRelease } from './scorer.js';

const SOURCE_TRUST_WEIGHT: Record<SourceType, number> = {
  rss: 0.9,
  manual: 1.0,
  musicbrainz: 0.85,
  spotify: 0.8,
  itunes: 0.8,
  deezer: 0.8,
};

/**
 * Insert evidence if new, OR refresh extracted_fields if a matching evidence
 * row already exists. The refresh path is used when the adapter starts pulling
 * additional fields (e.g. preview_url) that weren't captured on the first poll.
 * Returns the evidence id in both cases.
 */
function upsertEvidence(raw: RawEvidence): { id: number; isNew: boolean } | null {
  const fields = raw.extracted_fields;
  const ins = db.prepare(`
    INSERT OR IGNORE INTO evidence
      (artist_id, source_type, source_key, source_url, published_at,
       raw_title, extracted_fields_json, trust_weight)
    VALUES (@artist_id, @source_type, @source_key, @source_url, @published_at,
            @raw_title, @extracted_fields_json, @trust_weight)
  `).run({
    artist_id: raw.artist_id,
    source_type: raw.source_type,
    source_key: raw.source_key,
    source_url: raw.source_url,
    published_at: raw.published_at,
    raw_title: raw.raw_title,
    extracted_fields_json: JSON.stringify(fields ?? {}),
    trust_weight: SOURCE_TRUST_WEIGHT[raw.source_type] ?? 0.5,
  });
  if (ins.changes > 0) {
    return { id: ins.lastInsertRowid as number, isNew: true };
  }
  // Already exists: refresh fields so newly-added adapter outputs (preview_url, image_url, ...) get captured
  const existing = db.prepare('SELECT id, extracted_fields_json FROM evidence WHERE source_type = ? AND source_key = ?')
    .get(raw.source_type, raw.source_key) as { id: number; extracted_fields_json: string } | undefined;
  if (!existing) return null;
  let merged: Record<string, unknown> = {};
  try { merged = JSON.parse(existing.extracted_fields_json); } catch { /* noop */ }
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v != null) merged[k] = v;
  }
  db.prepare('UPDATE evidence SET extracted_fields_json = ? WHERE id = ?').run(JSON.stringify(merged), existing.id);
  return { id: existing.id, isNew: false };
}

function attachedRelease(evidenceId: number): ReleaseRow | undefined {
  return db.prepare(`
    SELECT r.* FROM evidence e JOIN releases r ON r.id = e.release_id WHERE e.id = ?
  `).get(evidenceId) as ReleaseRow | undefined;
}

// Scoped to the artist: when two followed artists share a track, each gets
// its own release instead of the second one's evidence landing on the first.
function findReleaseByIsrc(artistId: number, isrc: string): ReleaseRow | undefined {
  return db.prepare('SELECT * FROM releases WHERE artist_id = ? AND isrc = ?').get(artistId, isrc) as ReleaseRow | undefined;
}

/** Title-only matches must be this close in date, or a new "Intro" merges into one from years ago. */
const TITLE_MERGE_WINDOW_DAYS = 90;

/** A YYYY-MM-DD, ISO or SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) time as epoch ms. */
function timeOf(s: string | null | undefined): number | null {
  if (!s) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/**
 * Same artist, same normalized title, and a date within the window: the
 * release's own date (or, undated, when it was first seen) against the new
 * evidence's date (or now). Of several, the closest in date wins.
 */
function findReleaseByTitle(artistId: number, normTitle: string, date: string | null | undefined): ReleaseRow | undefined {
  const rows = db
    .prepare('SELECT * FROM releases WHERE artist_id = ? AND normalized_title = ?')
    .all(artistId, normTitle) as ReleaseRow[];
  const ref = timeOf(date) ?? Date.now();
  let best: ReleaseRow | undefined;
  let bestGap = Infinity;
  for (const r of rows) {
    const t = timeOf(r.release_date) ?? timeOf(r.first_seen_at);
    if (t == null) continue;
    const gap = Math.abs(ref - t) / 86400000;
    if (gap <= TITLE_MERGE_WINDOW_DAYS && gap < bestGap) {
      best = r;
      bestGap = gap;
    }
  }
  return best;
}

function inferReleaseKind(fields: ExtractedFields, raw_title: string): ReleaseKind {
  if (fields.release_kind) return fields.release_kind;
  return 'unknown';
}

function createRelease(input: {
  artist_id: number;
  display_title: string;
  normalized_title: string;
  release_kind: ReleaseKind;
  fields: ExtractedFields;
  canonical_url: string | null;
}): ReleaseRow {
  const r = db
    .prepare(
      `INSERT INTO releases
        (artist_id, normalized_title, display_title, release_kind,
         track_count, duration_seconds, isrc, upc, release_date, canonical_url, image_url, preview_url)
       VALUES (@artist_id, @normalized_title, @display_title, @release_kind,
               @track_count, @duration_seconds, @isrc, @upc, @release_date, @canonical_url, @image_url, @preview_url)`,
    )
    .run({
      artist_id: input.artist_id,
      normalized_title: input.normalized_title,
      display_title: input.display_title,
      release_kind: input.release_kind,
      track_count: input.fields.track_count ?? null,
      duration_seconds: input.fields.duration_seconds ?? null,
      isrc: input.fields.isrc ?? null,
      upc: input.fields.upc ?? null,
      release_date: input.fields.release_date ?? null,
      canonical_url: input.canonical_url,
      image_url: input.fields.image_url ?? null,
      preview_url: input.fields.preview_url || null,
    });
  return db.prepare('SELECT * FROM releases WHERE id = ?').get(r.lastInsertRowid) as ReleaseRow;
}

function mergeIntoRelease(release: ReleaseRow, fields: ExtractedFields, canonicalUrl: string | null): ReleaseRow {
  const patch: Record<string, unknown> = {};
  if (release.track_count == null && fields.track_count != null) patch.track_count = fields.track_count;
  if (release.duration_seconds == null && fields.duration_seconds != null) patch.duration_seconds = fields.duration_seconds;
  if (!release.isrc && fields.isrc) patch.isrc = fields.isrc;
  if (!release.upc && fields.upc) patch.upc = fields.upc;
  if (!release.release_date && fields.release_date) patch.release_date = fields.release_date;
  if (release.release_kind === 'unknown' && fields.release_kind && fields.release_kind !== 'unknown') {
    patch.release_kind = fields.release_kind;
  }
  if (!release.canonical_url && canonicalUrl) patch.canonical_url = canonicalUrl;
  // Image: backfill if missing, OR upgrade from a CAA URL to a direct DSP image.
  const isCaa = (u: string | null | undefined) => !!u && /coverartarchive\.org/i.test(u);
  if (fields.image_url) {
    if (!release.image_url || (isCaa(release.image_url) && !isCaa(fields.image_url))) {
      patch.image_url = fields.image_url;
    }
  }
  // Preview audio: prefer STABLE URLs. Deezer's cdnt-preview.dzcdn.net links are
  // signed and expire within hours; iTunes preview URLs are long-lived. So:
  // backfill if missing, or upgrade an (expiring) Deezer URL to a non-Deezer one.
  const isExpiringPreview = (u: string | null | undefined) => !!u && /dzcdn\.net/i.test(u);
  if (fields.preview_url) {
    if (!release.preview_url || (isExpiringPreview(release.preview_url) && !isExpiringPreview(fields.preview_url))) {
      patch.preview_url = fields.preview_url;
    }
  }
  if (Object.keys(patch).length === 0) return release;
  const setSql = Object.keys(patch).map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE releases SET ${setSql} WHERE id = @id`).run({ ...patch, id: release.id });
  return db.prepare('SELECT * FROM releases WHERE id = ?').get(release.id) as ReleaseRow;
}

function attachEvidenceToRelease(evidenceId: number, releaseId: number): void {
  db.prepare('UPDATE evidence SET release_id = ? WHERE id = ?').run(releaseId, evidenceId);
}

function evidenceForRelease(releaseId: number): EvidenceRow[] {
  return db
    .prepare('SELECT * FROM evidence WHERE release_id = ? ORDER BY observed_at DESC')
    .all(releaseId) as EvidenceRow[];
}

export function rescoreAll(): { updated: number } {
  const releases = db.prepare('SELECT * FROM releases').all() as ReleaseRow[];
  let updated = 0;
  for (const release of releases) {
    const allEvidence = evidenceForRelease(release.id);
    const subs = db
      .prepare('SELECT mode FROM subscriptions WHERE artist_id = ?')
      .all(release.artist_id) as { mode: SubscriptionMode }[];
    const mode = (subs[0]?.mode ?? 'strict_new_songs') as SubscriptionMode;
    const result = scoreRelease(release, allEvidence, mode);
    const state = result.decision === 'notify' ? 'notified' : result.decision === 'hold' ? 'pending' : 'discarded';
    db.prepare(
      `UPDATE releases SET confidence_score = ?, confidence_reasons = ?, state = ? WHERE id = ?`,
    ).run(result.score, JSON.stringify(result.reasons), state, release.id);
    updated++;
  }
  return { updated };
}

export interface IngestSummary {
  inserted: number;
  merged: number;
  notified: number;
  held: number;
  discarded: number;
}

/**
 * Drop any link that is not http(s) before it is stored. The UI puts these
 * into href and src attributes, and feeds can carry javascript: or data: URLs.
 */
function withSafeUrls(raw: RawEvidence): RawEvidence {
  const f = raw.extracted_fields ?? {};
  return {
    ...raw,
    source_url: safeHttpUrl(raw.source_url),
    extracted_fields: {
      ...f,
      image_url: safeHttpUrl(f.image_url) ?? undefined,
      preview_url: safeHttpUrl(f.preview_url) ?? undefined,
    },
  };
}

export function ingestEvidence(rawList: RawEvidence[]): IngestSummary {
  const summary: IngestSummary = { inserted: 0, merged: 0, notified: 0, held: 0, discarded: 0 };

  for (const input of rawList) {
    const raw = withSafeUrls(input);
    const res = upsertEvidence(raw);
    if (res == null) continue;
    const evId = res.id;
    if (res.isNew) summary.inserted++;

    const fields = raw.extracted_fields ?? {};
    const cleanTitle = cleanText(raw.raw_title);
    const normTitle = titleKey(cleanTitle);
    const releaseKind = inferReleaseKind(fields, cleanTitle);

    // Evidence seen on an earlier poll stays with the release it was attached
    // to; matching again could move it, or split it off once its date falls
    // outside the title window.
    let release: ReleaseRow | undefined = res.isNew ? undefined : attachedRelease(evId);
    if (!release && fields.isrc) release = findReleaseByIsrc(raw.artist_id, fields.isrc);
    if (!release) release = findReleaseByTitle(raw.artist_id, normTitle, fields.release_date ?? raw.published_at);

    if (release) {
      release = mergeIntoRelease(release, fields, raw.source_url);
      summary.merged++;
    } else {
      release = createRelease({
        artist_id: raw.artist_id,
        display_title: cleanTitle,
        normalized_title: normTitle,
        release_kind: releaseKind,
        fields,
        canonical_url: raw.source_url,
      });
    }

    attachEvidenceToRelease(evId, release.id);

    const allEvidence = evidenceForRelease(release.id);
    const subs = db
      .prepare('SELECT mode FROM subscriptions WHERE artist_id = ?')
      .all(raw.artist_id) as { mode: SubscriptionMode }[];
    const mode = (subs[0]?.mode ?? 'strict_new_songs') as SubscriptionMode;
    const result = scoreRelease(release, allEvidence, mode);

    db.prepare(
      `UPDATE releases SET confidence_score = ?, confidence_reasons = ?, state = ? WHERE id = ?`,
    ).run(result.score, JSON.stringify(result.reasons), result.decision === 'notify' ? 'notified' : result.decision === 'hold' ? 'pending' : 'discarded', release.id);

    if (result.decision === 'notify') summary.notified++;
    else if (result.decision === 'hold') summary.held++;
    else summary.discarded++;
  }
  return summary;
}
