# NewReleases

A small self-hosted app that tells you when artists you follow release new music.

It checks MusicBrainz, Deezer, the iTunes Search API, Spotify and RSS feeds on a
schedule. Everything a source reports is saved as evidence. Evidence for the same track
is merged into one release, and each release gets a score. A single odd listing, like a
teaser, an interview clip or an old song reissued with a new date, should not trigger an
alert.

It runs on your own machine with SQLite. There are no accounts, and the default setup
needs no API keys.

![The release feed, following a few well-known artists](docs/screenshots/feed.png)

## Requirements

- Node.js 20 or newer
- A C/C++ toolchain only if `better-sqlite3` has no prebuilt binary for your platform

## Getting started

```sh
git clone https://github.com/Oblivios/NewReleases.git
cd NewReleases
npm install
cp .env.example .env
```

Open `.env` and set `APP_CONTACT_EMAIL`. MusicBrainz asks every client to send a contact
address in its User-Agent, and it may block clients that don't.

```sh
npm run dev
```

Then open <http://localhost:3000>, click **Add artist**, search for a name or paste a
profile link (Spotify, Apple Music, Deezer, MusicBrainz or Bandcamp), and follow it.
The first poll loads the artist's existing catalogue without sending alerts. Anything
that shows up after that counts as new.

For a long-running install:

```sh
npm run build
npm start
```

> **No login.** The app has no authentication. By default it listens on
> 127.0.0.1 only, so just this machine can reach it, and it refuses requests whose
> `Host` header names another site. To reach it from other devices (a phone, Home
> Assistant), set `HOST=0.0.0.0` in `.env`. Then anyone on that network can read
> and change your settings, including the SMTP password and Discord webhook; the
> server prints a warning at startup. Never expose the port to the internet.

## Sources

| Source | Key needed | What it provides |
|---|---|---|
| MusicBrainz | No (contact email) | Release groups and their types, labels, verified links between platforms |
| Deezer | No | Track lists, ISRCs, durations, 30-second previews, related artists |
| iTunes Search | No | Recent tracks, previews, pre-order dates |
| Spotify | Client ID and secret | Albums and singles, playlist import |
| RSS / Atom | No | Posts from an artist's site, Bandcamp page or label feed (autodiscovered from the site URL). A feed that fails to load shows as an error in source health |
| Last.fm | API key | Only used to import a user's top artists |

Spotify keys come from a free app at <https://developer.spotify.com/dashboard>. Spotify
now restricts apps in development mode. If it refuses a request (HTTP 403), the adapter
pauses for an hour, then tries again; the other sources keep working. `SPOTIFY_MARKET`
picks the country whose catalogue Spotify reports.

Spotify also gives a personal app a [request quota](https://developer.spotify.com/documentation/web-api/concepts/rate-limits),
shared by all the apps of one developer account. Once it is used up, Spotify can refuse
requests of that kind for up to a day; the search then says until when. To stay under it,
each artist is checked on Spotify once a day.

Whichever source you follow an artist from, the app links them to the other ones (Spotify,
Deezer, iTunes, MusicBrainz) when the name is the same and releases match. Deezer and
iTunes are checked every hour.

Each source has its own poll interval. MusicBrainz requests are held to one per second,
and iTunes to about one every 3.5 seconds. Artists with no release in the last 18 months
are polled half as often, and after 36 months a quarter as often.

Those limits also slow down the artist search: a name search takes about 4 seconds,
most of it waiting for iTunes. Tick **Faster Search** under the search box for an answer
in about 1 second. It leaves iTunes out and shows what Spotify, Deezer and MusicBrainz
return within 1.2 seconds. Labels, and MusicBrainz when it is late, appear a moment later.
The page remembers the choice.

## How releases are scored

Each release starts at 0. Signals add to the score or take from it, and the total is
clamped between 0 and 1.

| Signal | Effect |
|---|---|
| Best source: RSS / any other source | +0.20 / +0.10 |
| Typed as a song or single | +0.25 |
| One track | +0.20 |
| Duration between 90 s and 8 min | +0.15 |
| Has an ISRC | +0.25 |
| Release date today or in the past 30 days (a future date gets nothing) | +0.10 |
| No release date, but a post on the artist's own feed dated today or in the past 30 days | +0.10 |
| Seen on 2 sources / 3 or more | +0.20 / +0.30 |
| Duration under 45 s / over 20 min | -0.25 / -0.20 |
| Title contains a word like *teaser*, *interview*, *trailer*, *snippet* | -0.30 |
| ISRC registered two or more years before the release date (reissue) | -0.20 |
| Album, EP or compilation (strict mode) | -0.20 |
| Album or compilation (singles_and_featured mode) | -0.20 |
| Four or more tracks (strict mode) | -0.15 |

Keywords match whole words, so *Total Eclipse of the Heart* does not count as a
*clip*. Words that are also common in song titles (*reaction*, *clip*, *preview*,
*countdown*, *documentary*, *announcement*, *making of*) only count inside brackets or
next to a word like *video*, *official* or *album*: *Chain Reaction* passes,
*Song (Preview)* does not.

Deezer and iTunes report albums track by track. Each track keeps its album's type and
track count, so a cut from a new album scores as an album track, not as a single.

A release seen only on an RSS feed (for example a Bandcamp-only artist) has no type,
duration or ISRC. A fresh post holds it in the feed at 0.30; that is below the default
alert threshold, so lower the threshold for such an artist if you want alerts.

A score of 0.80 or more is marked high confidence. Releases from 0.25 up appear in the
feed. Alerts are stricter: a release alerts only when its score reaches the artist's
minimum confidence (`DEFAULT_MIN_CONFIDENCE`, 0.75 unless you change it, is stored with
each new follow). Below 0.25 a release is dropped, but its evidence is kept.
**Rescore** in the UI recalculates every release after you change the rules.

`DEFAULT_MODE` decides how albums are treated:

- `strict_new_songs` (default) applies the album and long-tracklist penalties above.
- `all_official_music` gives albums, EPs and compilations +0.10.
- `singles_and_featured` penalizes albums and compilations but not EPs, and skips the
  long-tracklist penalty. Guest appearances on other artists' releases are not fetched
  by any source yet, so "featured" does nothing for now.

## Notifications

Alerts go to email, a Discord webhook, or both. Without either, new releases only show
up in the app.

- **Email:** set `NOTIFY_EMAIL` and the `SMTP_*` variables. If `SMTP_HOST` is empty, the
  messages are printed to the console.
- **Discord:** set `DISCORD_WEBHOOK_URL`. Messages are spaced about two seconds apart to
  stay under Discord's rate limit.
  Each message is one embed reading "New release from Artist: Title" with a "Listen here"
  link (Spotify when it has the release, otherwise the source that found it), the release
  date and the cover. It can ping someone: set `DISCORD_MENTION` to `everyone`, `here` or
  a Discord user ID.

Turning on a channel for the first time doesn't send your whole history. Every release
already in the database is marked as sent, except the most recently found ones, which
go out once so you can see the channel works.

A failed alert (mail server down, Discord error) is tried again up to four times in
all, 5, 20 and 80 minutes apart. An alert that went out is never sent again.

Only releases at or above the artist's minimum confidence alert (see above). The
threshold is stored per artist when you follow it; the UI does not edit it yet, but
`POST /api/subscriptions` with `min_confidence` does.

You can snooze an artist for a number of days to pause its alerts.

## Configuration

All settings live in `.env`. Most of them can also be changed in the app under
**Settings**, which rewrites `.env`. Restart the server after changing them.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Listen address. `0.0.0.0` opens it to your network (see **No login** above) |
| `BASE_URL` | `http://localhost:<PORT>` | Address printed at startup. While `HOST` is loopback, requests must use a local name or this one (set it for a reverse proxy) |
| `APP_NAME` | `NewReleases` | Name sent in the User-Agent |
| `APP_CONTACT_EMAIL` | | Contact address sent to MusicBrainz, Deezer and feeds. Startup warns when it is unset or still the example address |
| `NOTIFY_EMAIL` | | Where email alerts go |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | port `587` | Outgoing mail server. Port 465 uses TLS from the start |
| `DISCORD_WEBHOOK_URL` | | Discord channel webhook |
| `DISCORD_MENTION` | | Who each Discord alert pings: `everyone`, `here`, or a Discord user ID. Empty: no ping |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | | Enables Spotify |
| `SPOTIFY_MARKET` | `US` | Two-letter country code for Spotify's catalogue |
| `LASTFM_API_KEY` | | Enables the Last.fm import |
| `POLL_MUSICBRAINZ_MIN` | `360` | Minutes between polls, per artist |
| `POLL_DEEZER_MIN`, `POLL_ITUNES_MIN` | `60` | |
| `POLL_SPOTIFY_MIN` | `1440` | A lower value counts as 1440 (once a day), because of Spotify's request quota |
| `POLL_RSS_MIN` | `30` | |
| `DEFAULT_MODE` | `strict_new_songs` | Scoring mode for new follows (see above) |
| `DEFAULT_MIN_CONFIDENCE` | `0.75` | Alert threshold stored with new follows |

## Also in the app

- Import artists from a Spotify playlist, your Last.fm top artists, or a pasted list of
  names.
- **Discover** suggests artists related to the ones you follow, using Deezer.
- Follow a record label instead of an artist (MusicBrainz and RSS only).
- **Verify artists** checks your saved platform IDs against MusicBrainz to catch a
  different artist with the same name.
- Merge duplicate artists, keep notes on an artist, and save releases to a Listen later
  list.
- Play previews in the app, hide remixes, show only upcoming releases.
- Back up and restore your followed artists as JSON.
- Install it as a PWA. On a phone it also accepts links shared from other apps.

![An artist page with its release rhythm and latest releases](docs/screenshots/artist.png)

![The feed on a phone](docs/screenshots/phone.png)

## Home Assistant

`homeassistant/` contains a REST sensor package and a Lovelace card that shows the latest
releases and plays previews. Setup steps are in
[`homeassistant/README.md`](homeassistant/README.md).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start with auto-reload |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run tick` | Run one polling pass and exit |
| `npm test` | Run the tests (`test/`, node:test through tsx) |
| `npm run verify` | Check every artist against MusicBrainz and print a report |
| `npm run init-db` | Create the database without starting the server |
| `npm run export-logo` | Regenerate the PNG icons from `public/logo.svg` |

## Data

Everything is stored in `data/newreleases.db`, created on first run. To back up
everything, copy that file while the server is stopped. The in-app backup only covers
artists and their settings. Releases are fetched again after a restore.

## Layout

```
src/
  adapters/          one file per source
  pipeline/          ingest.ts (merging evidence), scorer.ts
  notifications/     email and Discord
  routes/api.ts      HTTP API used by the UI
  scheduler.ts       per-source intervals, runs every minute
  artistResolver.ts  artist search and matching
  verify.ts          identity checks against MusicBrainz
public/              the UI, plain JS with no build step
test/                node:test tests, run with npm test
homeassistant/       optional Home Assistant package and card
```

## License

MIT. See [LICENSE](LICENSE).
