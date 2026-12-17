import express from 'express';
import path from 'node:path';
import { config, isLoopbackHost } from './config.js';
import { api } from './routes/api.js';
import { startScheduler } from './scheduler.js';
import { ensureChannelInitialized } from './notifications/sender.js';
import './db.js';
import { linkMissingSpotifyArtists } from './spotifyLinks.js';

const app = express();

const loopbackOnly = isLoopbackHost(config.host);

// While bound to loopback, refuse requests whose Host header names another
// machine. A web page on another site can make the browser resolve its own
// hostname to 127.0.0.1 (DNS rebinding) and then talk to this unauthenticated
// API; the Host header it sends still carries the foreign name. A reverse proxy
// in front of the app is fine as long as its name is the one in BASE_URL.
if (loopbackOnly) {
  let baseHost = '';
  try { baseHost = new URL(config.baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { /* keep empty */ }
  app.use((req, res, next) => {
    const raw = (req.headers.host ?? '').toLowerCase();
    if (!raw) return next();
    const name = raw.startsWith('[') ? raw.slice(1, raw.indexOf(']')) : raw.split(':')[0];
    if (isLoopbackHost(name) || (baseHost !== '' && name === baseHost)) return next();
    res.status(403).type('text/plain').send('Forbidden: unexpected Host header');
  });
}

app.use(express.json({ limit: '64kb' }));
app.use('/api', api);
app.use(express.static(config.paths.public));

app.get('*', (_req, res) => {
  res.sendFile(path.join(config.paths.public, 'index.html'));
});

app.listen(config.port, config.host, () => {
  console.log(`${config.appName} listening on ${config.host}:${config.port}, open ${config.baseUrl}`);
  if (!loopbackOnly) {
    console.warn(
      `  WARNING: HOST=${config.host} makes this server reachable from other machines.\n` +
      `  It has no login: anyone who can reach port ${config.port} can read and change its settings,\n` +
      '  including the SMTP password and the Discord webhook. Use it only on a network you trust.',
    );
  }
  if (!config.contactEmailSet) {
    console.warn('  APP_CONTACT_EMAIL: unset or still the example address; MusicBrainz asks every client for a contact address and may block this one. Set it in .env.');
  }
  if (!config.spotify.enabled) console.log('  Spotify: disabled (no client id/secret).');
  if (!config.smtp.enabled) console.log('  SMTP: disabled; mails will be printed to console.');
  if (!config.notifyEmail) console.log('  NOTIFY_EMAIL: unset; releases appear in UI only, no email sent.');

  // Initialise per-channel notification cutoffs so newly-enabled channels
  // never blast the historical backlog.
  if (config.notifyEmail) ensureChannelInitialized('email');
  if (config.discord.enabled) ensureChannelInitialized('discord');
});

startScheduler();

// Artists added without a Spotify ID get one when Spotify has exactly one
// artist with their name, so "Listen" links and polling can use Spotify.
setTimeout(() => {
  linkMissingSpotifyArtists().catch((err) => console.warn('[spotify] artist linking failed:', (err as Error).message));
}, 15_000).unref();
