import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv({});
const { api } = await import('../src/routes/api.js');

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => new Promise<void>((r) => server.close(() => r())));

const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 3)]);
type Bg = { image_url: string | null; blur: number; zoom: number; dim: number };
const get = async () => (await (await fetch(`${base}/background`)).json()) as Bg;
const put = (body: unknown) => fetch(`${base}/background`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const upload = (body: Buffer, type: string) => fetch(`${base}/background`, { method: 'POST', headers: { 'Content-Type': type }, body });

test('no background by default; blur, zoom and dim are saved and kept within bounds', async () => {
  assert.deepEqual(await get(), { image_url: null, blur: 0, zoom: 100, dim: 30 });
  assert.equal((await put({ blur: 12, zoom: 150, dim: 55 })).status, 200);
  assert.deepEqual(await get(), { image_url: null, blur: 12, zoom: 150, dim: 55 });
  await put({ blur: 99, zoom: 10, dim: -5 });
  const b = await get();
  assert.deepEqual([b.blur, b.zoom, b.dim], [40, 100, 0]);
  assert.equal((await put({ blur: 'lots' })).status, 400);
});

test('upload a GIF: served with its real type; a new upload replaces it with a new URL; remove', async () => {
  const first = await upload(GIF, 'image/gif');
  assert.equal(first.status, 200);
  const a = (await first.json()) as Bg;
  assert.match(a.image_url!, /^\/api\/background\/image\?v=\d+$/);
  const img = await fetch(`${base}/background/image`);
  assert.equal(img.headers.get('content-type'), 'image/gif');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), GIF);

  await new Promise((r) => setTimeout(r, 5));
  const b = (await (await upload(JPG, 'image/jpeg')).json()) as Bg;
  assert.notEqual(b.image_url, a.image_url);
  assert.equal((await fetch(`${base}/background/image`)).headers.get('content-type'), 'image/jpeg');

  assert.equal((await fetch(`${base}/background`, { method: 'DELETE' })).status, 200);
  assert.equal((await get()).image_url, null);
  assert.equal((await fetch(`${base}/background/image`)).status, 404);
});

test('upload: refuses a non-image, a mislabelled SVG, and anything over 10 MB', async () => {
  assert.equal((await upload(Buffer.from('<svg onload="alert(1)"/>'), 'image/png')).status, 400);
  assert.equal((await upload(GIF, 'text/plain')).status, 400);
  assert.equal((await upload(Buffer.alloc(10 * 1024 * 1024 + 10, 0), 'image/png')).status, 413);
  assert.equal((await get()).image_url, null);
});
