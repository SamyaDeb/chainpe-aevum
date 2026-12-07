// @vitest-environment node
/** WCAG 2.2 AA contrast of the design tokens (Accessibility): text ≥ 4.5:1, control outlines ≥ 3:1. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

function block(selector: string): Record<string, [number, number, number]> {
  const i = css.indexOf(selector);
  const body = css.slice(css.indexOf('{', i) + 1, css.indexOf('}', i));
  const out: Record<string, [number, number, number]> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*(\d+)\s+(\d+)\s+(\d+);/g))
    out[m[1]!] = [parseInt(m[2]!, 10), parseInt(m[3]!, 10), parseInt(m[4]!, 10)];
  return out;
}

const lum = ([r, g, b]: [number, number, number]) => {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: [number, number, number], b: [number, number, number]) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

const TEXT = ['text', 'muted', 'accent', 'band-normal', 'band-moderate', 'band-low', 'band-restricted'];
const BACKGROUNDS = ['bg', 'surface', 'surface-2'];
const FILLED = ['accent', 'band-normal', 'band-moderate', 'band-low', 'band-restricted']; // buttons/badges with --on-accent text

describe.each([
  ['dark (spec §1) :root', ':root,'],
  ["light (optional) [data-theme='light']", "[data-theme='light']"],
])('tokens %s', (_name, selector) => {
  const t = block(selector);
  it('defines every token', () => {
    for (const k of [...TEXT, ...BACKGROUNDS, 'border', 'border-strong', 'on-accent']) expect(t[k], k).toBeDefined();
  });
  for (const fg of TEXT)
    for (const bg of BACKGROUNDS)
      it(`${fg} on ${bg} ≥ 4.5:1`, () => {
        expect(ratio(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
      });
  for (const fill of FILLED)
    it(`on-accent on ${fill} ≥ 4.5:1`, () => {
      expect(ratio(t['on-accent']!, t[fill]!)).toBeGreaterThanOrEqual(4.5);
    });
  for (const bg of BACKGROUNDS)
    it(`border-strong (inputs, focus targets) on ${bg} ≥ 3:1 (WCAG 1.4.11)`, () => {
      expect(ratio(t['border-strong']!, t[bg]!)).toBeGreaterThanOrEqual(3);
    });
});
