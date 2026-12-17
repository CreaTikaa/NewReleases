export type SourceType =
  | 'musicbrainz'
  | 'spotify'
  | 'itunes'
  | 'deezer'
  | 'rss'
  | 'manual';

export type SubscriptionMode =
  | 'strict_new_songs'
  | 'singles_and_featured'
  | 'all_official_music';

export type ReleaseState = 'pending' | 'notified' | 'discarded' | 'review';

export type ReleaseKind =
  | 'song'
  | 'single'
  | 'ep'
  | 'album'
  | 'compilation'
  | 'video'
  | 'unknown';

export interface ArtistRow {
  id: number;
  canonical_name: string;
  normalized_name: string;
  musicbrainz_id: string | null;
  spotify_id: string | null;
  itunes_artist_id: string | null;
  deezer_id: string | null;
  image_url?: string | null;
  image_source?: string | null;
  bandcamp_subdomain: string | null;
  official_site_url: string | null;
  rss_url: string | null;
  country: string | null;
  status: string;
  pinned_at: string | null;
  sort_position: number | null;
  hidden_at: string | null;
  verification_status: string | null;
  verification_note: string | null;
  verified_at: string | null;
  notify_baseline_at: string | null;
  snoozed_until: string | null;
  notes: string | null;
  entity_type: 'artist' | 'label';
  created_at: string;
  updated_at: string;
}

export interface ReleaseRow {
  id: number;
  artist_id: number;
  normalized_title: string;
  display_title: string;
  release_kind: ReleaseKind;
  track_count: number | null;
  duration_seconds: number | null;
  isrc: string | null;
  upc: string | null;
  release_date: string | null;
  first_seen_at: string;
  state: ReleaseState;
  confidence_score: number;
  confidence_reasons: string;
  canonical_url: string | null;
  image_url: string | null;
  preview_url: string | null;
  listen_later_at: string | null;
  listened_at: string | null;
  spotify_url: string | null;
}

export interface EvidenceRow {
  id: number;
  release_id: number | null;
  artist_id: number;
  source_type: SourceType;
  source_key: string;
  source_url: string | null;
  observed_at: string;
  published_at: string | null;
  raw_title: string;
  extracted_fields_json: string;
  trust_weight: number;
}

export interface RawEvidence {
  artist_id: number;
  source_type: SourceType;
  source_key: string;
  source_url: string | null;
  published_at: string | null;
  raw_title: string;
  extracted_fields: ExtractedFields;
}

export interface ExtractedFields {
  release_kind?: ReleaseKind;
  track_count?: number;
  duration_seconds?: number;
  isrc?: string;
  upc?: string;
  release_date?: string;
  external_ids?: Record<string, string>;
  album_name?: string;
  image_url?: string;
  preview_url?: string;
  /** Where release_date came from when it is not the record's own date.
   *  'album' means the track carried none and inherited its collection's. */
  release_date_source?: 'album';
}

export interface CandidateForScoring {
  release: ReleaseRow;
  evidence: EvidenceRow[];
}

export interface ScoringResult {
  score: number;
  decision: 'notify' | 'hold' | 'discard';
  reasons: string[];
}
