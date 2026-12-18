import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback ?? '';
  return v;
}

function envNum(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** True for addresses that only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const port = envNum('PORT', 3000);
// Loopback by default: the app has no login, so it must be an explicit choice
// to make it reachable from other machines (HOST=0.0.0.0).
const host = env('HOST', '127.0.0.1');

function defaultBaseUrl(): string {
  const wildcard = host === '0.0.0.0' || host === '::';
  const name = isLoopbackHost(host) || wildcard ? 'localhost' : host.includes(':') ? `[${host}]` : host;
  return `http://${name}:${port}`;
}

export const config = {
  port,
  host,
  baseUrl: env('BASE_URL', defaultBaseUrl()),

  appName: env('APP_NAME', 'NewReleases'),
  contactEmail: env('APP_CONTACT_EMAIL', 'unset@example.com'),
  // The example address from .env.example counts as unset.
  contactEmailSet: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env('APP_CONTACT_EMAIL'))
    && !/@example\.(com|org|net)$/i.test(env('APP_CONTACT_EMAIL')),

  notifyEmail: env('NOTIFY_EMAIL'),

  spotify: {
    clientId: env('SPOTIFY_CLIENT_ID'),
    clientSecret: env('SPOTIFY_CLIENT_SECRET'),
    enabled: !!(env('SPOTIFY_CLIENT_ID') && env('SPOTIFY_CLIENT_SECRET')),
    // Two-letter country code: which country's catalogue and release dates to ask for.
    market: /^[A-Za-z]{2}$/.test(env('SPOTIFY_MARKET')) ? env('SPOTIFY_MARKET').toUpperCase() : 'US',
  },

  smtp: {
    host: env('SMTP_HOST'),
    port: envNum('SMTP_PORT', 587),
    user: env('SMTP_USER'),
    pass: env('SMTP_PASS'),
    from: env('SMTP_FROM', 'NewReleases <no-reply@localhost>'),
    enabled: !!env('SMTP_HOST'),
  },

  poll: {
    rssMin: envNum('POLL_RSS_MIN', 30),
    musicbrainzMin: envNum('POLL_MUSICBRAINZ_MIN', 360),
    spotifyMin: envNum('POLL_SPOTIFY_MIN', 1440),
    itunesMin: envNum('POLL_ITUNES_MIN', 60),
    deezerMin: envNum('POLL_DEEZER_MIN', 60),
  },

  discord: {
    webhookUrl: env('DISCORD_WEBHOOK_URL'),
    enabled: !!env('DISCORD_WEBHOOK_URL'),
    /** Who each alert pings: everyone, here, a Discord user ID, or '' for nobody. */
    mention: env('DISCORD_MENTION'),
  },

  lastfm: {
    apiKey: env('LASTFM_API_KEY'),
    enabled: !!env('LASTFM_API_KEY'),
  },

  defaults: {
    minConfidence: Number(env('DEFAULT_MIN_CONFIDENCE', '0.75')),
    mode: env('DEFAULT_MODE', 'strict_new_songs'),
  },

  paths: {
    root: projectRoot,
    data: path.dirname(env('DB_PATH', path.join(projectRoot, 'data', 'newreleases.db'))),
    // DB_PATH lets tests and scripts point at a throwaway database.
    db: env('DB_PATH', path.join(projectRoot, 'data', 'newreleases.db')),
    public: path.join(projectRoot, 'public'),
  },
};

export function userAgent(): string {
  return `${config.appName}/0.1 ( ${config.contactEmail} )`;
}
