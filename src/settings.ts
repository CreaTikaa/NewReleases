import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// ENV_FILE lets tests write to a throwaway file instead of the real .env.
const ENV_PATH = process.env.ENV_FILE || path.join(config.paths.root, '.env');

export const EDITABLE_KEYS = [
  'APP_CONTACT_EMAIL',
  'NOTIFY_EMAIL',
  'SPOTIFY_CLIENT_ID',
  'SPOTIFY_CLIENT_SECRET',
  'SPOTIFY_MARKET',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'DISCORD_WEBHOOK_URL',
  'DISCORD_MENTION',
  'LASTFM_API_KEY',
  'POLL_RSS_MIN',
  'POLL_MUSICBRAINZ_MIN',
  'POLL_SPOTIFY_MIN',
  'POLL_ITUNES_MIN',
  'POLL_DEEZER_MIN',
  'DEFAULT_MIN_CONFIDENCE',
  'DEFAULT_MODE',
] as const;

export const SECRET_KEYS = new Set([
  'SPOTIFY_CLIENT_SECRET',
  'SMTP_PASS',
  'DISCORD_WEBHOOK_URL',
]);

function readEnvLines(): string[] {
  if (!fs.existsSync(ENV_PATH)) return [];
  return fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
}

export function readEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readEnvLines()) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) {
      let val = m[2];
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      out[m[1]] = val;
    }
  }
  return out;
}

/** Return settings as { key: { value, isSecret, hasValue } }. Secret values are masked. */
export function settingsView(): Record<string, { value: string; isSecret: boolean; hasValue: boolean }> {
  const env = readEnv();
  const out: Record<string, { value: string; isSecret: boolean; hasValue: boolean }> = {};
  for (const k of EDITABLE_KEYS) {
    const raw = env[k] ?? '';
    const secret = SECRET_KEYS.has(k);
    out[k] = {
      value: secret ? (raw ? '••••••••' : '') : raw,
      isSecret: secret,
      hasValue: raw !== '',
    };
  }
  return out;
}

/** .env is read line by line, so a value with a line break could add lines of its own. */
export function isSafeEnvValue(v: string): boolean {
  return !/[\r\n\0]/.test(v);
}

/** Write the given key/value pairs back to .env, preserving comments and order. */
export function writeEnv(updates: Record<string, string>): void {
  for (const [k, v] of Object.entries(updates)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`Invalid setting name: ${k}`);
    if (typeof v !== 'string' || !isSafeEnvValue(v)) throw new Error(`Invalid value for ${k}: line breaks are not allowed`);
  }
  const lines = readEnvLines();
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Z_][A-Z0-9_]*)=/.exec(lines[i]);
    if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) {
      lines[i] = `${m[1]}=${escapeForEnv(updates[m[1]])}`;
      seen.add(m[1]);
    }
  }
  for (const k of Object.keys(updates)) {
    if (!seen.has(k)) lines.push(`${k}=${escapeForEnv(updates[k])}`);
  }
  fs.writeFileSync(ENV_PATH, lines.join('\n'), 'utf8');
}

function escapeForEnv(v: string): string {
  if (/[\s#"]/.test(v)) return `"${v.replace(/"/g, '\\"')}"`;
  return v;
}
