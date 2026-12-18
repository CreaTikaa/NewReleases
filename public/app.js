const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(t || `HTTP ${res.status}`);
  }
  return res.json();
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Only http(s) URLs may reach an href or src. Links come from feeds and store
// APIs; a javascript: URL there would run in this page when clicked. Returns ''
// for anything else.
function safeUrl(u) {
  if (typeof u !== 'string') return '';
  const s = u.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function formatDate(d) {
  if (!d) return '';
  const ymd = String(d).slice(0, 10);
  const t = Date.parse(ymd);
  if (!Number.isFinite(t)) return ymd;
  return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---- State ----
const state = {
  subs: [],
  selectedArtistId: null,
  chip: 'all',
  // 'recent' = the Recent releases view (out lately, not listened yet).
  view: 'all',
  recentDays: [90, 30, 3].includes(Number(localStorage.getItem('recentDays'))) ? Number(localStorage.getItem('recentDays')) : 90,
  filter: '',
  artworkHidden: localStorage.getItem('hideArt') === '1',
  hideRemixes: localStorage.getItem('hideRemixes') === '1',
  previewsOnly: localStorage.getItem('previewsOnly') === '1',
  // Future releases get their own folding group at the top of the feed. Someone
  // who had switched the old "Upcoming" toggle off starts with it folded.
  upcomingCollapsed: (localStorage.getItem('upcomingCollapsed')
    ?? (localStorage.getItem('showUpcoming') === '0' ? '1' : '0')) === '1',
  autoplay: localStorage.getItem('autoplay') !== '0',
  // Rows as rendered, in display order: the player's queue.
  visibleRows: [],
  rowsById: new Map(),
};

function letterAvatar(name) {
  const n = String(name || '').trim();
  let hash = 0;
  for (let i = 0; i < n.length; i++) hash = ((hash * 31 + n.charCodeAt(i)) | 0);
  // Stay in the blue/violet family so avatars match the theme
  const hue = 200 + (Math.abs(hash) % 60);
  const sat = 32 + (Math.abs(hash >> 4) % 22);
  const lit = 26 + (Math.abs(hash >> 8) % 14);
  const initial = (n[0] || '?').toUpperCase();
  return { bg: `hsl(${hue} ${sat}% ${lit}%)`, fg: `hsl(${hue} 60% 80%)`, initial };
}

function isRemix(title) {
  return /\bremix(es|ed|)\b|\bmixed\b|\brmx\b/i.test(String(title || ''));
}

/** Today as a local YYYY-MM-DD. Deliberately not toISOString(), which is UTC:
 *  in a timezone ahead of UTC the UTC date is still yesterday for a few hours
 *  after local midnight, so "today's" releases would read as upcoming. */
function todayYmd() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * What the record actually says about a release's availability. A release_date
 * is a calendar day with no hour and no territory, so on its own it cannot
 * answer "is this out yet"; preview_url is the only hard evidence in the row
 * that a track is really playable.
 *   'undated' - no release_date from any source. We know nothing about when it
 *               lands. These rows used to borrow first_seen_at and render as if
 *               they had come out on the day we happened to poll.
 *   'future'  - dated after today (local). Not out.
 *   'today'   - dated today with nothing playable. Neither out nor upcoming.
 *   'out'     - dated in the past, or dated today with a preview to prove it.
 */
function releaseTiming(rel) {
  const day = rel.release_date ? String(rel.release_date).slice(0, 10) : '';
  if (!day) return 'undated';
  const today = todayYmd();
  if (day > today) return 'future';
  if (day === today) return rel.preview_url ? 'out' : 'today';
  return 'out';
}

/** Whole days from today (local) to a YYYY-MM-DD day. */
function daysUntil(day) {
  const [y, m, d] = String(day).slice(0, 10).split('-').map(Number);
  const now = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}

/** Letter avatar as an image URL, for <img> slots whose artwork is missing or broken. */
function letterArtUrl(name) {
  const av = letterAvatar(name);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${av.bg}"/><text x="32" y="43" font-family="system-ui,sans-serif" font-size="28" font-weight="700" text-anchor="middle" fill="${av.fg}">${escapeHtml(av.initial)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** A URL the app gives (possibly relative, like /api/artists/1/image) as an absolute one. */
function absUrl(u) {
  if (!u) return '';
  try { return new URL(u, location.href).href; } catch { return ''; }
}

function isSnoozed(sub) {
  return sub.snoozed_until && Date.parse(sub.snoozed_until.replace(' ', 'T') + 'Z') > Date.now();
}

async function refreshStatus() { /* no-op: status pill removed */ }

// ---- Sidebar: artists ----
async function refreshSubs() {
  const r = await api('/subscriptions');
  state.subs = r.subscriptions ?? [];
  renderArtistList();
  updateAllCount();
}

/** "All artists" shows how many artists you follow; the tooltip adds labels and releases. */
function updateAllCount() {
  const releases = state.subs.reduce((acc, s) => acc + (s.release_count || 0), 0);
  const labels = state.subs.filter((s) => s.entity_type === 'label').length;
  const artists = state.subs.length - labels;
  const el = $('#all-count');
  el.textContent = artists;
  el.title = [
    `${artists} artist${artists === 1 ? '' : 's'}`,
    labels ? `${labels} label${labels === 1 ? '' : 's'}` : '',
    `${releases} release${releases === 1 ? '' : 's'}`,
  ].filter(Boolean).join(', ');
}

function verifyBadge(s) {
  const st = s.verification_status;
  if (st === 'verified') return `<span class="vbadge ok" title="Confirmed against MusicBrainz">✓</span>`;
  if (st === 'mismatch') return `<span class="vbadge bad" title="${escapeHtml(s.verification_note || 'Possibly the wrong artist')}">⚠</span>`;
  if (st === 'unverified') return `<span class="vbadge warn" title="${escapeHtml(s.verification_note || 'Could not confirm this is the right artist')}">?</span>`;
  return '';
}

// Real SVG play/pause icons: text glyphs (▶ / ❚❚) sit on font baselines and
// never center properly inside a circle. SVGs flex-center exactly. The play
// triangle is nudged right so it looks optically centered.
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M8.2 5.3v13.4a.6.6 0 0 0 .92.5l10.3-6.7a.6.6 0 0 0 0-1L9.12 4.8a.6.6 0 0 0-.92.5z"/></svg>';
// Spotify's mark (circle and three arcs), drawn in currentColor.
const ICON_SPOTIFY = '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="currentColor"/><path d="M6.4 9.1c3.8-1.1 8.2-.8 11.4 1M7 12.3c3.2-.9 6.8-.6 9.6 1.1M7.6 15.3c2.6-.7 5.4-.5 7.6.9" fill="none" stroke="var(--bg-soft)" stroke-width="1.6" stroke-linecap="round"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><rect x="6.6" y="5" width="3.9" height="14" rx="1"/><rect x="13.5" y="5" width="3.9" height="14" rx="1"/></svg>';

const EYE_OPEN = `<svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF = `<svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a19.6 19.6 0 0 1 4.22-5.5"/><path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a19.5 19.5 0 0 1-2.16 3.19"/><path d="M9 9a3 3 0 0 0 5 4"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;

function renderArtistList() {
  const list = $('#artist-list');
  const filter = state.filter.toLowerCase().trim();
  const filtered = filter
    ? state.subs.filter((s) => s.canonical_name.toLowerCase().includes(filter))
    : state.subs;

  if (!state.subs.length) {
    list.innerHTML = `<div class="empty-nav">No artists yet.<br/>Click <b>+ Add artist</b> to start.</div>`;
    return;
  }
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-nav">No matches for "${escapeHtml(filter)}"</div>`;
    return;
  }

  list.innerHTML = '';
  const pinned = filtered.filter((s) => s.sort_position != null);
  const others = filtered.filter((s) => s.sort_position == null);
  let lastSectionWasPinned = false;
  for (const s of [...pinned, ...others]) {
    const isPinned = s.sort_position != null;
    // Insert a small section divider between pinned and not
    if (lastSectionWasPinned && !isPinned) {
      const h = document.createElement('div');
      h.className = 'section-divider';
      h.textContent = 'All artists';
      list.appendChild(h);
    }
    if (isPinned && !lastSectionWasPinned) {
      const h = document.createElement('div');
      h.className = 'section-divider';
      h.textContent = 'Pinned';
      list.appendChild(h);
    }
    lastSectionWasPinned = isPinned;

    const row = document.createElement('div');
    row.className = 'artist-row';
    if (state.selectedArtistId === s.artist_id) row.classList.add('active');
    if (isPinned) row.classList.add('pinned');
    if (s.hidden_at) row.classList.add('hidden-artist');
    row.dataset.artistId = String(s.artist_id);
    row.draggable = !filter; // disable drag while filtering
    row.innerHTML = `
      <span class="drag-handle" title="Drag to pin / reorder">⋮⋮</span>
      <button class="pin-btn ${isPinned ? 'is-pinned' : ''}" data-pin="${s.artist_id}" title="${isPinned ? 'Unpin from top' : 'Pin to top'}">${isPinned ? '★' : '☆'}</button>
      <button type="button" class="pic-btn" data-pic="${s.artist_id}" title="${s.image_url ? 'Change picture' : 'No picture found: add one'}" aria-label="Picture for ${escapeHtml(s.canonical_name)}">
        <img class="artist-pic" src="${safeUrl(absUrl(s.image_url)) || letterArtUrl(s.canonical_name)}" alt="" width="24" height="24" loading="lazy" referrerpolicy="no-referrer" />
        <span class="pic-edit" aria-hidden="true">${s.image_url ? '✎' : '+'}</span>
      </button>
      <span class="artist-name" ${s.notes ? `title="${escapeHtml(s.notes)}"` : ''}>${escapeHtml(s.canonical_name)}</span>
      ${s.entity_type === 'label' ? '' : s.spotify_id
        ? `<a class="sp-artist-link" href="https://open.spotify.com/artist/${encodeURIComponent(s.spotify_id)}" target="_blank" rel="noopener" title="Open ${escapeHtml(s.canonical_name)} on Spotify" aria-label="Open on Spotify">${ICON_SPOTIFY}</a>`
        : `<button class="sp-missing" data-link-spotify="${s.artist_id}" title="Not linked to Spotify yet: click to paste the artist's Spotify link">no Spotify</button>`}
      ${s.entity_type === 'label' ? '<span class="label-badge" title="Record label">label</span>' : ''}
      ${isSnoozed(s) ? `<span class="snooze-badge" title="Notifications snoozed until ${escapeHtml(String(s.snoozed_until).slice(0, 10))}">💤</span>` : ''}
      ${verifyBadge(s)}
      <span class="artist-count">${s.release_count ?? 0}</span>
      <button class="eye-btn" data-eye="${s.artist_id}" title="${s.hidden_at ? 'Show this artist in All releases' : 'Hide from All releases'}">${s.hidden_at ? EYE_OFF : EYE_OPEN}</button>
      <button class="remove-btn" data-remove="${s.artist_id}" title="Remove ${escapeHtml(s.canonical_name)}">×</button>
    `;
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-remove], [data-eye], [data-pin], .drag-handle, [data-pic], .sp-artist-link, [data-link-spotify]')) return;
      selectArtist(s.artist_id);
    });
    list.appendChild(row);
  }

  // The picture opens the picture dialog.
  list.querySelectorAll('[data-pic]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      openPictureDialog(Number(b.dataset.pic));
    }),
  );

  // "no Spotify": link the artist by pasting its Spotify page
  list.querySelectorAll('[data-link-spotify]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.linkSpotify);
      const sub = state.subs.find((x) => x.artist_id === id);
      const url = prompt(`Spotify link for ${sub?.canonical_name ?? 'this artist'} (open.spotify.com/artist/…):`, '');
      if (!url) return;
      b.disabled = true;
      try {
        await api(`/artists/${id}/spotify`, { method: 'POST', body: JSON.stringify({ url }) });
        await refreshSubs(); // the button turns into the Spotify icon
      } catch (err) {
        let msg = err.message;
        try { msg = JSON.parse(msg).error ?? msg; } catch { /* plain text */ }
        alert(`Could not link: ${msg}`);
        b.disabled = false;
      }
    }),
  );

  // A picture that fails to load falls back to the letter avatar.
  list.querySelectorAll('img.artist-pic').forEach((img) =>
    img.addEventListener('error', () => {
      const sub = state.subs.find((x) => x.artist_id === Number(img.closest('.artist-row')?.dataset.artistId));
      img.src = letterArtUrl(sub?.canonical_name);
    }, { once: true }),
  );

  // Pin / unpin clicks
  list.querySelectorAll('[data-pin]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(b.getAttribute('data-pin'));
      const sub = state.subs.find((s) => s.artist_id === id);
      if (!sub) return;
      const action = sub.sort_position != null ? 'unpin' : 'pin';
      await api(`/artists/${id}/${action}`, { method: 'POST' });
      await refreshSubs();
    }),
  );

  // Eye toggles
  list.querySelectorAll('[data-eye]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(b.getAttribute('data-eye'));
      const sub = state.subs.find((s) => s.artist_id === id);
      if (!sub) return;
      const action = sub.hidden_at ? 'unhide' : 'hide';
      await api(`/artists/${id}/${action}`, { method: 'POST' });
      await refreshSubs();
      await refreshReleases();
    }),
  );

  // Remove buttons
  list.querySelectorAll('[data-remove]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(b.getAttribute('data-remove'));
      const sub = state.subs.find((s) => s.artist_id === id);
      if (!sub) return;
      if (!confirm(`Remove ${sub.canonical_name}? All stored evidence will be deleted.`)) return;
      await api(`/subscriptions/${id}`, { method: 'DELETE' });
      if (state.selectedArtistId === id) state.selectedArtistId = null;
      await refreshSubs();
      await refreshReleases();
    }),
  );

  installDragHandlers(list);
}

let dragSrcId = null;
function installDragHandlers(list) {
  list.querySelectorAll('.artist-row').forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      dragSrcId = Number(row.dataset.artistId);
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(dragSrcId)); } catch { /* noop */ }
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      list.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
      dragSrcId = null;
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (Number(row.dataset.artistId) === dragSrcId) return;
      list.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
      row.classList.add('drop-target');
    });
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drop-target');
      const dstId = Number(row.dataset.artistId);
      if (!dragSrcId || dragSrcId === dstId) return;

      // Drag = the dragged artist becomes pinned at the drop target's position.
      // We only ever send the new PINNED list; the server unpins anything else.
      const currentPinned = state.subs
        .filter((s) => Number.isFinite(s.sort_position))
        .sort((a, b) => a.sort_position - b.sort_position)
        .map((s) => s.artist_id);

      const newPinned = currentPinned.filter((id) => id !== dragSrcId);
      const dstIsPinned = currentPinned.includes(dstId);
      if (dstIsPinned) {
        const dstIndex = newPinned.indexOf(dstId);
        newPinned.splice(dstIndex, 0, dragSrcId);
      } else {
        // Dst is in the All-artists section: dragged becomes pinned at the end
        newPinned.push(dragSrcId);
      }

      // Safety net: if somehow we'd end up pinning every subscription, abort.
      // This catches the legacy "send everything" bug if it ever resurfaces.
      if (newPinned.length >= state.subs.length) {
        console.warn('Aborting reorder: would pin every artist (likely a bug). order:', newPinned);
        return;
      }

      await api('/artists/reorder', { method: 'POST', body: JSON.stringify({ order: newPinned }) });
      await refreshSubs();
    });
  });
}

function selectArtist(id) {
  state.selectedArtistId = state.selectedArtistId === id ? null : id;
  state.view = 'all';
  $('#recent-row').classList.remove('active');
  // Update active class without full rerender so scroll position stays stable
  $$('#artist-nav .artist-row').forEach((el) => {
    const aid = el.dataset.artistId ? Number(el.dataset.artistId) : null;
    el.classList.toggle('active', aid === state.selectedArtistId);
  });
  $('.all-row[data-artist-id]').classList.toggle('active', state.selectedArtistId === null);
  updateFeedTitle();
  refreshReleases();
}

$('#artist-filter').addEventListener('input', (e) => {
  state.filter = e.target.value;
  renderArtistList();
});

$('.all-row[data-artist-id]').addEventListener('click', () => {
  state.selectedArtistId = null;
  state.view = 'all';
  $$('#artist-nav .artist-row').forEach((el) => el.classList.remove('active'));
  $('.all-row[data-artist-id]').classList.add('active');
  updateFeedTitle();
  refreshReleases();
});

$('#recent-row').addEventListener('click', () => {
  state.selectedArtistId = null;
  state.view = 'recent';
  $$('#artist-nav .artist-row').forEach((el) => el.classList.remove('active'));
  $('#recent-row').classList.add('active');
  updateFeedTitle();
  refreshReleases();
});

// Recent releases: how far back it looks. Remembered in this browser.
$$('#chips .range-chip').forEach((c) =>
  c.addEventListener('click', () => {
    state.recentDays = Number(c.dataset.range);
    localStorage.setItem('recentDays', String(state.recentDays));
    applyViewChips();
    updateFeedTitle();
    refreshReleases();
    updateRecentCount();
  }),
);

/** The Recent view swaps the filter chips for its range chips. */
function applyViewChips() {
  const recent = state.view === 'recent';
  $$('#chips .chip[data-chip]').forEach((c) => c.classList.toggle('hidden', recent));
  $$('#chips .range-chip').forEach((c) => {
    c.classList.toggle('hidden', !recent);
    c.classList.toggle('active', Number(c.dataset.range) === state.recentDays);
  });
}

async function updateRecentCount() {
  try {
    const r = await api(`/releases/recent-count?days=${state.recentDays}`);
    $('#recent-count').textContent = r.count;
  } catch { /* keep the last count */ }
}

// ---- Main pane: feed ----
function updateFeedTitle() {
  applyViewChips();
  const cadenceEl = $('#feed-cadence');
  const notesEl = $('#feed-notes');
  const actionsEl = $('#artist-actions');
  const checkEl = $('#artist-check-result');
  if (checkEl.dataset.artist !== String(state.selectedArtistId)) checkEl.classList.add('hidden');
  if (state.selectedArtistId) {
    const sub = state.subs.find((s) => s.artist_id === state.selectedArtistId);
    $('#feed-title').textContent = sub ? sub.canonical_name : 'Artist';
    $('#feed-sub').textContent = sub
      ? `${sub.release_count ?? 0} releases tracked · mode: ${sub.mode}${isSnoozed(sub) ? ` · snoozed until ${String(sub.snoozed_until).slice(0, 10)}` : ''}`
      : '';
    if (sub?.notes) { notesEl.textContent = `✎ ${sub.notes}`; notesEl.classList.remove('hidden'); }
    else notesEl.classList.add('hidden');
    actionsEl.classList.remove('hidden');
    $('#btn-artist-snooze').textContent = sub && isSnoozed(sub) ? 'Unsnooze' : 'Snooze';
    loadCadence(state.selectedArtistId);
  } else if (state.view === 'recent') {
    $('#feed-title').textContent = 'Recent releases';
    $('#feed-sub').textContent = `Out in the last ${state.recentDays} days and not ticked as listened. Newest first.`;
    cadenceEl.classList.add('hidden');
    notesEl.classList.add('hidden');
    actionsEl.classList.add('hidden');
  } else {
    $('#feed-title').textContent = 'All releases';
    $('#feed-sub').textContent = 'Newest first.';
    cadenceEl.classList.add('hidden');
    notesEl.classList.add('hidden');
    actionsEl.classList.add('hidden');
  }
}

// ---- Release-cadence line + sparkline ----
let cadenceReq = 0;
async function loadCadence(artistId) {
  const el = $('#feed-cadence');
  const req = ++cadenceReq;
  el.classList.add('hidden');
  let c;
  try { c = await api(`/artists/${artistId}/cadence`); } catch { return; }
  if (req !== cadenceReq || state.selectedArtistId !== artistId) return; // stale
  if (!c.years?.length) return;

  const bits = [];
  if (c.avg_gap_months != null) bits.push(`releases roughly every ${c.avg_gap_months} mo`);
  if (c.months_since_last != null) bits.push(`last one ${c.months_since_last} mo ago`);
  if (c.due) bits.push('⏳ due');
  const max = Math.max(...c.years.map((y) => y.count), 1);
  const w = 6, gap = 2, h = 16;
  const bars = c.years.map((y, i) => {
    const bh = Math.max(2, Math.round((y.count / max) * h));
    return `<rect x="${i * (w + gap)}" y="${h - bh}" width="${w}" height="${bh}" rx="1"><title>${y.year}: ${y.count}</title></rect>`;
  }).join('');
  const svg = `<svg class="sparkline" width="${c.years.length * (w + gap)}" height="${h}" aria-hidden="true">${bars}</svg>`;
  el.innerHTML = `${svg} <span>${escapeHtml(bits.join(' · '))}</span>`;
  el.classList.remove('hidden');
}

let releasesReq = 0;
async function refreshReleases() {
  const params = new URLSearchParams();
  if (state.view === 'recent') {
    params.set('recent_days', String(state.recentDays));
  } else {
    if (state.selectedArtistId) params.set('artist_id', String(state.selectedArtistId));
    if (state.chip === 'new') {
      const d = new Date(Date.now() - 30 * 86400000);
      params.set('since', d.toISOString().slice(0, 10));
    }
    if (state.chip === 'high') params.set('min_score', '0.8');
    if (state.chip === 'later') params.set('listen_later', '1');
  }
  if (state.previewsOnly) params.set('previews', '1');
  params.set('limit', '200');

  // The 60 s poll, a chip click and an artist click can all be in flight at
  // once; only the newest request may paint, or a slow one lands last and puts
  // the previous view back.
  const req = ++releasesReq;
  const r = await api(`/releases?${params}`);
  if (req !== releasesReq) return;
  renderReleases(r.releases ?? [], r.without_preview ?? 0);
}

function releaseRowEl(rel) {
  const li = document.createElement('li');
  li.className = 'release-row';
  li.dataset.id = String(rel.id);
  // Never fall back to first_seen_at here. That is the timestamp of the poll
  // that found the row, and printing it in a column of release dates made
  // every undated track found by the same poll claim the same release day.
  const timing = releaseTiming(rel);
  let dateStr = timing === 'undated' ? 'Date unknown' : formatDate(rel.release_date);
  if (timing === 'future') {
    const n = daysUntil(rel.release_date);
    dateStr += n === 1 ? ' · tomorrow' : ` · in ${n} d`;
  }
  const dateTitle = timing === 'undated'
    ? `No source has given this one a release date. First seen ${formatDate(rel.first_seen_at)}.`
    : '';
  const badge =
    timing === 'future'
      ? '<span class="rel-badge upcoming" title="Dated in the future. Not out yet.">Upcoming</span>'
      : timing === 'today'
        ? '<span class="rel-badge today" title="Dated today. Nothing in the record says whether it has actually dropped, so it is not called out and not called upcoming.">Today</span>'
        : '';
  const av = letterAvatar(rel.display_title);
  const art = safeUrl(rel.image_url)
    ? `<img class="art" src="${escapeHtml(safeUrl(rel.image_url))}" alt="" loading="lazy" />`
    : `<div class="art art-letter" style="background:${av.bg};color:${av.fg}">${escapeHtml(av.initial)}</div>`;
  const playBtn = rel.preview_url
    ? `<button class="play-btn" data-preview="${rel.id}" title="Play 30-second preview" aria-label="Play preview">${ICON_PLAY}</button>`
    : '';
  const laterOn = !!rel.listen_later_at;
  const listened = !!rel.listened_at;
  li.classList.toggle('is-listened', listened);
  li.innerHTML = `
    ${art}
    <div class="release-meta">
      <div class="title">
        ${playBtn}
        <span class="title-text">${escapeHtml(rel.display_title)}</span>
        ${badge}
      </div>
      <div class="artist">${escapeHtml(rel.artist_name)}</div>
    </div>
    <div class="row-actions">
      <button class="later-btn ${laterOn ? 'on' : ''}" data-later="${rel.id}" title="${laterOn ? 'Remove from listen-later queue' : 'Add to listen-later queue'}">${laterOn ? '✓ Later' : '+ Later'}</button>
      <label class="listened-box" title="Tick once you've listened: it leaves Recent releases">
        <input type="checkbox" data-listened="${rel.id}"${listened ? ' checked' : ''} />
        Listened
      </label>
    </div>
    <span class="date${timing === 'undated' ? ' date-unknown' : ''}"${dateTitle ? ` title="${escapeHtml(dateTitle)}"` : ''}>${escapeHtml(dateStr)}</span>
    <a class="listen" href="/api/releases/${rel.id}/listen" target="_blank" rel="noopener" title="Open in Spotify, or where the release was found">Listen ↗</a>
  `;
  return li;
}

function renderReleases(rows, withoutPreview = 0) {
  const ul = $('#releases-list');
  // "Previews only" is applied by the server; the rows it dropped arrive as a count.
  const totalBeforeFilter = rows.length + withoutPreview;
  const hiddenByPreview = withoutPreview;
  let hiddenByRemix = 0;
  if (state.hideRemixes) {
    const before = rows.length;
    rows = rows.filter((r) => !isRemix(r.display_title));
    hiddenByRemix = before - rows.length;
  }

  // Future releases fold into their own group, soonest first. Mixed into the
  // date-descending feed they sat on top in reverse order (the furthest one
  // first) and pushed every release that is actually out below the fold.
  const upcoming = rows.filter((r) => releaseTiming(r) === 'future')
    .sort((a, b) => String(a.release_date).localeCompare(String(b.release_date)));
  const released = rows.filter((r) => releaseTiming(r) !== 'future');

  state.visibleRows = [...(state.upcomingCollapsed ? [] : upcoming), ...released];
  state.rowsById = new Map(rows.map((r) => [r.id, r]));

  if (!rows.length) {
    let msg;
    if (totalBeforeFilter > 0 && (state.hideRemixes || state.previewsOnly)) {
      const active = [
        state.hideRemixes && 'remix',
        state.previewsOnly && '"previews only"',
      ].filter(Boolean).join(' + ');
      msg = `All ${totalBeforeFilter} release${totalBeforeFilter === 1 ? '' : 's'} hidden by the ${active} filter. <a href="#" data-clear="all">Clear filters</a>.`;
    } else {
      msg = state.view === 'recent'
        ? `Nothing left to listen to from the last ${state.recentDays} days.`
        : state.selectedArtistId
        ? 'No releases for this artist yet. Click <b>⟳ Check now</b> in the sidebar.'
        : state.subs.length
          ? 'No releases match the current filter.'
          : 'No artists yet. Click <b>+ Add artist</b> in the sidebar.';
    }
    ul.innerHTML = `<li class="empty-feed">${msg}</li>`;
    updatePlayingUI();
    return;
  }

  const frag = document.createDocumentFragment();
  const groupHeader = (html) => {
    const li = document.createElement('li');
    li.className = 'feed-group';
    li.innerHTML = html;
    frag.appendChild(li);
  };
  if (upcoming.length) {
    const next = upcoming[0];
    const n = daysUntil(next.release_date);
    groupHeader(`
      <button class="feed-group-toggle" data-toggle-upcoming aria-expanded="${!state.upcomingCollapsed}">
        <svg class="chev" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
        Upcoming <span class="feed-group-count">${upcoming.length}</span>
        <span class="feed-group-sub">next ${n === 1 ? 'tomorrow' : `in ${n} days`}</span>
      </button>`);
    if (!state.upcomingCollapsed) upcoming.forEach((r) => frag.appendChild(releaseRowEl(r)));
    if (released.length) groupHeader(`<span class="feed-group-label">Released <span class="feed-group-count">${released.length}</span></span>`);
  }
  released.forEach((r) => frag.appendChild(releaseRowEl(r)));

  if (hiddenByRemix > 0 || hiddenByPreview > 0) {
    const li = document.createElement('li');
    li.className = 'empty-feed remix-hidden-note';
    const bits = [];
    if (hiddenByRemix > 0) bits.push(`<a href="#" data-clear="remix">${hiddenByRemix} remix${hiddenByRemix === 1 ? '' : 'es'}</a>`);
    if (hiddenByPreview > 0) bits.push(`<a href="#" data-clear="preview">${hiddenByPreview} without preview</a>`);
    li.innerHTML = `Hidden: ${bits.join(' · ')}`;
    frag.appendChild(li);
  }

  // The 60 s background refresh re-renders the whole list; keep the reader's place.
  const scrollTop = ul.scrollTop;
  ul.replaceChildren(frag);
  ul.scrollTop = scrollTop;
  updatePlayingUI();
}

// One set of listeners for the feed, instead of re-binding every button on
// every render (the list is rebuilt each minute by the background poll).
{
  const ul = $('#releases-list');
  ul.addEventListener('click', async (e) => {
    const playBtn = e.target.closest('[data-preview]');
    if (playBtn) {
      e.stopPropagation();
      const release = state.rowsById.get(Number(playBtn.dataset.preview));
      if (release) togglePreview(release);
      return;
    }

    const laterBtn = e.target.closest('[data-later]');
    if (laterBtn) {
      e.stopPropagation();
      const id = Number(laterBtn.dataset.later);
      try {
        const r = await api(`/releases/${id}/listen-later`, { method: 'POST' });
        const on = !!r.listen_later_at;
        laterBtn.classList.toggle('on', on);
        laterBtn.textContent = on ? '✓ Later' : '+ Later';
        laterBtn.title = on ? 'Remove from listen-later queue' : 'Add to listen-later queue';
        const rel = state.rowsById.get(id);
        if (rel) rel.listen_later_at = r.listen_later_at;
        if (state.chip === 'later' && !on) refreshReleases();
      } catch (err) { console.warn(err); }
      return;
    }

    if (e.target.closest('[data-toggle-upcoming]')) {
      state.upcomingCollapsed = !state.upcomingCollapsed;
      localStorage.setItem('upcomingCollapsed', state.upcomingCollapsed ? '1' : '0');
      refreshReleases();
      return;
    }

    const clear = e.target.closest('[data-clear]');
    if (clear) {
      e.preventDefault();
      const which = clear.dataset.clear;
      if (which === 'remix' || (which === 'all' && state.hideRemixes)) {
        state.hideRemixes = false; localStorage.setItem('hideRemixes', '0'); applyRemixChip();
      }
      if (which === 'preview' || (which === 'all' && state.previewsOnly)) {
        state.previewsOnly = false; localStorage.setItem('previewsOnly', '0'); applyPreviewsChip();
      }
      refreshReleases();
    }
  });

  // "Listened" box. In Recent releases a ticked row leaves the list; elsewhere
  // it stays, greyed out.
  ul.addEventListener('change', async (e) => {
    const box = e.target.closest('[data-listened]');
    if (!box) return;
    const id = Number(box.dataset.listened);
    const li = box.closest('.release-row');
    box.disabled = true;
    try {
      const r = await api(`/releases/${id}/listened`, { method: 'POST', body: JSON.stringify({ listened: box.checked }) });
      const rel = state.rowsById.get(id);
      if (rel) rel.listened_at = r.listened_at;
      li?.classList.toggle('is-listened', !!r.listened_at);
      if (state.view === 'recent' && r.listened_at && li) {
        state.visibleRows = state.visibleRows.filter((x) => x.id !== id);
        li.classList.add('leaving');
        setTimeout(() => {
          li.remove();
          if (!ul.querySelector('.release-row')) refreshReleases();
        }, 250);
      }
      updateRecentCount();
    } catch (err) {
      box.checked = !box.checked; // the server did not take it
      console.warn(err);
    } finally {
      box.disabled = false;
    }
  });

  // Broken artwork falls back to the letter avatar. 'error' does not bubble, so
  // this listens in the capture phase.
  ul.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('art')) return;
    const rel = state.rowsById.get(Number(img.closest('.release-row')?.dataset.id));
    img.src = letterArtUrl(rel?.display_title);
  }, true);
}

// ---- Persistent bottom player ----
const player = {
  el: $('#player'),
  audio: null,
  currentRelease: null,
  refreshTried: false,
  hideTimer: 0,
  skipTimer: 0,
  raf: 0,
};

/**
 * Deezer preview URLs are signed and expire after a few hours; the server can
 * re-sign them (or swap in a stable iTunes preview). Always resolve through
 * the API before playing; pass force=true after a playback error.
 */
async function resolvePreviewUrl(release, force = false) {
  try {
    const r = await api(`/releases/${release.id}/preview${force ? '?refresh=1' : ''}`);
    if (r.preview_url) {
      release.preview_url = r.preview_url;
      return r.preview_url;
    }
  } catch { /* fall back to whatever we had */ }
  return release.preview_url;
}

function fmtTime(sec) {
  if (!Number.isFinite(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

// Speaker icons drawn as SVG: the emoji (🔈🔉🔊🔇) render in a different style,
// colour and size on every OS and ignore the theme.
const VOL_SPEAKER = '<path d="M4 9.2h3.2L11.6 5.4a.6.6 0 0 1 1 .45v12.3a.6.6 0 0 1-1 .45L7.2 14.8H4a1 1 0 0 1-1-1V10.2a1 1 0 0 1 1-1z" fill="currentColor"/>';
const VOL_ICONS = {
  mute: `${VOL_SPEAKER}<path d="M16.5 9.5l5 5m0-5l-5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  low: `${VOL_SPEAKER}<path d="M15.8 9.4a3.6 3.6 0 0 1 0 5.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/>`,
  high: `${VOL_SPEAKER}<path d="M15.8 9.4a3.6 3.6 0 0 1 0 5.2M18.6 6.7a7.4 7.4 0 0 1 0 10.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/>`,
};

function savedVolume() {
  const v = parseFloat(localStorage.getItem('playerVol') ?? '1');
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

function applyVolumeUI(vol) {
  const slider = $('#player-vol');
  slider.value = String(vol);
  // Paints the part of the track left of the thumb in the accent colour.
  slider.style.setProperty('--vol', `${vol * 100}%`);
  const icon = vol === 0 ? 'mute' : vol < 0.5 ? 'low' : 'high';
  const btn = $('#player-vol-toggle');
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">${VOL_ICONS[icon]}</svg>`;
  btn.title = vol === 0 ? 'Unmute (M)' : 'Mute (M)';
}

function setVolume(v) {
  v = Math.round(Math.max(0, Math.min(1, v)) * 100) / 100;
  const a = ensureAudio();
  a.volume = v;
  localStorage.setItem('playerVol', String(v));
  applyVolumeUI(v);
}

function renderProgress() {
  const a = player.audio;
  if (!a) return;
  const dur = a.duration || 30;
  const pct = Math.min(100, (a.currentTime / dur) * 100);
  $('#player-bar-fill').style.width = `${pct}%`;
  $('#player-bar-knob').style.left = `${pct}%`;
  $('#player-time-current').textContent = fmtTime(a.currentTime);
  const bar = $('#player-bar');
  bar.setAttribute('aria-valuenow', String(Math.floor(a.currentTime)));
  bar.setAttribute('aria-valuetext', `${fmtTime(a.currentTime)} of ${fmtTime(dur)}`);
}

// timeupdate fires about four times a second, which makes the bar step. While
// playing, repaint every frame instead.
function progressLoop() {
  renderProgress();
  if (player.audio && !player.audio.paused) player.raf = requestAnimationFrame(progressLoop);
}

/** Playable rows in the order the feed shows them. */
function playQueue() {
  return state.visibleRows.filter((r) => r.preview_url);
}

/** The release before (dir -1) or after (dir 1) the current one, or null. */
function neighbour(dir) {
  const q = playQueue();
  const i = q.findIndex((r) => r.id === player.currentRelease?.id);
  // The track playing can drop out of the list (another artist, another chip).
  // Next then starts the list from the top; there is nothing "before" it.
  if (i === -1) return dir > 0 ? q[0] ?? null : null;
  return q[i + dir] ?? null;
}

/** Sync every play/pause indicator with the audio element. */
function updatePlayingUI() {
  const id = player.currentRelease?.id;
  const playing = !!(player.audio && !player.audio.paused && id != null);
  $$('#releases-list .release-row').forEach((li) => {
    const on = Number(li.dataset.id) === id;
    li.classList.toggle('now-playing', on);
    const b = li.querySelector('.play-btn');
    if (b && b.classList.contains('playing') !== (on && playing)) {
      b.classList.toggle('playing', on && playing);
      b.innerHTML = on && playing ? ICON_PAUSE : ICON_PLAY;
      b.setAttribute('aria-label', on && playing ? 'Pause preview' : 'Play preview');
    }
  });
  const main = $('#player-play');
  if (main.classList.contains('playing') !== playing) {
    main.classList.toggle('playing', playing);
    main.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  }
  // Previous always does something while a track is loaded: it restarts it.
  $('#player-prev').disabled = id == null;
  $('#player-next').disabled = !neighbour(1);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = id == null ? 'none' : playing ? 'playing' : 'paused';
}

function setPlayerStatus(msg) {
  const el = $('#player-artist');
  el.textContent = msg || player.currentRelease?.artist_name || '';
  el.classList.toggle('player-error', !!msg);
}

function ensureAudio() {
  if (player.audio) return player.audio;
  const a = new Audio();
  a.preload = 'metadata';
  a.volume = savedVolume();
  applyVolumeUI(a.volume);
  a.addEventListener('play', () => {
    cancelAnimationFrame(player.raf);
    player.raf = requestAnimationFrame(progressLoop);
    updatePlayingUI();
  });
  a.addEventListener('pause', updatePlayingUI);
  a.addEventListener('playing', () => $('#player-play').classList.remove('loading'));
  a.addEventListener('waiting', () => $('#player-play').classList.add('loading'));
  a.addEventListener('timeupdate', () => { if (a.paused) renderProgress(); });
  a.addEventListener('seeked', renderProgress);
  a.addEventListener('loadedmetadata', () => {
    $('#player-time-total').textContent = fmtTime(a.duration);
    $('#player-bar').setAttribute('aria-valuemax', String(Math.floor(a.duration)));
  });
  a.addEventListener('ended', () => {
    updatePlayingUI();
    if (state.autoplay) {
      const next = neighbour(1);
      if (next) startPreview(next);
    }
  });
  a.addEventListener('error', async () => {
    const rel = player.currentRelease;
    if (!rel || !a.getAttribute('src')) return;
    // Likely an expired signed URL: fetch a fresh one and retry once.
    if (!player.refreshTried) {
      player.refreshTried = true;
      const url = await resolvePreviewUrl(rel, true);
      if (safeUrl(url) && player.currentRelease?.id === rel.id) {
        a.src = safeUrl(url);
        a.play().catch(() => {});
        return;
      }
    }
    // Still dead. Say so in the player rather than sitting silent, and with
    // autoplay on, move along after a beat.
    $('#player-play').classList.remove('loading');
    setPlayerStatus('Preview unavailable');
    const next = state.autoplay ? neighbour(1) : null;
    if (next) {
      clearTimeout(player.skipTimer);
      player.skipTimer = setTimeout(() => {
        if (player.currentRelease?.id === rel.id) startPreview(next);
      }, 1500);
    }
  });
  player.audio = a;
  return a;
}

/** Row button: start this release, or pause/resume it if it is the current one. */
function togglePreview(release) {
  const audio = ensureAudio();
  if (player.currentRelease?.id === release.id) {
    if (audio.paused) audio.play().catch((err) => console.warn(err));
    else audio.pause();
    return;
  }
  startPreview(release);
}

async function startPreview(release) {
  const audio = ensureAudio();
  clearTimeout(player.skipTimer);
  clearTimeout(player.hideTimer);

  player.currentRelease = release;
  $('#player-title').textContent = release.display_title;
  $('#player-title').title = release.display_title;
  setPlayerStatus('');
  const art = $('#player-art');
  art.onerror = () => { art.onerror = null; art.src = letterArtUrl(release.display_title); };
  art.src = safeUrl(release.image_url) || letterArtUrl(release.display_title);

  // "Open" goes to Spotify, like the feed's "Listen" link.
  const fullLink = $('#player-full');
  fullLink.href = safeUrl(new URL(`/api/releases/${release.id}/listen`, location.href).href);
  fullLink.title = 'Open in Spotify, or where the release was found';
  fullLink.style.display = '';

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: release.display_title,
        artist: release.artist_name,
        artwork: safeUrl(release.image_url) ? [{ src: safeUrl(release.image_url), sizes: '512x512' }] : [],
      });
    } catch { /* MediaMetadata missing or artwork rejected: keys still work */ }
  }

  player.el.classList.remove('hidden');
  // Defer to allow display switch then animate transform
  requestAnimationFrame(() => {
    player.el.classList.add('visible');
    document.body.classList.add('player-visible');
  });

  // Stop the old track now, so it does not keep playing while the new URL resolves.
  audio.pause();
  $('#player-play').classList.add('loading');
  $('#player-time-total').textContent = '0:30';
  updatePlayingUI();

  player.refreshTried = false;
  const url = await resolvePreviewUrl(release);
  // The user may have clicked another track while we were resolving.
  if (player.currentRelease?.id !== release.id) return;
  audio.src = safeUrl(url) || safeUrl(release.preview_url);
  audio.currentTime = 0;
  renderProgress();
  audio.play().catch((err) => {
    // AbortError just means another track was started; anything else leaves
    // the player paused, so stop the spinner.
    if (err.name !== 'AbortError') $('#player-play').classList.remove('loading');
  });
}

function togglePlayback() {
  const a = player.audio;
  if (!a || !player.currentRelease) return;
  if (a.paused) a.play().catch((err) => console.warn(err));
  else a.pause();
}

function playPrev() {
  const a = player.audio;
  if (!a || !player.currentRelease) return;
  // Like every music player: past the first few seconds, Previous restarts the track.
  const prev = neighbour(-1);
  if (a.currentTime > 3 || !prev) {
    a.currentTime = 0;
    if (a.paused) a.play().catch(() => {});
  } else {
    startPreview(prev);
  }
}

function playNext() {
  const next = neighbour(1);
  if (next) startPreview(next);
}

function seekBy(sec) {
  const a = player.audio;
  if (!a || !a.duration) return;
  a.currentTime = Math.max(0, Math.min(a.duration, a.currentTime + sec));
}

// Player controls
$('#player-play').addEventListener('click', togglePlayback);
$('#player-prev').addEventListener('click', playPrev);
$('#player-next').addEventListener('click', playNext);

$('#player-close').addEventListener('click', () => {
  if (player.audio) {
    player.audio.pause();
    player.audio.removeAttribute('src');
    player.audio.load();
  }
  clearTimeout(player.skipTimer);
  player.el.classList.remove('visible');
  document.body.classList.remove('player-visible');
  player.currentRelease = null;
  updatePlayingUI();
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  // Starting a preview inside these 250 ms cancels the timer, so the bar it
  // just reopened is not hidden from under it.
  player.hideTimer = setTimeout(() => player.el.classList.add('hidden'), 250);
});

function applyAutoplayChip() {
  $('#player-autoplay').classList.toggle('active', state.autoplay);
}
$('#player-autoplay').addEventListener('click', () => {
  state.autoplay = !state.autoplay;
  localStorage.setItem('autoplay', state.autoplay ? '1' : '0');
  applyAutoplayChip();
});
applyAutoplayChip();

// Seek bar. Pointer events cover mouse, pen and touch; the capture keeps the
// drag alive when the pointer leaves the bar.
const bar = $('#player-bar');
function seekFromEvent(e) {
  const a = player.audio;
  if (!a || !a.duration) return;
  const rect = bar.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  a.currentTime = pct * a.duration;
  renderProgress();
}
bar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  bar.setPointerCapture(e.pointerId);
  bar.classList.add('scrubbing');
  seekFromEvent(e);
});
bar.addEventListener('pointermove', (e) => { if (bar.hasPointerCapture(e.pointerId)) seekFromEvent(e); });
const endScrub = () => bar.classList.remove('scrubbing');
bar.addEventListener('pointerup', endScrub);
bar.addEventListener('pointercancel', endScrub);
bar.addEventListener('keydown', (e) => {
  const a = player.audio;
  if (!a) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') seekBy(e.key === 'ArrowLeft' ? -5 : 5);
  else if (e.key === 'Home') a.currentTime = 0;
  else if (e.key === 'End' && a.duration) a.currentTime = a.duration - 0.1;
  else return;
  e.preventDefault();
  e.stopPropagation();
});

// Volume control
$('#player-vol').addEventListener('input', (e) => setVolume(parseFloat(e.target.value)));
$('.player-volume').addEventListener('wheel', (e) => {
  e.preventDefault();
  setVolume(ensureAudio().volume + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

function toggleMute() {
  const a = ensureAudio();
  if (a.volume > 0) {
    localStorage.setItem('playerVolPreMute', String(a.volume));
    setVolume(0);
  } else {
    const pre = parseFloat(localStorage.getItem('playerVolPreMute') ?? '1');
    setVolume(Number.isFinite(pre) && pre > 0 ? pre : 1);
  }
}
$('#player-vol-toggle').addEventListener('click', toggleMute);

// Initialise volume UI from saved value (even before audio is created)
applyVolumeUI(savedVolume());

// Keyboard: Space play/pause, arrows seek, Shift+arrows skip, M mute. Only while
// a track is loaded, and never while typing or inside a dialog.
document.addEventListener('keydown', (e) => {
  if (!player.currentRelease || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t.closest?.('input, textarea, select, [contenteditable], dialog')) return;
  const key = e.key;
  if (key === ' ' || key === 'k' || key === 'K') {
    // A focused button already toggles on Space; don't fire twice.
    if (key === ' ' && t.closest?.('button, a')) return;
    togglePlayback();
  } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const fwd = key === 'ArrowRight';
    if (e.shiftKey) (fwd ? playNext : playPrev)();
    else seekBy(fwd ? 5 : -5);
  } else if (key === 'm' || key === 'M') {
    toggleMute();
  } else {
    return;
  }
  e.preventDefault();
});

// Media keys, headphone buttons and the OS media overlay.
if ('mediaSession' in navigator) {
  const handlers = {
    play: () => player.audio?.play().catch(() => {}),
    pause: () => player.audio?.pause(),
    previoustrack: playPrev,
    nexttrack: playNext,
    seekbackward: () => seekBy(-5),
    seekforward: () => seekBy(5),
    seekto: (d) => { if (player.audio && Number.isFinite(d.seekTime)) player.audio.currentTime = d.seekTime; },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported action */ }
  }
}

function toggleRemixes() {
  state.hideRemixes = !state.hideRemixes;
  localStorage.setItem('hideRemixes', state.hideRemixes ? '1' : '0');
  applyRemixChip();
  refreshReleases();
}

// ---- Filter chips ----
// Only the data-chip buttons are one-of-a-kind filters. The toggle chips (remixes,
// previews) share the #chips row but keep their own state; matching them here used
// to grey out "Show remixes" and blank state.chip whenever "Previews only" was clicked.
$$('#chips .chip[data-chip]').forEach((c) =>
  c.addEventListener('click', () => {
    $$('#chips .chip[data-chip]').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    state.chip = c.dataset.chip;
    refreshReleases();
  }),
);

// ---- Action buttons ----
$('#run-once').addEventListener('click', async () => {
  const btn = $('#run-once');
  btn.textContent = '⟳ Running…'; btn.disabled = true;
  try {
    await api('/admin/run-once', { method: 'POST' });
    await Promise.all([refreshSubs(), refreshReleases()]);
  } finally {
    btn.textContent = '⟳ Check now'; btn.disabled = false;
  }
});

$('#rescore').addEventListener('click', async () => {
  const btn = $('#rescore');
  btn.textContent = 'Rescoring…'; btn.disabled = true;
  try {
    await api('/admin/rescore', { method: 'POST' });
    await Promise.all([refreshSubs(), refreshReleases()]);
  } finally {
    btn.textContent = 'Rescore'; btn.disabled = false;
  }
});

$('#verify-all').addEventListener('click', async () => {
  const btn = $('#verify-all');
  btn.textContent = 'Verifying…'; btn.disabled = true;
  try {
    const r = await api('/admin/verify-all', { method: 'POST' });
    await refreshSubs();
    const s = r.summary || {};
    const flagged = (r.results || []).filter((x) => x.status === 'mismatch' || x.status === 'unverified');
    let msg = `Verified ${s.verified || 0}, couldn't confirm ${(s.unverified || 0) + (s.mismatch || 0)}.`;
    if (flagged.length) {
      msg += '\n\nReview these (may be the wrong artist):\n' +
        flagged.map((x) => `• ${x.name}${x.status === 'mismatch' ? ' (mismatch!)' : ''}`).join('\n');
    }
    alert(msg);
  } catch (err) {
    alert('Verify failed: ' + err.message);
  } finally {
    btn.textContent = '✓ Verify artists'; btn.disabled = false;
  }
});

function applyArtworkVisibility() {
  document.body.classList.toggle('art-hidden', state.artworkHidden);
  $('#toggle-art').textContent = state.artworkHidden ? 'Show artwork' : 'Hide artwork';
}
$('#toggle-art').addEventListener('click', () => {
  state.artworkHidden = !state.artworkHidden;
  localStorage.setItem('hideArt', state.artworkHidden ? '1' : '0');
  applyArtworkVisibility();
});
applyArtworkVisibility();

function applyRemixChip() {
  // Chip is "active" when remixes are SHOWN (filter off).
  $('#chip-remixes').classList.toggle('active', !state.hideRemixes);
}
$('#chip-remixes').addEventListener('click', toggleRemixes);
applyRemixChip();

function togglePreviewsOnly() {
  state.previewsOnly = !state.previewsOnly;
  localStorage.setItem('previewsOnly', state.previewsOnly ? '1' : '0');
  applyPreviewsChip();
  refreshReleases();
}
function applyPreviewsChip() {
  // Chip is "active" when the filter IS engaged (only-with-previews).
  $('#chip-previews').classList.toggle('active', state.previewsOnly);
}
$('#chip-previews').addEventListener('click', togglePreviewsOnly);
applyPreviewsChip();


// ---- Add-artist modal ----
const dialog = $('#add-dialog');
$('#open-add').addEventListener('click', () => {
  $('#search-results').innerHTML = '';
  $('#playlist-results').innerHTML = '';
  dialog.querySelector('input[name="q"]').value = '';
  dialog.querySelector('input[name="url"]').value = '';
  // Default to the "Single artist" tab
  $$('.modal-tab').forEach((x) => x.classList.remove('active'));
  $$('.tab-pane').forEach((x) => x.classList.remove('active'));
  document.querySelector('.modal-tab[data-tab="single"]').classList.add('active');
  document.querySelector('.tab-pane[data-pane="single"]').classList.add('active');
  dialog.showModal();
  setTimeout(() => dialog.querySelector('input[name="q"]').focus(), 0);
});
$('#close-dialog').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (e) => {
  // Click outside the inner content closes the dialog
  if (e.target === dialog) dialog.close();
});

// Faster Search: remembered in this browser, like the other display options.
const fastSearchBox = $('#fast-search');
fastSearchBox.checked = localStorage.getItem('fastSearch') === '1';
fastSearchBox.addEventListener('change', () => {
  localStorage.setItem('fastSearch', fastSearchBox.checked ? '1' : '0');
});

// Each search gets a number so a late answer to an older search is dropped.
let searchSeq = 0;
$('#search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = new FormData(e.currentTarget).get('q');
  const fast = fastSearchBox.checked;
  const seq = ++searchSeq;
  const out = $('#search-results');
  out.innerHTML = '<p class="muted" style="padding:8px">Searching…</p>';
  try {
    const r = await api(`/search?q=${encodeURIComponent(q)}${fast ? '&fast=1' : ''}`);
    if (seq !== searchSeq) return;
    renderSearch(r);
    if (r.labels_deferred) loadDeferred(q, seq, r);
  } catch (err) {
    if (seq !== searchSeq) return;
    out.innerHTML = `<p class="muted" style="padding:8px">Search failed: ${escapeHtml(err.message)}</p>`;
  }
});

// Faster Search leaves labels, and MusicBrainz when it came too late, for a
// second request so the other sources show first.
async function loadDeferred(q, seq, first) {
  const mbLate = (first.timed_out ?? []).includes('musicbrainz');
  let r = null;
  try {
    r = await api(`/search/more?q=${encodeURIComponent(q)}${mbLate ? '&musicbrainz=1' : ''}`);
  } catch { /* shown as "search failed" below */ }
  if (seq !== searchSeq) return;
  const failed = (pill, label) => `
      <div class="search-section">
        <div class="search-section-head">
          <span class="pill ${pill}">${label}</span>
          <span class="muted">search failed</span>
        </div>
      </div>`;
  const fill = (id, html) => {
    const box = $(id);
    if (!box) return;
    box.innerHTML = html;
    bindFollowButtons(box);
  };
  if (mbLate) {
    // As on the server (lendImages): a same-name Spotify or Deezer hit lends its image.
    const lent = new Map([...(first.deezer ?? []), ...(first.spotify ?? [])].filter((h) => h.image).map((h) => [h.name.toLowerCase(), h.image]));
    const mbHits = (r?.musicbrainz ?? []).map((h) => (h.image ? h : { ...h, image: lent.get(h.name.toLowerCase()) }));
    fill('#search-mb', r?.musicbrainz ? renderSection('MusicBrainz', 'mb', mbHits, mbMeta) : failed('mb', 'MusicBrainz'));
  }
  fill('#search-labels', r?.labels ? renderSection('Labels', 'lb', r.labels, mbMeta) : failed('lb', 'Labels'));
}

function spotifyPausedText(iso) {
  const t = new Date(iso);
  const sameDay = t.toDateString() === new Date().toDateString();
  const when = t.toLocaleString([], sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `Spotify is paused until ${when}: it stopped answering this app.`;
}

function renderSearch(r) {
  const out = $('#search-results');
  const sp = r.spotify ?? [];
  const mb = r.musicbrainz ?? [];
  const it = r.itunes ?? [];
  const dz = r.deezer ?? [];
  const bc = r.bandcamp ?? [];
  const lb = r.labels ?? [];
  const deferred = !!r.labels_deferred;
  const total = sp.length + mb.length + it.length + dz.length + bc.length + lb.length;
  const paused = r.spotify_paused_until ? spotifyPausedText(r.spotify_paused_until) : '';
  if (!total && !deferred) {
    out.innerHTML = `<p class="muted" style="padding:8px">No matches on any source.${paused ? ` ${escapeHtml(paused)}` : ''}</p>`;
    return;
  }
  const mbLate = deferred && (r.timed_out ?? []).includes('musicbrainz');
  const late = (r.timed_out ?? []).filter((x) => x !== 'musicbrainz')
    .map((x) => ({ spotify: 'Spotify', deezer: 'Deezer' }[x] ?? x));
  const pending = (pill, label) => `
      <div class="search-section">
        <div class="search-section-head">
          <span class="pill ${pill}">${label}</span>
          <span class="muted">searching…</span>
        </div>
      </div>`;
  // Faster Search never asks iTunes, so it has no iTunes section at all.
  out.innerHTML = `
    <p class="search-hint muted">Each row is a separate artist on that platform; they aren't necessarily the same person. Pick the exact one you want.</p>
    ${late.length ? `<p class="search-hint muted">Faster Search: ${escapeHtml(late.join(', '))} did not answer in time. Search again, or untick Faster Search.</p>` : ''}
    ${paused ? `<p class="search-hint">${escapeHtml(paused)} You can follow the artist from another source; the Spotify link is looked up later.</p>` : ''}
    ${renderSection('Spotify', 'sp', sp, spotifyMeta, paused ? 'paused' : 'no matches')}
    ${renderSection('Deezer', 'dz', dz, deezerMeta)}
    <div id="search-mb">${mbLate ? pending('mb', 'MusicBrainz') : renderSection('MusicBrainz', 'mb', mb, mbMeta)}</div>
    ${deferred ? '' : renderSection('iTunes', 'it', it, itunesMeta)}
    ${renderSection('Bandcamp', 'bc', bc, bandcampMeta)}
    <div id="search-labels">${deferred ? pending('lb', 'Labels') : renderSection('Labels', 'lb', lb, mbMeta)}</div>
  `;
  bindFollowButtons(out);
}

function bindFollowButtons(root) {
  root.querySelectorAll('[data-add]').forEach((b) => {
    b.addEventListener('click', () => {
      addArtist({
        platform: b.dataset.platform,
        id: b.dataset.id,
        name: b.dataset.name,
        rss: b.dataset.rss || null,
        url: b.dataset.url || null,
      }, b);
    });
  });
}

const PILL_TO_PLATFORM = { sp: 'spotify', mb: 'musicbrainz', it: 'itunes', dz: 'deezer', bc: 'bandcamp', lb: 'label' };
function renderSection(label, pillClass, hits, metaFn, emptyText = 'no matches') {
  if (!hits.length) {
    return `
      <div class="search-section">
        <div class="search-section-head">
          <span class="pill ${pillClass}">${label}</span>
          <span class="muted">${emptyText}</span>
        </div>
      </div>`;
  }
  const platform = PILL_TO_PLATFORM[pillClass];
  return `
    <div class="search-section">
      <div class="search-section-head">
        <span class="pill ${pillClass}">${label}</span>
        <span class="muted">${hits.length} match${hits.length === 1 ? '' : 'es'}</span>
      </div>
      <div class="search-section-body">
        ${hits.map((h) => {
          const av = letterAvatar(h.name);
          const img = safeUrl(h.image)
            ? `<img class="hit-img" src="${escapeHtml(safeUrl(h.image))}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;hit-img-letter&quot; style=&quot;background:${av.bg};color:${av.fg}&quot;>${escapeHtml(av.initial)}</div>'" />`
            : `<div class="hit-img-letter" style="background:${av.bg};color:${av.fg}">${escapeHtml(av.initial)}</div>`;
          const id = h.id ?? h.subdomain ?? '';
          return `
          <div class="hit">
            ${img}
            <div class="name-meta">
              <div class="name">${escapeHtml(h.name)}</div>
              <div class="meta">${metaFn(h)}</div>
            </div>
            <button type="button" data-add data-platform="${platform}" data-id="${escapeHtml(id)}" data-name="${escapeHtml(h.name)}" data-url="${escapeHtml(safeUrl(h.url))}">Follow</button>
          </div>`;
        }).join('')}
      </div>
    </div>`;
}

function spotifyMeta(h) {
  const bits = [];
  if (h.popularity != null) bits.push(`popularity ${h.popularity}`);
  if (safeUrl(h.url)) bits.push(`<a href="${escapeHtml(safeUrl(h.url))}" target="_blank" rel="noopener">open ↗</a>`);
  return bits.join(' · ') || '&nbsp;';
}
function mbMeta(h) {
  return escapeHtml([h.country, h.disambiguation].filter(Boolean).join(' · ')) || '&nbsp;';
}
function itunesMeta(h) {
  const bits = [];
  if (safeUrl(h.url)) bits.push(`<a href="${escapeHtml(safeUrl(h.url))}" target="_blank" rel="noopener">open ↗</a>`);
  return bits.join(' · ') || '&nbsp;';
}
function deezerMeta(h) {
  const bits = [];
  if (h.nb_album != null) bits.push(`${h.nb_album} albums`);
  if (h.nb_fan != null) bits.push(`${h.nb_fan.toLocaleString()} fans`);
  if (safeUrl(h.url)) bits.push(`<a href="${escapeHtml(safeUrl(h.url))}" target="_blank" rel="noopener">open ↗</a>`);
  return bits.join(' · ') || '&nbsp;';
}
function bandcampMeta(h) {
  return `<a href="${escapeHtml(safeUrl(h.url))}" target="_blank" rel="noopener">${escapeHtml(h.subdomain)}.bandcamp.com ↗</a>`;
}

function platformIdField(platform) {
  return {
    spotify: 'spotify_id',
    musicbrainz: 'musicbrainz_id',
    itunes: 'itunes_artist_id',
    deezer: 'deezer_id',
    bandcamp: 'bandcamp_subdomain',
    label: 'musicbrainz_id',
  }[platform];
}

function pickToSourceFields(pick) {
  const f = {};
  if (pick.platform === 'spotify') f.spotify_id = pick.id;
  else if (pick.platform === 'musicbrainz') f.musicbrainz_id = pick.id;
  else if (pick.platform === 'itunes') f.itunes_artist_id = pick.id;
  else if (pick.platform === 'deezer') f.deezer_id = pick.id;
  else if (pick.platform === 'bandcamp') {
    f.bandcamp_subdomain = pick.id;
    f.official_site_url = pick.url || `https://${pick.id}.bandcamp.com/`;
    f.rss_url = `https://${pick.id}.bandcamp.com/feed`;
  } else if (pick.platform === 'label') {
    f.musicbrainz_id = pick.id;
    f.entity_type = 'label';
  }
  return f;
}

async function addArtist(pick, btn) {
  // Look for an existing artist with the same canonical name. If one exists
  // AND has a free slot for this platform's source ID, offer to attach
  // instead of creating a duplicate. (For the rare "two different artists
  // with the same name" case, the user can decline
  // and create a separate entry.)
  const lower = pick.name.trim().toLowerCase();
  const sourceField = platformIdField(pick.platform);
  const collision = pick.platform === 'label' ? null : state.subs.find((s) =>
    s.canonical_name.trim().toLowerCase() === lower && sourceField && !s[sourceField]
  );

  if (collision) {
    const platformLabel = {
      spotify: 'Spotify', musicbrainz: 'MusicBrainz', itunes: 'iTunes',
      deezer: 'Deezer', bandcamp: 'Bandcamp',
    }[pick.platform] ?? pick.platform;
    const ok = confirm(
      `You already follow "${collision.canonical_name}".\n\n` +
      `OK → attach this ${platformLabel} entry to that artist (recommended).\n` +
      `Cancel → create a separate artist (only if they're different people who share a name).`,
    );
    if (ok) {
      btn.textContent = 'Attaching…'; btn.disabled = true;
      try {
        await api(`/artists/${collision.artist_id}/sources`, {
          method: 'PATCH',
          body: JSON.stringify(pickToSourceFields(pick)),
        });
        btn.textContent = 'Attached';
        await refreshSubs();
        selectArtist(collision.artist_id);
        setTimeout(() => dialog.close(), 600);
        return;
      } catch (err) {
        btn.textContent = 'Follow'; btn.disabled = false;
        alert('Attach failed: ' + err.message);
        return;
      }
    }
  }

  const body = { canonical_name: pick.name, ...pickToSourceFields(pick) };
  btn.textContent = 'Adding…'; btn.disabled = true;
  try {
    const r = await api('/subscriptions', { method: 'POST', body: JSON.stringify(body) });
    btn.textContent = 'Followed';
    await refreshSubs();
    if (r.artist?.id) selectArtist(r.artist.id);
    setTimeout(() => dialog.close(), 600);
  } catch (err) {
    btn.textContent = 'Follow'; btn.disabled = false;
    alert('Failed: ' + err.message);
  }
}

// ---- Add-dialog tabs ----
$$('.modal-tab').forEach((t) =>
  t.addEventListener('click', () => {
    $$('.modal-tab').forEach((x) => x.classList.remove('active'));
    $$('.tab-pane').forEach((x) => x.classList.remove('active'));
    t.classList.add('active');
    document.querySelector(`.tab-pane[data-pane="${t.dataset.tab}"]`).classList.add('active');
  }),
);

// ---- Spotify playlist bulk add ----
$('#playlist-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = new FormData(e.currentTarget).get('url');
  const out = $('#playlist-results');
  out.innerHTML = '<p class="muted small" style="padding:8px">Fetching playlist…</p>';
  try {
    const r = await api(`/spotify-playlist?url=${encodeURIComponent(url)}`);
    renderPlaylistArtists(r.artists, url);
  } catch (err) {
    out.innerHTML = `<p class="muted small" style="padding:8px">Failed: ${escapeHtml(err.message)}</p>`;
  }
});

function renderPlaylistArtists(artists, url) {
  const out = $('#playlist-results');
  if (!artists?.length) {
    out.innerHTML = '<p class="muted small" style="padding:8px">No artists found.</p>';
    return;
  }
  // Sort by popularity descending so the most "real" artists come first
  artists.sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0));
  out.innerHTML = `
    <div class="playlist-results-head">
      <span>${artists.length} unique artists found</span>
      <span>
        <button type="button" id="pl-all" class="chip">Select all</button>
        <button type="button" id="pl-none" class="chip">Clear</button>
      </span>
    </div>
    <div class="playlist-grid">
      ${artists.map((a) => {
        const av = letterAvatar(a.name);
        const img = safeUrl(a.image)
          ? `<img src="${escapeHtml(safeUrl(a.image))}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;letter&quot; style=&quot;background:${av.bg};color:${av.fg}&quot;>${escapeHtml(av.initial)}</div>'" />`
          : `<div class="letter" style="background:${av.bg};color:${av.fg}">${escapeHtml(av.initial)}</div>`;
        return `
        <label class="playlist-pick">
          <input type="checkbox" data-pl-id="${escapeHtml(a.id)}" checked />
          ${img}
          <span class="pname" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</span>
        </label>`;
      }).join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px;">
      <button type="button" id="pl-follow" class="primary">Follow selected</button>
    </div>
  `;
  $('#pl-all').addEventListener('click', () => out.querySelectorAll('input[data-pl-id]').forEach((c) => (c.checked = true)));
  $('#pl-none').addEventListener('click', () => out.querySelectorAll('input[data-pl-id]').forEach((c) => (c.checked = false)));
  $('#pl-follow').addEventListener('click', async () => {
    const checked = Array.from(out.querySelectorAll('input[data-pl-id]:checked'));
    if (!checked.length) return;
    const btn = $('#pl-follow');
    btn.disabled = true; btn.textContent = `Following ${checked.length}…`;
    // Just call the bulk endpoint to follow all; we ignore unchecked ones server-side
    // by passing only the URL and having the server re-extract. Simpler: call /subscriptions per artist
    let added = 0;
    for (const c of checked) {
      const id = c.getAttribute('data-pl-id');
      const name = c.closest('.playlist-pick').querySelector('.pname').textContent;
      try {
        await api('/subscriptions', { method: 'POST', body: JSON.stringify({ canonical_name: name, spotify_id: id }) });
        added++;
        btn.textContent = `Following ${added}/${checked.length}…`;
      } catch { /* keep going */ }
    }
    btn.textContent = `Added ${added} artists`;
    await refreshSubs();
    await refreshReleases();
    setTimeout(() => { dialog.close(); }, 800);
  });
}

// ---- Settings modal ----
const settingsDialog = $('#settings-dialog');
$('#open-settings').addEventListener('click', () => openSettings());
$('#close-settings').addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('click', (e) => { if (e.target === settingsDialog) settingsDialog.close(); });

const LABELS = {
  APP_CONTACT_EMAIL: 'Contact email (User-Agent)',
  NOTIFY_EMAIL: 'Notification recipient',
  SPOTIFY_CLIENT_ID: 'Spotify client ID',
  SPOTIFY_CLIENT_SECRET: 'Spotify client secret',
  SPOTIFY_MARKET: 'Spotify market (country code)',
  SMTP_HOST: 'SMTP host',
  SMTP_PORT: 'SMTP port',
  SMTP_USER: 'SMTP user',
  SMTP_PASS: 'SMTP password',
  SMTP_FROM: 'SMTP "From"',
  DISCORD_WEBHOOK_URL: 'Discord webhook URL',
  DISCORD_MENTION: 'Discord ping: everyone, here or a user ID (empty: none)',
  POLL_RSS_MIN: 'RSS poll (min)',
  POLL_MUSICBRAINZ_MIN: 'MusicBrainz poll (min)',
  POLL_SPOTIFY_MIN: 'Spotify poll (min, 1440 or more)',
  POLL_ITUNES_MIN: 'iTunes poll (min)',
  POLL_DEEZER_MIN: 'Deezer poll (min)',
  DEFAULT_MIN_CONFIDENCE: 'Default min confidence',
  DEFAULT_MODE: 'Default mode',
};

async function openSettings() {
  openBackgroundSettings();
  const r = await api('/settings');
  const form = $('#settings-form');
  form.innerHTML = '';
  for (const key of r.keys) {
    const meta = r.settings[key];
    const label = LABELS[key] ?? key;
    const inputType = meta.isSecret ? 'password' : 'text';
    const placeholder = meta.isSecret && meta.hasValue ? '••••••••' : '';
    const value = meta.isSecret ? '' : meta.value;
    form.insertAdjacentHTML('beforeend', `
      <div class="setting">
        <label for="set-${key}">${escapeHtml(label)}<br/><code>${key}</code></label>
        <div>
          <input id="set-${key}" name="${key}" type="${inputType}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" />
          ${meta.isSecret && meta.hasValue ? '<span class="secret-set">currently set; leave blank to keep, type a new value to overwrite</span>' : ''}
        </div>
      </div>
    `);
  }
  form.insertAdjacentHTML('beforeend', `
    <div class="settings-actions">
      <span class="settings-msg" id="settings-msg"></span>
      <button type="button" id="save-settings" class="primary">Save</button>
    </div>
  `);
  $('#save-settings').addEventListener('click', saveSettings);
  settingsDialog.showModal();
}

async function saveSettings() {
  const inputs = $('#settings-form').querySelectorAll('input[name]');
  const updates = {};
  for (const input of inputs) {
    const key = input.name;
    const val = input.value;
    if (input.type === 'password' && val === '') continue; // keep existing
    updates[key] = val;
  }
  $('#settings-msg').textContent = 'Saving…';
  try {
    const r = await api('/settings', { method: 'POST', body: JSON.stringify(updates) });
    $('#settings-msg').textContent = `Saved ${r.updated?.length ?? 0} keys. Restart the server (Ctrl+C then \`npm run dev\`) to apply.`;
    setTimeout(() => refreshStatus(), 500);
  } catch (err) {
    $('#settings-msg').textContent = `Failed: ${err.message}`;
  }
}

// ---- Backup modal ----
const backupDialog = $('#backup-dialog');
$('#open-backup').addEventListener('click', () => backupDialog.showModal());
$('#close-backup').addEventListener('click', () => backupDialog.close());
backupDialog.addEventListener('click', (e) => { if (e.target === backupDialog) backupDialog.close(); });

$('#do-export').addEventListener('click', async () => {
  // Use plain fetch so the browser handles the download
  const res = await fetch('/api/admin/export');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `newreleases-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

$('#import-file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const text = await f.text();
  $('#import-text').value = text;
});

$('#do-import').addEventListener('click', async () => {
  const text = $('#import-text').value.trim();
  if (!text) { $('#import-msg').textContent = 'Paste a backup JSON or pick a file first.'; return; }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (err) { $('#import-msg').textContent = `Invalid JSON: ${err.message}`; return; }
  $('#import-msg').textContent = 'Importing…';
  try {
    const r = await api('/admin/import', { method: 'POST', body: JSON.stringify(parsed) });
    $('#import-msg').textContent = `Added ${r.artists_added} artists, ${r.subscriptions_added} subscriptions.`;
    await refreshSubs();
    await refreshReleases();
  } catch (err) {
    $('#import-msg').textContent = `Failed: ${err.message}`;
  }
});

// ---- Unseen-release title counter + background auto-refresh ----
const BASE_TITLE = 'NewReleases';

function loadSeen() {
  try { return new Set(JSON.parse(localStorage.getItem('seenReleaseIds') || '[]')); }
  catch { return new Set(); }
}
let seenIds = loadSeen();
let seenInitialized = localStorage.getItem('seenReleaseIds') != null;

function persistSeen() {
  // Keep the most recent ~3000 ids so the set can't grow unbounded.
  const arr = Array.from(seenIds).slice(-3000);
  seenIds = new Set(arr);
  localStorage.setItem('seenReleaseIds', JSON.stringify(arr));
}

const isViewing = () => document.visibilityState === 'visible' && document.hasFocus();

// Fetch the global (unfiltered) feed and reflect unseen count in the tab title.
async function refreshUnseen() {
  let rows = [];
  try { rows = (await api('/releases?limit=300')).releases ?? []; } catch { return; }
  let ids = rows.map((r) => r.id);
  if (state.hideRemixes) ids = rows.filter((r) => !isRemix(r.display_title)).map((r) => r.id);

  if (!seenInitialized) {
    // First ever visit: treat everything currently present as already seen.
    seenIds = new Set(ids);
    persistSeen();
    seenInitialized = true;
  }

  const unseen = ids.filter((id) => !seenIds.has(id));
  if (isViewing()) {
    if (unseen.length) { unseen.forEach((id) => seenIds.add(id)); persistSeen(); }
    document.title = BASE_TITLE;
  } else {
    document.title = unseen.length ? `(${unseen.length}) ${BASE_TITLE}` : BASE_TITLE;
  }
}

// When the user comes back to the tab, mark everything seen and clear the badge.
window.addEventListener('focus', refreshUnseen);
document.addEventListener('visibilitychange', () => { if (isViewing()) refreshUnseen(); });

const dialogOpen = () => !!document.querySelector('dialog[open]');

// Background poll: pick up newly-detected releases without a manual "Check now".
setInterval(async () => {
  await refreshUnseen();
  if (isViewing() && !dialogOpen()) {
    await refreshSubs();
    await refreshReleases();
    updateRecentCount();
  }
}, 60_000);

// ---- Per-artist actions (check now / note / snooze / merge) ----
function currentSub() {
  return state.subs.find((s) => s.artist_id === state.selectedArtistId) || null;
}

$('#btn-artist-poll').addEventListener('click', async () => {
  const sub = currentSub();
  if (!sub) return;
  const btn = $('#btn-artist-poll');
  btn.textContent = '⟳ Checking…'; btn.disabled = true;
  const resultEl = $('#artist-check-result');
  resultEl.classList.add('hidden');
  try {
    const r = await api(`/artists/${sub.artist_id}/poll`, { method: 'POST' });
    // Shown under the buttons until another artist is picked.
    resultEl.textContent = r.summary || '';
    resultEl.dataset.artist = String(sub.artist_id);
    resultEl.classList.toggle('hidden', !r.summary);
    await Promise.all([refreshSubs(), refreshReleases()]);
  } catch (err) { alert('Poll failed: ' + err.message); }
  finally { btn.textContent = '⟳ Check'; btn.disabled = false; }
});

// ---- Artist picture (upload, link, reset) ----
const picDialog = $('#pic-dialog');
const PIC_SOURCES = {
  spotify: 'Spotify', deezer: 'Deezer', wikidata: 'Wikimedia Commons (via MusicBrainz)',
  apple: 'Apple Music', bandcamp: 'Bandcamp', site: "the artist's website", custom: 'your own picture',
};
let picArtistId = null;

function errorText(err) {
  try { return JSON.parse(err.message).error ?? err.message; } catch { return err.message; }
}

function showPicture(sub) {
  $('#pic-artist').textContent = sub.canonical_name;
  $('#pic-preview').src = safeUrl(absUrl(sub.image_url)) || letterArtUrl(sub.canonical_name);
  $('#pic-source').textContent = sub.image_url
    ? `Current picture: ${PIC_SOURCES[sub.image_source] ?? 'found automatically'}.`
    : 'No picture found on Spotify, Deezer, Wikimedia, Apple Music, Bandcamp or the artist\'s site.';
  $('#pic-reset').disabled = sub.image_source !== 'custom';
}

function openPictureDialog(artistId) {
  const sub = state.subs.find((s) => s.artist_id === artistId);
  if (!sub) return;
  picArtistId = artistId;
  $('#pic-url').value = '';
  $('#pic-file').value = '';
  $('#pic-msg').textContent = '';
  showPicture(sub);
  picDialog.showModal();
}

async function changePicture(request, doneText) {
  const msg = $('#pic-msg');
  msg.textContent = 'Saving…';
  try {
    await request();
    await refreshSubs();
    const sub = state.subs.find((s) => s.artist_id === picArtistId);
    if (sub) showPicture(sub);
    msg.textContent = doneText;
  } catch (err) {
    msg.textContent = `Could not save: ${errorText(err)}`;
  }
}

$('#pic-file').addEventListener('change', () => {
  const file = $('#pic-file').files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { $('#pic-msg').textContent = 'That image is larger than 5 MB.'; return; }
  changePicture(() => api(`/artists/${picArtistId}/image`, {
    method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
  }), 'Picture saved.');
});
$('#pic-use-url').addEventListener('click', () => {
  const url = $('#pic-url').value.trim();
  if (!url) return;
  changePicture(() => api(`/artists/${picArtistId}/image`, { method: 'POST', body: JSON.stringify({ url }) }), 'Picture saved.');
});
$('#pic-reset').addEventListener('click', () =>
  changePicture(() => api(`/artists/${picArtistId}/image`, { method: 'DELETE' }), 'Back to the automatic picture.'));
$('#close-pic').addEventListener('click', () => picDialog.close());
picDialog.addEventListener('click', (e) => { if (e.target === picDialog) picDialog.close(); });
$('#btn-artist-picture').addEventListener('click', () => {
  if (state.selectedArtistId != null) openPictureDialog(state.selectedArtistId);
});

$('#btn-artist-note').addEventListener('click', async () => {
  const sub = currentSub();
  if (!sub) return;
  const notes = prompt(`Note for ${sub.canonical_name}:`, sub.notes || '');
  if (notes === null) return;
  await api(`/artists/${sub.artist_id}/notes`, { method: 'PATCH', body: JSON.stringify({ notes }) });
  await refreshSubs();
  updateFeedTitle();
});

$('#btn-artist-snooze').addEventListener('click', async () => {
  const sub = currentSub();
  if (!sub) return;
  if (isSnoozed(sub)) {
    await api(`/artists/${sub.artist_id}/unsnooze`, { method: 'POST' });
  } else {
    const days = prompt('Snooze notifications for how many days?', '30');
    if (days === null) return;
    const n = Math.max(1, Math.min(365, parseInt(days, 10) || 30));
    await api(`/artists/${sub.artist_id}/snooze`, { method: 'POST', body: JSON.stringify({ days: n }) });
  }
  await refreshSubs();
  updateFeedTitle();
});

// Merge dialog
const mergeDialog = $('#merge-dialog');
$('#close-merge').addEventListener('click', () => mergeDialog.close());
mergeDialog.addEventListener('click', (e) => { if (e.target === mergeDialog) mergeDialog.close(); });

$('#btn-artist-merge').addEventListener('click', () => {
  const sub = currentSub();
  if (!sub) return;
  $('#merge-target-name').textContent = sub.canonical_name;
  const sel = $('#merge-source');
  sel.innerHTML = state.subs
    .filter((s) => s.artist_id !== sub.artist_id)
    .map((s) => `<option value="${s.artist_id}">${escapeHtml(s.canonical_name)}</option>`)
    .join('');
  $('#merge-msg').textContent = '';
  mergeDialog.showModal();
});

$('#do-merge').addEventListener('click', async () => {
  const sub = currentSub();
  const sourceId = Number($('#merge-source').value);
  if (!sub || !sourceId) return;
  const srcName = state.subs.find((s) => s.artist_id === sourceId)?.canonical_name ?? 'that entry';
  if (!confirm(`Merge "${srcName}" into "${sub.canonical_name}"? "${srcName}" will be deleted.`)) return;
  $('#merge-msg').textContent = 'Merging…';
  try {
    await api(`/artists/${sub.artist_id}/merge`, { method: 'POST', body: JSON.stringify({ source_id: sourceId }) });
    $('#merge-msg').textContent = 'Merged.';
    await refreshSubs();
    await refreshReleases();
    setTimeout(() => mergeDialog.close(), 600);
  } catch (err) {
    $('#merge-msg').textContent = `Failed: ${err.message}`;
  }
});

// ---- Discover dialog ----
const discoverDialog = $('#discover-dialog');
$('#close-discover').addEventListener('click', () => discoverDialog.close());
discoverDialog.addEventListener('click', (e) => { if (e.target === discoverDialog) discoverDialog.close(); });

$('#open-discover').addEventListener('click', async () => {
  const out = $('#discover-results');
  out.innerHTML = '<p class="muted" style="padding:8px">Looking for similar artists…</p>';
  discoverDialog.showModal();
  try {
    const r = await api('/discover');
    renderDiscover(r);
  } catch (err) {
    out.innerHTML = `<p class="muted" style="padding:8px">Failed: ${escapeHtml(err.message)}</p>`;
  }
});

function renderDiscover(r) {
  const out = $('#discover-results');
  const list = r.suggestions ?? [];
  if (!r.based_on) {
    out.innerHTML = '<p class="muted" style="padding:8px">None of your artists has a Deezer ID yet, so there is nothing to base suggestions on. Follow artists via Deezer (or attach Deezer IDs) first.</p>';
    return;
  }
  if (!list.length) {
    out.innerHTML = '<p class="muted" style="padding:8px">No new suggestions. You already follow everyone Deezer relates to your artists.</p>';
    return;
  }
  out.innerHTML = `
    <div class="playlist-grid">
      ${list.map((a) => {
        const av = letterAvatar(a.name);
        const img = safeUrl(a.image)
          ? `<img src="${escapeHtml(safeUrl(a.image))}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;letter&quot; style=&quot;background:${av.bg};color:${av.fg}&quot;>${escapeHtml(av.initial)}</div>'" />`
          : `<div class="letter" style="background:${av.bg};color:${av.fg}">${escapeHtml(av.initial)}</div>`;
        const via = a.related_to.slice(0, 3).join(', ') + (a.related_to.length > 3 ? ` +${a.related_to.length - 3}` : '');
        return `
        <div class="playlist-pick discover-pick">
          ${img}
          <span class="pname" title="similar to ${escapeHtml(a.related_to.join(', '))}">${escapeHtml(a.name)}<br/><small class="muted">via ${escapeHtml(via)}</small></span>
          <button type="button" class="discover-follow" data-dz="${escapeHtml(a.id)}" data-name="${escapeHtml(a.name)}">Follow</button>
        </div>`;
      }).join('')}
    </div>`;
  out.querySelectorAll('.discover-follow').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Adding…';
      try {
        await api('/subscriptions', { method: 'POST', body: JSON.stringify({ canonical_name: b.dataset.name, deezer_id: b.dataset.dz }) });
        b.textContent = 'Followed';
        await refreshSubs();
      } catch (err) {
        b.disabled = false; b.textContent = 'Follow';
        alert('Failed: ' + err.message);
      }
    }),
  );
}

// ---- Stats dialog ----
const statsDialog = $('#stats-dialog');
$('#close-stats').addEventListener('click', () => statsDialog.close());
statsDialog.addEventListener('click', (e) => { if (e.target === statsDialog) statsDialog.close(); });

function barChart(items, labelFn, valueFn, titleFn) {
  const max = Math.max(...items.map(valueFn), 1);
  return `<div class="bars">${items.map((it) => `
    <div class="bar-row" ${titleFn ? `title="${escapeHtml(titleFn(it))}"` : ''}>
      <span class="bar-label">${escapeHtml(labelFn(it))}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${Math.max(2, (valueFn(it) / max) * 100)}%"></span></span>
      <span class="bar-value">${valueFn(it)}</span>
    </div>`).join('')}</div>`;
}

$('#open-stats').addEventListener('click', async () => {
  const body = $('#stats-body');
  body.innerHTML = '<p class="muted" style="padding:8px">Crunching…</p>';
  statsDialog.showModal();
  try {
    const [s, h] = await Promise.all([api('/stats'), api('/health')]);
    const t = s.totals;
    const notifRows = (s.notifications ?? []).map((n) => `${n.channel}/${n.status}: ${n.count}`).join(' · ') || 'none';
    body.innerHTML = `
      <div class="stats-totals">
        <span><b>${t.artists}</b> artists</span>
        <span><b>${t.releases}</b> releases</span>
        <span><b>${t.evidence}</b> evidence rows</span>
        <span><b>${t.listen_later}</b> in listen-later</span>
      </div>
      <h3>Releases per month (24 mo)</h3>
      ${barChart(s.releases_by_month ?? [], (m) => m.month, (m) => m.count)}
      <h3>Confidence distribution</h3>
      ${barChart(s.score_histogram ?? [], (b) => `${(b.bin / 10).toFixed(1)}-${((b.bin + 1) / 10).toFixed(1)}`, (b) => b.count)}
      <h3>Evidence by source</h3>
      ${barChart(s.evidence_by_source ?? [], (e) => e.source_type, (e) => e.count)}
      <h3>Most releases</h3>
      ${barChart(s.top_artists ?? [], (a) => a.name, (a) => a.count)}
      <h3>Notifications</h3>
      <p class="muted small">${escapeHtml(notifRows)}</p>
      <h3>Source health</h3>
      <table class="health-table">
        <tr><th>Source</th><th>Interval</th><th>OK</th><th>Errors</th><th>Last success</th><th>Last error</th></tr>
        ${Object.entries(h.adapters ?? {}).map(([name, a]) => `
          <tr>
            <td>${escapeHtml(name)}</td>
            <td>${a.interval_min} min</td>
            <td>${a.ok_count}</td>
            <td>${a.err_count}</td>
            <td>${a.last_ok ? escapeHtml(String(a.last_ok).slice(0, 16).replace('T', ' ')) : '-'}</td>
            <td class="err" title="${escapeHtml(a.last_error || '')}">${a.last_error ? escapeHtml(String(a.last_error).slice(0, 60)) : '-'}</td>
          </tr>`).join('')}
      </table>
      ${h.spotify_configured && !h.spotify_available ? `<p class="muted small">⚠ Spotify is paused, fully or in part: ${escapeHtml(h.spotify_blocked_reason || 'unknown')}</p>` : ''}
    `;
  } catch (err) {
    body.innerHTML = `<p class="muted" style="padding:8px">Failed: ${escapeHtml(err.message)}</p>`;
  }
});

// ---- Bulk import: paste a list / Last.fm ----
$('#lastfm-fetch').addEventListener('click', async () => {
  const user = $('#lastfm-user').value.trim();
  const out = $('#names-results');
  if (!user) { out.textContent = 'Enter a Last.fm username first.'; return; }
  out.textContent = 'Fetching from Last.fm…';
  try {
    const r = await api(`/lastfm/top?user=${encodeURIComponent(user)}&limit=100`);
    $('#names-text').value = (r.artists ?? []).map((a) => a.name).join('\n');
    out.textContent = `Loaded ${r.artists?.length ?? 0} artists from ${user}'s top list. Trim the list, then click Import.`;
  } catch (err) {
    out.textContent = `Failed: ${err.message}`;
  }
});

$('#names-import').addEventListener('click', async () => {
  const names = $('#names-text').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const out = $('#names-results');
  if (!names.length) { out.textContent = 'Paste at least one artist name.'; return; }
  if (names.length > 200) { out.textContent = 'Max 200 names at a time.'; return; }
  const btn = $('#names-import');
  btn.disabled = true; btn.textContent = `Importing ${names.length}…`;
  out.textContent = 'Matching each name against Deezer / MusicBrainz. This can take a while for big lists.';
  try {
    const r = await api('/import/names', { method: 'POST', body: JSON.stringify({ names }) });
    const bits = [`Followed ${r.added.length}.`];
    if (r.ambiguous.length) bits.push(`No exact match (skipped): ${r.ambiguous.map((a) => `${a.name} (closest: ${a.top_hit})`).join(', ')}.`);
    if (r.notfound.length) bits.push(`Not found: ${r.notfound.join(', ')}.`);
    out.textContent = bits.join(' ');
    await refreshSubs();
    await refreshReleases();
  } catch (err) {
    out.textContent = `Failed: ${err.message}`;
  } finally {
    btn.disabled = false; btn.textContent = 'Import list';
  }
});

// ---- PWA share target: ?share_url= / ?share_text= / ?share_title= ----
async function handleShareTarget() {
  const params = new URLSearchParams(location.search);
  const shared = params.get('share_url') || params.get('share_text') || params.get('share_title');
  if (!shared) return;
  history.replaceState(null, '', '/');
  // Extract the first URL if the share text wraps one; otherwise search the raw text.
  const m = /(https?:\/\/\S+)/.exec(shared);
  const q = m ? m[1] : shared.trim();
  $('#open-add').click();
  const input = dialog.querySelector('input[name="q"]');
  input.value = q;
  $('#search-form').dispatchEvent(new Event('submit', { cancelable: true }));
}

// ---- Resizable sidebar ----
// Drag the handle on the sidebar's right edge, or focus it and use the arrow
// keys (Shift = bigger steps, Home/End = narrowest/widest). Double-click puts
// it back to the default. The width is remembered in this browser.
{
  const SIDEBAR_MIN = 220, SIDEBAR_MAX = 480, SIDEBAR_DEFAULT = 300;
  const handle = $('#sidebar-resizer');
  const sidebar = $('.sidebar');
  const clampW = (w) => Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w)));
  const setWidth = (w, save) => {
    const width = clampW(w);
    document.documentElement.style.setProperty('--sidebar-w', `${width}px`);
    handle.setAttribute('aria-valuenow', String(width));
    if (save) localStorage.setItem('sidebarW', String(width));
  };
  const saved = Number(localStorage.getItem('sidebarW'));
  setWidth(Number.isFinite(saved) && saved > 0 ? saved : SIDEBAR_DEFAULT, false);

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('sidebar-resizing');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    setWidth(e.clientX - sidebar.getBoundingClientRect().left, false);
  });
  const endDrag = (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    document.body.classList.remove('sidebar-resizing');
    setWidth(sidebar.getBoundingClientRect().width, true);
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('dblclick', () => {
    setWidth(SIDEBAR_DEFAULT, false);
    localStorage.removeItem('sidebarW');
  });
  handle.addEventListener('keydown', (e) => {
    const now = sidebar.getBoundingClientRect().width;
    const step = e.shiftKey ? 48 : 16;
    const next = { ArrowLeft: now - step, ArrowRight: now + step, Home: SIDEBAR_MIN, End: SIDEBAR_MAX }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setWidth(next, true);
  });
}

// ---- Background picture (Settings > Background) ----
// The page and the Settings preview use the same markup (.bg-frame > .bg-layer)
// and CSS variables: --bg-image, --bg-blur, --bg-zoom, --bg-dim.
const bg = { saved: null, draft: null };

function paintBackground(frame, look, blurScale = 1) {
  const url = safeUrl(absUrl(look?.image_url));
  frame.style.setProperty('--bg-image', url ? `url("${url.replace(/"/g, '%22')}")` : 'none');
  frame.style.setProperty('--bg-blur', `${((look?.blur ?? 0) * blurScale).toFixed(1)}px`);
  frame.style.setProperty('--bg-zoom', String((look?.zoom ?? 100) / 100));
  frame.style.setProperty('--bg-dim', String((look?.dim ?? 0) / 100));
  frame.classList.toggle('has-image', !!url);
}

function applyBackground(look) {
  bg.saved = look;
  paintBackground($('#app-bg'), look);
  document.documentElement.classList.toggle('has-bg', !!look?.image_url);
}

/** The preview is smaller than the page, so its blur is scaled down to look the same. */
function paintPreview() {
  const frame = $('#bg-preview');
  const scale = frame.clientWidth / Math.max(window.innerWidth, 1);
  paintBackground(frame, bg.draft, scale || 1);
  for (const k of ['blur', 'zoom', 'dim']) {
    $(`#bg-${k}`).value = bg.draft[k];
    $(`#bg-${k}-v`).textContent = k === 'blur' ? `${bg.draft[k]} px` : `${bg.draft[k]} %`;
  }
  $('#bg-remove').disabled = !bg.draft.image_url;
}

async function loadBackground() {
  try { applyBackground(await api('/background')); } catch { /* keep the theme's plain background */ }
}

function openBackgroundSettings() {
  bg.draft = { ...(bg.saved ?? { image_url: null, blur: 0, zoom: 100, dim: 30 }) };
  $('#bg-msg').textContent = '';
  $('#bg-file').value = '';
  // The dialog must be open for the preview to have a width.
  requestAnimationFrame(paintPreview);
}

for (const k of ['blur', 'zoom', 'dim']) {
  $(`#bg-${k}`).addEventListener('input', (e) => {
    bg.draft[k] = Number(e.target.value);
    $('#bg-msg').textContent = 'Not applied yet.';
    paintPreview();
  });
}

function bgError(err) {
  try { return JSON.parse(err.message).error ?? err.message; } catch { return err.message; }
}

$('#bg-file').addEventListener('change', async () => {
  const file = $('#bg-file').files[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) { $('#bg-msg').textContent = 'That image is larger than 10 MB.'; return; }
  $('#bg-msg').textContent = 'Uploading…';
  try {
    const saved = await api('/background', {
      method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
    });
    // The new picture shows at once, with the sliders as they are in the dialog.
    const look = await api('/background', {
      method: 'PUT', body: JSON.stringify({ blur: bg.draft.blur, zoom: bg.draft.zoom, dim: bg.draft.dim }),
    });
    bg.draft = { ...look, image_url: saved.image_url };
    applyBackground(bg.draft);
    paintPreview();
    $('#bg-msg').textContent = 'Background set.';
  } catch (err) {
    $('#bg-msg').textContent = `Could not upload: ${bgError(err)}`;
  }
});

$('#bg-remove').addEventListener('click', async () => {
  try {
    bg.draft = await api('/background', { method: 'DELETE' });
    applyBackground(bg.draft);
    paintPreview();
    $('#bg-msg').textContent = 'Background removed.';
  } catch (err) {
    $('#bg-msg').textContent = `Could not remove: ${bgError(err)}`;
  }
});

$('#bg-save').addEventListener('click', async () => {
  try {
    const look = await api('/background', {
      method: 'PUT', body: JSON.stringify({ blur: bg.draft.blur, zoom: bg.draft.zoom, dim: bg.draft.dim }),
    });
    bg.draft = look;
    applyBackground(look);
    paintPreview();
    $('#bg-msg').textContent = 'Applied.';
  } catch (err) {
    $('#bg-msg').textContent = `Could not save: ${bgError(err)}`;
  }
});

// ---- Boot ----
(async function init() {
  loadBackground();
  await refreshStatus();
  await refreshSubs();
  await refreshReleases();
  updateRecentCount();
  await refreshUnseen();
  await handleShareTarget();
})();
