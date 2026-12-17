// Colour themes, mapped to the app's CSS variables.
// Applied instantly, saved in localStorage ('nr-theme').
(function () {
  const THEMES = [
    { id: 'graphite', name: 'Graphite', desc: 'pure neutral greys, vivid blue pop',
      c: { bg: '#0f1012', bg2: '#131417', panel: '#17191d', panel2: '#1d2025', border: '#282b31', border3: '#383c44', faint: '#5d626c', muted: '#979ca6', text: '#e8e9eb', accent: '#58a8ff' } },
    { id: 'nord', name: 'Nord', desc: 'polar night, muted arctic blue',
      c: { bg: '#2e3440', bg2: '#343c4a', panel: '#343c4a', panel2: '#3b4252', border: '#404859', border3: '#7d89a3', faint: '#9aa7bd', muted: '#c2ccdc', text: '#eceff4', accent: '#9dc0e8' } },
    { id: 'gruvbox', name: 'Gruvbox', desc: 'warm retro, amber accent',
      c: { bg: '#1d2021', bg2: '#282828', panel: '#282828', panel2: '#32302f', border: '#3c3836', border3: '#7c6f64', faint: '#a89984', muted: '#c5b795', text: '#fbf1c7', accent: '#e0a04a' } },
    { id: 'ink', name: 'Ink', desc: 'true black, maximum contrast',
      c: { bg: '#000000', bg2: '#0e0e0e', panel: '#0e0e0e', panel2: '#171717', border: '#2b2b2b', border3: '#8f8f8f', faint: '#a6a6a6', muted: '#d0d0d0', text: '#ffffff', accent: '#7cc0ff' } },
    { id: 'slate-flat', name: 'Slate Flat', desc: 'flatter, less blue than Slate',
      c: { bg: '#0c0e11', bg2: '#131619', panel: '#131619', panel2: '#181c21', border: '#23282e', border3: '#6e7681', faint: '#7d8590', muted: '#a3adb8', text: '#eceff2', accent: '#6aa8f2' } },
    { id: 'midnight-violet', name: 'Midnight Violet', desc: 'real navy, violet accent',
      c: { bg: '#0a0f1a', bg2: '#101828', panel: '#101828', panel2: '#162033', border: '#1d2942', border3: '#6b7fa3', faint: '#7d8ea6', muted: '#9fb0c7', text: '#e8eef7', accent: '#9b96ff' } },
    { id: 'carbon-grey', name: 'Carbon Grey', desc: 'IBM Carbon greys, zero colour cast',
      c: { bg: '#161616', bg2: '#1f1f1f', panel: '#1f1f1f', panel2: '#282828', border: '#303030', border3: '#7a7a7a', faint: '#8d8d8d', muted: '#a8a8a8', text: '#f4f4f4', accent: '#78a9ff' } },

    { id: 'midnight', name: 'Midnight', desc: 'near-black, maximum contrast',
      c: { bg: '#0a0c10', bg2: '#0d1016', panel: '#11151c', panel2: '#171c25', border: '#222834', border3: '#333d4d', faint: '#4e5b70', muted: '#8b98ad', text: '#ecf0f6', accent: '#3e92f7' } },
    { id: 'carbon', name: 'Carbon', desc: 'blackest of all, electric blue',
      c: { bg: '#070809', bg2: '#0a0b0d', panel: '#0f1114', panel2: '#15181c', border: '#1f2329', border3: '#2e343d', faint: '#485261', muted: '#8792a0', text: '#eef1f5', accent: '#2e86ff' } },
    { id: 'slate', name: 'Slate', desc: 'blue-tinted greys, clear sky accent',
      c: { bg: '#0e1116', bg2: '#12161c', panel: '#161b23', panel2: '#1c222c', border: '#262e3a', border3: '#35404f', faint: '#566070', muted: '#8a93a3', text: '#e6e9ee', accent: '#58a8ff' } },
    { id: 'navy', name: 'Navy', desc: 'deep marine surfaces, calm blue',
      c: { bg: '#080d16', bg2: '#0b111d', panel: '#101a2b', panel2: '#152238', border: '#1f3049', border3: '#2e4360', faint: '#4c6584', muted: '#8aa2bd', text: '#e7eef7', accent: '#4a8fe0' } },
    { id: 'cobalt', name: 'Cobalt', desc: 'blue-leaning surfaces, bright cyan-blue',
      c: { bg: '#0d1219', bg2: '#111725', panel: '#16202e', panel2: '#1c2839', border: '#283549', border3: '#3a4d66', faint: '#58718f', muted: '#9ab0c8', text: '#e4edf7', accent: '#57c1ff' } },
    { id: 'steel', name: 'Steel', desc: 'softer contrast, calm desaturated blue',
      c: { bg: '#10141a', bg2: '#141922', panel: '#19202b', panel2: '#202834', border: '#2b3542', border3: '#3d4a5c', faint: '#607590', muted: '#93a6bb', text: '#e2e9f2', accent: '#7fb2e0' } },
    { id: 'indigo', name: 'Indigo', desc: 'grey base with a violet-blue accent',
      c: { bg: '#0c0d13', bg2: '#0f1118', panel: '#14161f', panel2: '#1a1d29', border: '#262a3a', border3: '#383e54', faint: '#555d7a', muted: '#9098b0', text: '#e9ebf3', accent: '#6d8dff' } },
    { id: 'abyss', name: 'Abyss', desc: 'blue-black depths, teal-cyan glow',
      c: { bg: '#080e13', bg2: '#0b131a', panel: '#101b24', panel2: '#152430', border: '#213543', border3: '#314c5f', faint: '#4e6d81', muted: '#8ba7b8', text: '#e3eef4', accent: '#45b8d9' } },
    { id: 'denim', name: 'Denim', desc: 'worn blue-grey, muted denim accent',
      c: { bg: '#101318', bg2: '#14181f', panel: '#191f28', panel2: '#202733', border: '#2c3542', border3: '#3e4b5d', faint: '#5f7085', muted: '#98a7ba', text: '#e5eaf1', accent: '#5f8fc4' } },
    { id: 'arctic', name: 'Arctic', desc: 'dark ice, pale frosted accent',
      c: { bg: '#0b0e12', bg2: '#0e1218', panel: '#131820', panel2: '#191f29', border: '#242c38', border3: '#36404f', faint: '#536178', muted: '#94a3b8', text: '#eef3f9', accent: '#9cc8f0' } },
    { id: 'storm', name: 'Storm', desc: 'lighter panels, gentle overall contrast',
      c: { bg: '#121519', bg2: '#161a20', panel: '#1c2128', panel2: '#232932', border: '#303743', border3: '#434d5c', faint: '#67788d', muted: '#a0adbd', text: '#e4e9ef', accent: '#6fa8e8' } },
    { id: 'ocean', name: 'Deep ocean', desc: 'coolors ramp, ink to yale blue',
      c: { bg: '#00111c', bg2: '#001523', panel: '#001a2c', panel2: '#002137', border: '#002945', border3: '#00406c', faint: '#4c7089', muted: '#86aac2', text: '#d8ebf7', accent: '#56b1ff' } },
    { id: 'ember', name: 'Ember', desc: 'warm coals, burnt orange accent',
    c: { bg: '#12100d', bg2: '#16130f', panel: '#1b1712', panel2: '#231d16', border: '#322a20', border3: '#493d2e', faint: '#77664f', muted: '#ab9c88', text: '#efe9e1', accent: '#ff8a4a' } },
  { id: 'crimson', name: 'Crimson', desc: 'near-black warm, red signal',
    c: { bg: '#120d0e', bg2: '#161011', panel: '#1b1416', panel2: '#231a1c', border: '#322327', border3: '#48333a', faint: '#7a5c65', muted: '#ad929b', text: '#f0e7ea', accent: '#ff5a5f' } },
  { id: 'blush', name: 'Blush', desc: 'smoky mauve greys, pink accent',
    c: { bg: '#120f12', bg2: '#161217', panel: '#1b161c', panel2: '#231c24', border: '#312634', border3: '#48374c', faint: '#7a617f', muted: '#ac95b1', text: '#efe7f1', accent: '#f27fb2' } },
  { id: 'violet', name: 'Violet', desc: 'deep night, electric violet',
    c: { bg: '#0f0d14', bg2: '#131019', panel: '#181420', panel2: '#201b2a', border: '#2d2540', border3: '#42365c', faint: '#6d5e91', muted: '#a195bf', text: '#ebe7f4', accent: '#b273ff' } },
  { id: 'amethyst', name: 'Amethyst', desc: 'neutral base, soft lavender',
    c: { bg: '#100f13', bg2: '#141318', panel: '#19171e', panel2: '#211e27', border: '#2e2a38', border3: '#433d51', faint: '#6f6787', muted: '#a29bb8', text: '#ebe9f2', accent: '#9d7bff' } },
  { id: 'emerald', name: 'Emerald', desc: 'dark moss, vivid green',
    c: { bg: '#0d120f', bg2: '#101613', panel: '#141b17', panel2: '#1a231e', border: '#25332b', border3: '#37493d', faint: '#5c8069', muted: '#94b4a1', text: '#e6efe9', accent: '#3ddc84' } },
  { id: 'mint', name: 'Mint', desc: 'cool sage greys, pale mint',
    c: { bg: '#0e1312', bg2: '#111716', panel: '#151c1b', panel2: '#1b2422', border: '#263430', border3: '#384a45', faint: '#5d817a', muted: '#95b5ae', text: '#e6efed', accent: '#7fe6c3' } },
  { id: 'acid', name: 'Acid', desc: 'studio grey, acid lime pop',
    c: { bg: '#101110', bg2: '#141514', panel: '#181a18', panel2: '#1f221f', border: '#2b2f2b', border3: '#3e453e', faint: '#67716a', muted: '#9da89f', text: '#e9ede9', accent: '#c8f542' } },
  { id: 'gold', name: 'Gold', desc: 'warm greys, brushed gold',
    c: { bg: '#12110e', bg2: '#161410', panel: '#1b1914', panel2: '#23201a', border: '#322d22', border3: '#494131', faint: '#776b51', muted: '#aa9f87', text: '#efeade', accent: '#e8c25a' } },
  { id: 'copper', name: 'Copper', desc: 'earthy warmth, copper accent',
    c: { bg: '#121010', bg2: '#161312', panel: '#1b1816', panel2: '#231e1b', border: '#322a26', border3: '#493d37', faint: '#77655c', muted: '#aa9a91', text: '#efe9e5', accent: '#d98e63' } },
  { id: 'teal', name: 'Teal', desc: 'deep sea greys, teal glow',
    c: { bg: '#0d1213', bg2: '#101617', panel: '#141b1c', panel2: '#1a2325', border: '#253335', border3: '#37494c', faint: '#5c8084', muted: '#94b4b7', text: '#e6eff0', accent: '#2ec4b6' } },
  { id: 'aqua', name: 'Aqua', desc: 'cold depths, bright aqua',
    c: { bg: '#0d1214', bg2: '#101619', panel: '#141b1f', panel2: '#1a2328', border: '#25333a', border3: '#374953', faint: '#5c7f8d', muted: '#94b3c0', text: '#e6eef2', accent: '#4fd8ea' } },
  { id: 'mono', name: 'Mono', desc: 'pure greyscale, white accent',
    c: { bg: '#0e0e0e', bg2: '#121212', panel: '#171717', panel2: '#1d1d1d', border: '#292929', border3: '#3b3b3b', faint: '#616161', muted: '#9b9b9b', text: '#ececec', accent: '#f2f2f2' } },
  { id: 'bone', name: 'Bone', desc: 'warm stone greys, cream accent',
    c: { bg: '#121110', bg2: '#151413', panel: '#1a1917', panel2: '#21201d', border: '#2e2c28', border3: '#423f39', faint: '#6d675d', muted: '#a29b8d', text: '#eeeae2', accent: '#e6d8b8' } },
  { id: 'void', name: 'Void', desc: 'pitch black, deep royal accent',
    c: { bg: '#05070c', bg2: '#080b11', panel: '#0c1017', panel2: '#12161f', border: '#1c222e', border3: '#2c3545', faint: '#475469', muted: '#8b97ab', text: '#e9edf4', accent: '#2f6bff' } },
  { id: 'royal', name: 'Royal', desc: 'neutral dark, saturated royal blue',
    c: { bg: '#0d0e12', bg2: '#111218', panel: '#16171e', panel2: '#1c1e27', border: '#282a36', border3: '#3a3d4e', faint: '#5f6480', muted: '#989db4', text: '#e9eaf1', accent: '#4361ff' } },
  { id: 'sapphire', name: 'Sapphire', desc: 'rich navy base, gem blue',
    c: { bg: '#0a101b', bg2: '#0d1522', panel: '#121b2c', panel2: '#182338', border: '#233149', border3: '#334666', faint: '#526b93', muted: '#90a6c8', text: '#e5ecf7', accent: '#1f6feb' } },
  { id: 'ultramarine', name: 'Ultramarine', desc: 'indigo-black, blue-violet punch',
    c: { bg: '#0a0b14', bg2: '#0d0f1a', panel: '#121424', panel2: '#181b30', border: '#242844', border3: '#363c63', faint: '#5a6194', muted: '#979dc2', text: '#e8eaf6', accent: '#4757ff' } },
  { id: 'periwinkle', name: 'Periwinkle', desc: 'soft lavender-blue accent',
    c: { bg: '#0f1013', bg2: '#131418', panel: '#17181e', panel2: '#1e1f27', border: '#2a2b36', border3: '#3c3e4e', faint: '#636680', muted: '#9da0b5', text: '#eaebf2', accent: '#93a5ff' } },
  { id: 'powder', name: 'Powder', desc: 'near-black cold, pale powder blue',
    c: { bg: '#0a0d11', bg2: '#0d1117', panel: '#12161d', panel2: '#181d26', border: '#242b36', border3: '#364050', faint: '#57677c', muted: '#97a7ba', text: '#ebf1f7', accent: '#aecdf0' } },
  { id: 'ice', name: 'Ice', desc: 'deep cold base, near-white icy accent',
    c: { bg: '#090c10', bg2: '#0c1016', panel: '#10151c', panel2: '#161c25', border: '#222a35', border3: '#333f4e', faint: '#536379', muted: '#94a5b9', text: '#eef4fb', accent: '#d6e8ff' } },
  { id: 'cerulean', name: 'Cerulean', desc: 'cool base, open-sky blue',
    c: { bg: '#0b1116', bg2: '#0e151c', panel: '#121b24', panel2: '#18232e', border: '#243343', border3: '#35495e', faint: '#567288', muted: '#93adc1', text: '#e6eef4', accent: '#2ea8e0' } },
  { id: 'azure', name: 'Azure', desc: 'balanced dark, pure vivid azure',
    c: { bg: '#0c0f13', bg2: '#101419', panel: '#151a20', panel2: '#1b212a', border: '#272f3a', border3: '#394452', faint: '#5c6d81', muted: '#97a7b9', text: '#e8edf3', accent: '#0f92ff' } },
  { id: 'cornflower', name: 'Cornflower', desc: 'gentle mid-blue, easy on the eyes',
    c: { bg: '#0e0f14', bg2: '#12131a', panel: '#171821', panel2: '#1d1f2a', border: '#292c3a', border3: '#3b3f52', faint: '#606685', muted: '#9aa0b8', text: '#e9ebf3', accent: '#7793f5' } },
  { id: 'dusk', name: 'Dusk', desc: 'everything muted, desaturated steel',
    c: { bg: '#101318', bg2: '#14171d', panel: '#191d24', panel2: '#20252e', border: '#2c323d', border3: '#3f4754', faint: '#626e7e', muted: '#99a4b2', text: '#e4e9ef', accent: '#6480a3' } },
  { id: 'prussian', name: 'Prussian', desc: 'deep teal-navy base, clear blue',
    c: { bg: '#071219', bg2: '#0a1620', panel: '#0e1c29', panel2: '#142434', border: '#1f3347', border3: '#2f4a63', faint: '#4f7190', muted: '#8fa9c0', text: '#e3edf5', accent: '#3d9df2' } },
  { id: 'twilight', name: 'Twilight', desc: 'lighter blue-grey, palenight accent',
    c: { bg: '#151821', bg2: '#191d28', panel: '#1e2330', panel2: '#262c3b', border: '#333a4c', border3: '#475064', faint: '#6d7791', muted: '#a2abc2', text: '#e7eaf3', accent: '#82aaff' } },
  { id: 'neonblue', name: 'Neon blue', desc: 'true black, electric signal blue',
    c: { bg: '#070809', bg2: '#0a0c0e', panel: '#0e1114', panel2: '#14181c', border: '#1f252b', border3: '#2f3841', faint: '#4d5d6b', muted: '#8c9dab', text: '#eaf1f6', accent: '#00a8ff' } },
    // Light palettes: `light: true` switches the status and source colours to
    // darker ones (style.css, data-theme-mode). Every pair used as text clears
    // WCAG 4.5:1.
    { id: 'daylight', name: 'Daylight', desc: 'plain white cards, clear blue', light: true,
      c: { bg: '#f6f7f9', bg2: '#eef0f3', panel: '#ffffff', panel2: '#f2f4f7', border: '#e1e4e9', border3: '#c3c8d1', faint: '#6b7180', muted: '#4a5160', text: '#14171f', accent: '#1f62d1' } },
    { id: 'ivory', name: 'Ivory', desc: 'soft cream, burnt orange accent', light: true,
      c: { bg: '#fbf8f1', bg2: '#f4efe3', panel: '#fffdf8', panel2: '#f6f1e6', border: '#e6dfcf', border3: '#cdc2aa', faint: '#7a6f5c', muted: '#574e40', text: '#2b2620', accent: '#a54b14' } },
    { id: 'sand', name: 'Sand', desc: 'warm sand, ochre accent', light: true,
      c: { bg: '#f5eee1', bg2: '#ece2cf', panel: '#fbf7ee', panel2: '#f0e8d8', border: '#ddd0b8', border3: '#c3b294', faint: '#77674e', muted: '#5a4c3a', text: '#2e261c', accent: '#80520f' } },
    { id: 'linen', name: 'Linen', desc: 'off-white linen, deep teal accent', light: true,
      c: { bg: '#f7f3ee', bg2: '#efe8df', panel: '#fdfbf8', panel2: '#f3ede5', border: '#e2d8cc', border3: '#c9bba9', faint: '#766a5d', muted: '#574d43', text: '#2a2420', accent: '#0f6e66' } },
    { id: 'lagoon', name: 'Lagoon', desc: 'pale cyan water, petrol blue', light: true,
      c: { bg: '#eef9fb', bg2: '#e0f2f6', panel: '#fbfeff', panel2: '#e8f5f8', border: '#c8e4ec', border3: '#9bcbd8', faint: '#4c727c', muted: '#355a63', text: '#0f2a31', accent: '#0b6b85' } },
    { id: 'meadow', name: 'Meadow', desc: 'pale green, leaf green accent', light: true,
      c: { bg: '#f0f7f0', bg2: '#e2efe2', panel: '#fbfefb', panel2: '#e9f3e9', border: '#cde1cd', border3: '#a3c7a4', faint: '#527554', muted: '#3c5b3e', text: '#142a16', accent: '#2a6f2d' } },
    { id: 'rosewater', name: 'Rosewater', desc: 'pale pink, brick red accent', light: true,
      c: { bg: '#fdf3f3', bg2: '#f8e5e5', panel: '#fffbfb', panel2: '#f8eaea', border: '#eed2d2', border3: '#d9a9a9', faint: '#855757', muted: '#663f3f', text: '#301818', accent: '#b0302a' } },
    { id: 'cafe', name: 'Cafe', desc: 'light coffee, warm brown accent', light: true,
      c: { bg: '#f3ece5', bg2: '#e9ded3', panel: '#faf6f2', panel2: '#efe5dc', border: '#dbcbbd', border3: '#c0a893', faint: '#755e4c', muted: '#5a4738', text: '#2d2119', accent: '#83552a' } },
  ];

  const hex = (c) => c.match(/\w\w/g).map((x) => parseInt(x, 16));
  const toHex = (rgb) => '#' + rgb.map((v) =>
    Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const darken = (c, k) => toHex(hex(c).map((v) => v * (1 - k)));
  const rgba = (c, a) => { const [r, g, b] = hex(c); return `rgba(${r}, ${g}, ${b}, ${a})`; };


  // Relative luminance, then the label colour that actually reads on this accent.
  // Every palette in this file - all 47 of them - was painting white on the accent,
  // which measured between 1.89:1 and 3.52:1. WCAG wants 4.5:1 for text. Deriving it
  // per theme fixes them all at once, and light accents correctly get a dark label.
  const relLum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const [r, g, b] = hex(c); return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a, b) => {
    const L1 = relLum(a), L2 = relLum(b);
    return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
  };
  // Try the soft near-black first because it looks better than pure black on a
  // coloured fill, then white, then true black as the last resort. 'void' (#2f6bff)
  // is exactly why the last one is needed: white measures 4.4988:1 and the soft dark
  // 4.30:1 - both fail - while pure black clears at 4.67:1. WCAG is explicit that
  // "computed values should not be rounded", so 4.4988 is a fail, not a pass.
  const onAccent = (c) => {
    const tries = ['#0b0d10', '#ffffff', '#000000'];
    return tries.find((x) => contrast(x, c) >= 4.5)
        || tries.reduce((a, x) => (contrast(x, c) > contrast(a, c) ? x : a));
  };

  function apply(theme) {
    const c = theme.c;
    const r = document.documentElement.style;
    r.setProperty('--bg', c.bg);
    r.setProperty('--bg-soft', c.bg2);
    r.setProperty('--card', c.panel);
    r.setProperty('--card-hover', c.panel2);
    r.setProperty('--text', c.text);
    r.setProperty('--muted', c.muted);
    r.setProperty('--muted-2', c.faint);
    r.setProperty('--accent', c.accent);
    r.setProperty('--on-accent', onAccent(c.accent));
    r.setProperty('--accent-dim', darken(c.accent, 0.18));
    r.setProperty('--accent-soft', rgba(c.accent, 0.14));
    r.setProperty('--border', c.border);
    r.setProperty('--border-strong', c.border3);
    // Light palettes get darker status colours and light form controls (style.css).
    if (theme.light) document.documentElement.dataset.themeMode = 'light';
    else delete document.documentElement.dataset.themeMode;
    // The browser's own bar (phones, installed app) follows the page.
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', c.bg);
  }

  const saved = localStorage.getItem('nr-theme');
  if (saved) {
    const t = THEMES.find((t) => t.id === saved);
    if (t) apply(t);
  }

  function buildDialog() {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal';
    dlg.id = 'themes-dialog';
    const header = document.createElement('div');
    header.className = 'modal-header';
    header.innerHTML = '<h2>Themes</h2><button type="button" class="icon-btn" aria-label="Close">×</button>';
    header.querySelector('button').addEventListener('click', () => dlg.close());
    const body = document.createElement('div');
    body.className = 'modal-body';
    const hint = document.createElement('p');
    hint.className = 'muted small';
    hint.textContent = 'Applies instantly and is remembered on this browser.';
    body.appendChild(hint);

    const currentId = localStorage.getItem('nr-theme') || 'graphite';
    const ORDER = ['bg', 'bg2', 'panel', 'panel2', 'border', 'border3', 'faint', 'muted', 'text', 'accent'];
    THEMES.forEach((theme, i) => {
      if (theme.light && !THEMES[i - 1]?.light) {
        const h = document.createElement('h3');
        h.className = 'muted small';
        h.style.cssText = 'margin:14px 0 6px; font-weight:600; text-transform:uppercase; letter-spacing:0.05em;';
        h.textContent = 'Light';
        body.appendChild(h);
      }
      const row = document.createElement('div');
      row.style.cssText = 'display:flex; align-items:center; gap:12px; cursor:pointer; padding:8px 10px; border:1px solid var(--border); border-radius:8px; margin-bottom:6px;';
      if (theme.id === currentId) row.style.borderColor = 'var(--accent)';
      const name = document.createElement('span');
      name.style.cssText = 'min-width:96px; font-size:13.5px;';
      name.textContent = theme.name;
      const strip = document.createElement('div');
      strip.style.cssText = 'display:flex; border-radius:4px; overflow:hidden; height:26px; flex:1;';
      ORDER.forEach((k) => {
        const sw = document.createElement('div');
        sw.style.cssText = 'flex:1; background:' + theme.c[k] + ';';
        strip.appendChild(sw);
      });
      row.appendChild(name);
      row.appendChild(strip);
      row.addEventListener('click', () => {
        apply(theme);
        localStorage.setItem('nr-theme', theme.id);
        dlg.querySelectorAll('.modal-body > div').forEach((r) => { r.style.borderColor = 'var(--border)'; });
        row.style.borderColor = 'var(--accent)';
      });
      body.appendChild(row);
    });
    dlg.appendChild(header);
    dlg.appendChild(body);
    document.body.appendChild(dlg);
    return dlg;
  }

  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('open-themes');
    if (!btn) return;
    let dlg = null;
    btn.addEventListener('click', () => {
      if (!dlg) dlg = buildDialog();
      dlg.showModal();
    });
  });
})();
