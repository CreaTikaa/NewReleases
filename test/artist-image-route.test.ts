import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv({});
const { db } = await import('../src/db.js');
const { api } = await import('../src/routes/api.js');
const images = await import('../src/artistImages.js');

// No source has a picture: every outside request answers 404.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.hostname === '127.0.0.1') return realFetch(input, init);
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { globalThis.fetch = realFetch; return new Promise<void>((r) => server.close(() => r())); });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const artist = () => Number(db.prepare(`INSERT INTO artists (canonical_name, normalized_name) VALUES ('Pic', 'pic')`).run().lastInsertRowid);
const row = (id: number) => db.prepare('SELECT image_url, image_source FROM artists WHERE id = ?').get(id) as { image_url: string | null; image_source: string | null };
const upload = (id: number, body: Buffer, type: string) => fetch(`${base}/artists/${id}/image`, { method: 'POST', headers: { 'Content-Type': type }, body });

test('upload: saved, served with its real type, kept by the weekly check, removed by reset', async () => {
  const id = artist();
  const res = await upload(id, PNG, 'image/png');
  assert.equal(res.status, 200);
  const { image_url } = await res.json() as { image_url: string };
  assert.match(image_url, new RegExp(`^/api/artists/${id}/image\\?v=\\d+$`));
  assert.equal(row(id).image_source, 'custom');

  const got = await fetch(`${base}/artists/${id}/image`);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);

  assert.equal(await images.refreshArtistImage(id, { force: true }), false);
  assert.equal(row(id).image_url, image_url, 'the weekly check leaves a custom picture alone');

  const reset = await fetch(`${base}/artists/${id}/image`, { method: 'DELETE' });
  assert.equal(reset.status, 200);
  assert.deepEqual(row(id), { image_url: null, image_source: null });
  assert.equal((await fetch(`${base}/artists/${id}/image`)).status, 404);
  assert.equal(images.customImageFile(id), null);
});

test('upload: refuses a non-image, an SVG sent as PNG, and anything over 5 MB', async () => {
  const id = artist();
  assert.equal((await upload(id, Buffer.from('<svg onload="alert(1)"/>'), 'image/png')).status, 400);
  assert.equal((await upload(id, Buffer.alloc(5 * 1024 * 1024 + 10, 0), 'image/jpeg')).status, 413);
  assert.equal((await upload(id, PNG, 'text/plain')).status, 400);
  assert.equal(row(id).image_url, null);
  assert.equal((await upload(999999, PNG, 'image/png')).status, 404);
});

test('link: http(s) only; replaces an uploaded file; deleting the artist removes its file', async () => {
  const id = artist();
  await upload(id, PNG, 'image/png');
  const bad = await fetch(`${base}/artists/${id}/image`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'javascript:alert(1)' }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(`${base}/artists/${id}/image`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://img.example/a.gif' }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(row(id), { image_url: 'https://img.example/a.gif', image_source: 'custom' });
  assert.equal(images.customImageFile(id), null);

  const other = artist();
  await upload(other, PNG, 'image/png');
  const file = images.customImageFile(other)!.file;
  db.prepare('INSERT INTO subscriptions (artist_id) VALUES (?)').run(other);
  assert.equal((await fetch(`${base}/subscriptions/${other}`, { method: 'DELETE' })).status, 200);
  assert.equal(fs.existsSync(file), false);
});
