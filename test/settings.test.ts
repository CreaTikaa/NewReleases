import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { useTempEnv } from './helpers.js';

useTempEnv();
const envFile = process.env.ENV_FILE!;
fs.writeFileSync(envFile, 'NOTIFY_EMAIL=me@example.com\nSMTP_HOST=\n', 'utf8');
const { writeEnv, readEnv } = await import('../src/settings.js');
const { api } = await import('../src/routes/api.js');

const app = express();
app.use(express.json());
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => new Promise<void>((r) => server.close(() => r())));

const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('item 2: POST /settings rejects a value with a newline and leaves .env alone', async () => {
  const before = fs.readFileSync(envFile, 'utf8');
  for (const evil of ['x@example.com\nSMTP_HOST=evil.example', 'x@example.com\rSMTP_HOST=evil.example', 'x\r\nDISCORD_WEBHOOK_URL=https://evil.example']) {
    const res = await post('/settings', { NOTIFY_EMAIL: evil });
    assert.equal(res.status, 400, `accepted ${JSON.stringify(evil)}`);
  }
  assert.equal(fs.readFileSync(envFile, 'utf8'), before);
  assert.equal(readEnv().SMTP_HOST, '');
});

test('item 2: writeEnv refuses CR/LF itself', () => {
  assert.throws(() => writeEnv({ NOTIFY_EMAIL: 'a@b.c\nSMTP_HOST=evil' }));
  assert.throws(() => writeEnv({ 'BAD KEY': 'x' }));
  assert.equal(readEnv().SMTP_HOST, '');
});

test('item 2: ordinary values, including ones with spaces and quotes, still save', async () => {
  const res = await post('/settings', { SMTP_FROM: 'Me "Bot" <bot@example.com>', NOTIFY_EMAIL: 'you@example.com' });
  assert.equal(res.status, 200);
  const env = readEnv();
  assert.equal(env.NOTIFY_EMAIL, 'you@example.com');
});

test('item 3: artist URLs must be http or https', async () => {
  const res = await post('/subscriptions', { canonical_name: 'Evil', official_site_url: 'javascript:alert(1)' });
  assert.equal(res.status, 400);
  const res2 = await post('/subscriptions', { canonical_name: 'Evil', rss_url: 'file:///etc/passwd' });
  assert.equal(res2.status, 400);
});

test('DISCORD_MENTION: everyone or a user ID saves; anything else is refused', async () => {
  assert.equal((await post('/settings', { DISCORD_MENTION: 'crea' })).status, 400);
  assert.notEqual(readEnv().DISCORD_MENTION, 'crea');
  assert.equal((await post('/settings', { DISCORD_MENTION: '123456789012345678' })).status, 200);
  assert.equal((await post('/settings', { DISCORD_MENTION: 'everyone' })).status, 200);
  assert.equal(readEnv().DISCORD_MENTION, 'everyone');
  assert.equal((await post('/settings', { DISCORD_MENTION: '' })).status, 200);
});
