// Canonical JSON for SyncFabric's restricted I-JSON subset.
//
// Values are: null, booleans, strings, safe integers, arrays and plain objects.
// Floats, exponents, -0 and unsafe integers are rejected so that every runtime
// produces the same bytes (RFC 8785 ordering: object keys sorted by UTF-16 code units).
// parseStrict() rejects duplicate keys *before* they collapse into a JS object.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export class CanonicalError extends Error {}

export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
        throw new CanonicalError(`not a safe integer: ${value}`);
      }
      return String(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new CanonicalError('not a plain object');
      const keys = Object.keys(value as object).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = (value as Record<string, unknown>)[k];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${canonicalize(v)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      throw new CanonicalError(`unsupported type: ${typeof value}`);
  }
}

const MAX_DEPTH = 32;

/** Strict JSON parser: duplicate keys, floats, unsafe integers and deep nesting are errors. */
export function parseStrict(text: string): Json {
  let i = 0;
  const fail = (msg: string): never => {
    throw new CanonicalError(`${msg} at ${i}`);
  };
  const ws = () => {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const parseString = (): string => {
    if (text[i] !== '"') fail('expected string');
    const start = i;
    i++;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        const out = JSON.parse(text.slice(start, i)) as string;
        if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out)) fail('lone surrogate in string');
        return out;
      }
      if (c === 0x5c) i += 2;
      else if (c < 0x20) fail('control character in string');
      else i++;
    }
    return fail('unterminated string');
  };
  const parseValue = (depth: number): Json => {
    if (depth > MAX_DEPTH) fail('nesting too deep');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: Record<string, Json> = Object.create(null);
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        const key = parseString();
        if (Object.prototype.hasOwnProperty.call(obj, key)) fail(`duplicate key "${key}"`);
        ws();
        if (text[i] !== ':') fail('expected :');
        i++;
        obj[key] = parseValue(depth + 1);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; break; }
        fail('expected , or }');
      }
      return Object.assign({}, obj);
    }
    if (c === '[') {
      i++;
      const arr: Json[] = [];
      ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(parseValue(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; break; }
        fail('expected , or ]');
      }
      return arr;
    }
    if (c === '"') return parseString();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    const m = /^-?(0|[1-9][0-9]*)/.exec(text.slice(i, i + 24));
    if (m) {
      const next = text[i + m[0].length];
      if (next === '.' || next === 'e' || next === 'E') fail('only integers are allowed');
      const n = Number(m[0]);
      if (!Number.isSafeInteger(n) || Object.is(n, -0)) fail('unsafe integer');
      i += m[0].length;
      return n;
    }
    return fail('unexpected token');
  };
  const value = parseValue(0);
  ws();
  if (i !== text.length) fail('trailing data');
  return value;
}

/** Compare strings by UTF-8 byte order (equal to Unicode code point order). */
export function compareUtf8(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

export function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}
