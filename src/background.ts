import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/**
 * Background picture for the whole app (Settings > Background): one image or
 * GIF in data/background.<ext>, with blur, zoom and dim in data/background.json.
 * Kept out of .env because .env is read only at startup; these apply at once.
 */

export const BACKGROUND_MAX_BYTES = 10 * 1024 * 1024;
const TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as const;
export type BackgroundExt = keyof typeof TYPES;
export const BACKGROUND_MIME_TYPES = Object.values(TYPES);

export type BackgroundLook = { blur: number; zoom: number; dim: number };
export type BackgroundState = BackgroundLook & { image_url: string | null };

/** Blur in px (0-40), zoom in % (100-200), dim in % (0-80). */
export const LIMITS = { blur: [0, 40], zoom: [100, 200], dim: [0, 80] } as const;
export const DEFAULT_LOOK: BackgroundLook = { blur: 0, zoom: 100, dim: 30 };

const dir = () => config.paths.data;
const jsonPath = () => path.join(dir(), 'background.json');

/** The image type from the file's first bytes (not from what the browser claims). */
export function detectBackgroundType(buf: Buffer): BackgroundExt | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

export const backgroundMime = (ext: BackgroundExt) => TYPES[ext];

export function backgroundFile(): { file: string; ext: BackgroundExt } | null {
  for (const ext of Object.keys(TYPES) as BackgroundExt[]) {
    const file = path.join(dir(), `background.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}

type Stored = BackgroundLook & { version: number };

function readStored(): Stored {
  try {
    const j = JSON.parse(fs.readFileSync(jsonPath(), 'utf8')) as Partial<Stored>;
    return { ...clampLook(j), version: typeof j.version === 'number' ? j.version : 0 };
  } catch {
    return { ...DEFAULT_LOOK, version: 0 };
  }
}

function writeStored(s: Stored): void {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(jsonPath(), JSON.stringify(s, null, 2));
}

function clamp(n: unknown, [lo, hi]: readonly [number, number], fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

export function clampLook(look: Partial<BackgroundLook>): BackgroundLook {
  return {
    blur: clamp(look.blur, LIMITS.blur, DEFAULT_LOOK.blur),
    zoom: clamp(look.zoom, LIMITS.zoom, DEFAULT_LOOK.zoom),
    dim: clamp(look.dim, LIMITS.dim, DEFAULT_LOOK.dim),
  };
}

export function getBackground(): BackgroundState {
  const s = readStored();
  const f = backgroundFile();
  return {
    blur: s.blur, zoom: s.zoom, dim: s.dim,
    // The URL changes with every upload, so browsers can cache each one.
    image_url: f ? `/api/background/image?v=${s.version}` : null,
  };
}

export function setBackgroundLook(look: Partial<BackgroundLook>): BackgroundState {
  const s = readStored();
  writeStored({ ...s, ...clampLook({ ...s, ...look }) });
  return getBackground();
}

export function saveBackgroundImage(buf: Buffer): BackgroundState {
  const ext = detectBackgroundType(buf);
  if (!ext) throw new Error('Not a PNG, JPEG, GIF or WebP image');
  if (buf.length > BACKGROUND_MAX_BYTES) throw new Error('Image is larger than 10 MB');
  removeBackgroundImage();
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(path.join(dir(), `background.${ext}`), buf);
  const s = readStored();
  writeStored({ ...s, version: Date.now() });
  return getBackground();
}

export function removeBackgroundImage(): void {
  for (;;) {
    const f = backgroundFile();
    if (!f) return;
    fs.rmSync(f.file, { force: true });
  }
}
