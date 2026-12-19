// Text helpers shared by the editor. The SDK addresses text by Unicode code points;
// the DOM addresses it by UTF-16 code units. Everything here is pure and unit-tested.

export const cps = (s: string): string[] => Array.from(s);

/** UTF-16 offset -> code point index. */
export const toCp = (s: string, utf16: number): number => cps(s.slice(0, utf16)).length;

/** Code point index -> UTF-16 offset. */
export const toUtf16 = (s: string, cp: number): number => cps(s).slice(0, cp).join('').length;

export interface TextChange {
  /** Code point index where the change starts. */
  at: number;
  /** Code points removed at `at`. */
  removed: number;
  /** Text inserted at `at` after the removal. */
  inserted: string;
}

/**
 * Minimal single-span change between two strings (common prefix and suffix, by code point).
 * `hint` (code point index of the caret after the edit) disambiguates repeated characters,
 * e.g. typing "a" into "aa" at the start vs. the end.
 */
export function diffText(before: string, after: string, hint?: number): TextChange | null {
  const a = cps(before);
  const b = cps(after);
  if (a.length === b.length && a.every((c, i) => c === b[i])) return null;
  let p = 0;
  const maxP = Math.min(a.length, b.length);
  while (p < maxP && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // Prefer the split that puts the change right before the caret.
  if (hint !== undefined && b.length > a.length) {
    const ins = b.length - a.length;
    const start = hint - ins;
    if (start >= 0 && start <= p && a.slice(0, start).join('') === b.slice(0, start).join('') && a.slice(start).join('') === b.slice(start + ins).join('')) {
      return { at: start, removed: 0, inserted: b.slice(start, hint).join('') };
    }
  }
  return { at: p, removed: a.length - p - s, inserted: b.slice(p, b.length - s).join('') };
}

/** Line and column (1-based) of a code point index, for presence labels. */
export function lineCol(text: string, index: number): { line: number; col: number } {
  const c = cps(text).slice(0, index);
  let line = 1;
  let col = 1;
  for (const ch of c) {
    if (ch === '\n') {
      line++;
      col = 1;
    } else col++;
  }
  return { line, col };
}
