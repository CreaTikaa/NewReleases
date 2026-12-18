import Database from 'better-sqlite3';
import fs from 'node:fs';
import { config } from './config.js';
import { titleKey } from './util.js';

fs.mkdirSync(config.paths.data, { recursive: true });

export const db = new Database(config.paths.db);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function ensureColumn(table: string, col: string, decl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  }
}

/**
 * Bring releases.normalized_title in line with titleKey. Older versions stored
 * only a-z and 0-9 there, so new evidence for a Japanese title would no longer
 * find its release.
 */
function refreshTitleKeys(): void {
  const rows = db.prepare('SELECT id, display_title, normalized_title FROM releases').all() as
    { id: number; display_title: string; normalized_title: string }[];
  const set = db.prepare('UPDATE releases SET normalized_title = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of rows) {
      const key = titleKey(r.display_title);
      if (key !== r.normalized_title) set.run(key, r.id);
    }
  })();
}

export function migrate(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      musicbrainz_id TEXT UNIQUE,
      spotify_id TEXT UNIQUE,
      itunes_artist_id TEXT UNIQUE,
      official_site_url TEXT,
      rss_url TEXT,
      country TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_artists_normalized ON artists(normalized_name);

    CREATE TABLE IF NOT EXISTS releases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
      normalized_title TEXT NOT NULL,
      display_title TEXT NOT NULL,
      release_kind TEXT NOT NULL DEFAULT 'unknown',
      track_count INTEGER,
      duration_seconds INTEGER,
      isrc TEXT,
      upc TEXT,
      release_date TEXT,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      state TEXT NOT NULL DEFAULT 'pending',
      confidence_score REAL NOT NULL DEFAULT 0,
      confidence_reasons TEXT NOT NULL DEFAULT '[]',
      canonical_url TEXT,
      image_url TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_releases_artist ON releases(artist_id, release_date DESC);
    CREATE INDEX IF NOT EXISTS idx_releases_isrc ON releases(isrc) WHERE isrc IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_releases_artist_title ON releases(artist_id, normalized_title);

    CREATE TABLE IF NOT EXISTS evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      release_id INTEGER REFERENCES releases(id) ON DELETE SET NULL,
      artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
      source_type TEXT NOT NULL,
      source_key TEXT NOT NULL,
      source_url TEXT,
      observed_at TEXT NOT NULL DEFAULT (datetime('now')),
      published_at TEXT,
      raw_title TEXT NOT NULL,
      extracted_fields_json TEXT NOT NULL DEFAULT '{}',
      trust_weight REAL NOT NULL DEFAULT 0,
      UNIQUE(source_type, source_key)
    );
    CREATE INDEX IF NOT EXISTS idx_evidence_artist ON evidence(artist_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_evidence_release ON evidence(release_id);

    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id INTEGER NOT NULL UNIQUE REFERENCES artists(id) ON DELETE CASCADE,
      mode TEXT NOT NULL DEFAULT 'strict_new_songs',
      min_confidence REAL NOT NULL DEFAULT 0.75,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
      release_id INTEGER NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      delivered_at TEXT,
      error TEXT,
      UNIQUE(subscription_id, release_id, channel)
    );

    CREATE TABLE IF NOT EXISTS adapter_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  ensureColumn('releases', 'image_url', 'TEXT');
  // Artist picture for the sidebar (Spotify, else Deezer): artistImages.ts.
  ensureColumn('artists', 'image_url', 'TEXT');
  // Where image_url came from: spotify, deezer, wikidata, apple, bandcamp, site, or custom (set by the user).
  ensureColumn('artists', 'image_source', 'TEXT');
  ensureColumn('releases', 'preview_url', 'TEXT');
  ensureColumn('artists', 'deezer_id', 'TEXT');
  ensureColumn('artists', 'bandcamp_subdomain', 'TEXT');
  ensureColumn('artists', 'pinned_at', 'TEXT');
  ensureColumn('artists', 'sort_position', 'INTEGER');
  ensureColumn('artists', 'hidden_at', 'TEXT');
  ensureColumn('artists', 'verification_status', 'TEXT');
  ensureColumn('artists', 'verification_note', 'TEXT');
  ensureColumn('artists', 'verified_at', 'TEXT');
  ensureColumn('artists', 'notify_baseline_at', 'TEXT');
  ensureColumn('artists', 'snoozed_until', 'TEXT');
  ensureColumn('artists', 'notes', 'TEXT');
  ensureColumn('artists', 'entity_type', "TEXT NOT NULL DEFAULT 'artist'");
  ensureColumn('releases', 'listen_later_at', 'TEXT');
  ensureColumn('releases', 'listened_at', 'TEXT');
  ensureColumn('releases', 'spotify_url', 'TEXT');
  refreshTitleKeys();
}

migrate();
