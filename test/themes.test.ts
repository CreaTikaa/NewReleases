import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const themesJs = fs.readFileSync(path.join(root, 'public/themes.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

function lum(hex: string): number {
  const [r, g, b] = (hex.replace('#', '').match(/\w\w/g) ?? []).map((x) => parseInt(x, 16) / 255);
  const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// `{ id: 'x', ..., light: true,\n  c: { bg: '#...', ... } }`
const light = [...themesJs.matchAll(/\{ id: '([^']+)'[^\n]*light: true,\s*c: \{([^}]*)\}/g)].map((m) => ({
  id: m[1],
  c: Object.fromEntries([...m[2].matchAll(/(\w+): '(#[0-9a-f]{6})'/g)].map((x) => [x[1], x[2]])) as Record<string, string>,
}));

const lightBlock = /:root\[data-theme-mode="light"\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
const lightVars = Object.fromEntries([...lightBlock.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));

test('there are light themes, and style.css has their status colours', () => {
  assert.ok(light.length >= 8, `found ${light.length}`);
  for (const k of ['danger', 'warn', 'ok', 'info', 'pill-mb', 'pill-sp', 'pill-it', 'pill-dz', 'pill-bc', 'pill-lb']) {
    assert.ok(lightVars[k], `--${k} missing from the light block`);
  }
});

test('light themes: text, muted text and accent clear WCAG 4.5:1 on every surface', () => {
  const fails: string[] = [];
  for (const t of light) {
    for (const fg of ['text', 'muted', 'accent']) {
      for (const bg of ['bg', 'bg2', 'panel', 'panel2']) {
        const r = contrast(t.c[fg], t.c[bg]);
        if (r < 4.5) fails.push(`${t.id} ${fg} on ${bg}: ${r.toFixed(2)}`);
      }
    }
    for (const [k, v] of Object.entries(lightVars)) {
      const r = contrast(v, t.c.panel2);
      if (r < 4.5) fails.push(`${t.id} --${k} on panel2: ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(fails, []);
});
