/**
 * Canonical form for a variable payload.
 *
 * The obvious way to fold a payload into a prompt id is `JSON.stringify`,
 * which is order-dependent in two ways at once.
 *
 * INSERTION ORDER. `JSON.stringify({ a: 1, b: 2 })` and
 * `JSON.stringify({ b: 2, a: 1 })` are different strings, so a payload
 * assembled by a different code path hashes differently. The prefix cache
 * misses and the version history records an edit nobody made.
 *
 * INTEGER-LIKE KEYS. V8 does not even preserve insertion order: own keys
 * that are array indices come first in ascending numeric order, and only
 * then the string keys. `{ "10": ..., "2": ... }` enumerates as `["2", "10"]`.
 *
 * The fix is a total order that never consults insertion order: sort by
 * Unicode code point. Everything else here keeps that sort from being
 * undone by some other ambiguity, and each of those is a refusal rather
 * than a guess, because guessing is how two payloads come to share one id.
 */

import { createHash } from 'node:crypto';
import { compareCodePoints, findLoneSurrogate, formatCodePoint } from './text.js';

export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

export type CanonError =
  | 'unsupportedValue'
  | 'nonFiniteNumber'
  | 'loneSurrogate'
  | 'cycle'
  | 'badTemplate'
  | 'ambiguousName'
  | 'missingVariable';

export class PromptCanonError extends Error {
  constructor(
    message: string,
    readonly code: CanonError,
    /** Where in the payload the problem is, written as `payload.a[0].b`. */
    readonly path?: string,
  ) {
    super(message);
    this.name = 'PromptCanonError';
  }
}

/**
 * The shortest decimal string that round-trips to the same double.
 *
 * `String` already produces that, and the algorithm is fixed by the
 * ECMAScript specification, so it is the same in every engine. The one
 * correction is negative zero: `Object.is(-0, 0)` is false but
 * `String(-0)` is `"0"`, and rendering `-0` as `-0` would put a minus sign
 * in front of a price in a prompt that was never meant to have one.
 */
export function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new PromptCanonError(
      `The number ${String(value)} has no canonical form. JSON.stringify writes NaN, Infinity and -Infinity all as null, so those three values and an explicit null would share a single fingerprint and a version diff between them would show nothing. Pass a string if the value is meaningful to the prompt, or null if it is not.`,
      'nonFiniteNumber',
    );
  }
  return Object.is(value, -0) ? '0' : String(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  if (type !== 'object') return `a ${type}`;
  const name = (value as object).constructor?.name;
  return name && name !== 'Object' ? `a ${name}` : 'an object';
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Throws unless `value` has exactly one canonical form.
 *
 * Every refusal below is a case where `JSON.stringify` produces output
 * that is lossy in a way a fingerprint cannot detect: two inputs in, one
 * string out. Rejecting them is the difference between an id that means
 * "this exact payload" and an id that means "some payload that stringified
 * this way".
 */
export function assertCanonical(value: unknown, path = 'payload'): asserts value is CanonicalValue {
  walk(value, path, new Set<object>());
}

function walk(value: unknown, path: string, seen: Set<object>): void {
  if (value === null) return;

  const type = typeof value;

  if (type === 'string') {
    const at = findLoneSurrogate(value as string);
    if (at !== -1) {
      const unit = (value as string).charCodeAt(at);
      throw new PromptCanonError(
        `The string at ${path} contains the unpaired surrogate ${formatCodePoint(unit)} at index ${at}. UTF-8 cannot encode an unpaired surrogate, so Node substitutes U+FFFD when it converts the string to bytes, and every distinct unpaired surrogate collapses to those same bytes and therefore to the same fingerprint. Remove it, or replace it with the character that was intended.`,
        'loneSurrogate',
        path,
      );
    }
    return;
  }

  if (type === 'number') {
    canonicalNumber(value as number);
    return;
  }

  if (type === 'boolean') return;

  if (value === undefined) {
    throw new PromptCanonError(
      `The value at ${path} is undefined. JSON.stringify drops undefined properties entirely, so a payload carrying this key and a payload without it produce the same text and the same id, and a version diff between them shows no change at all. Delete the key if it should be absent, or pass null if the emptiness is meaningful.`,
      'unsupportedValue',
      path,
    );
  }

  if (type === 'bigint') {
    throw new PromptCanonError(
      `The value at ${path} is a bigint. JSON.stringify throws on bigint, and there is no agreed JSON representation to fall back on: writing it as a number would silently lose precision above 2^53. Convert it to a string first, and decide at that point how you want it to read in the prompt.`,
      'unsupportedValue',
      path,
    );
  }

  if (type === 'function' || type === 'symbol') {
    throw new PromptCanonError(
      `The value at ${path} is ${describe(value)}. JSON.stringify silently drops functions and symbols from objects and writes them as null inside arrays, so the payload you fingerprint would not be the payload you passed. Replace it with a plain string, number, boolean, null, array or object.`,
      'unsupportedValue',
      path,
    );
  }

  const object = value as object;

  if (seen.has(object)) {
    throw new PromptCanonError(
      `The value at ${path} is a reference back to a value that already contains it. A cycle has no finite canonical form and JSON.stringify throws on it. Break the cycle by replacing the back reference with an identifier, or render the two halves as separate variables.`,
      'cycle',
      path,
    );
  }

  if (Array.isArray(object)) {
    seen.add(object);
    for (let i = 0; i < object.length; i++) {
      // A hole in a sparse array reads as undefined but JSON.stringify
      // writes it as null, so the two are not distinguishable after the
      // fact. `walk` rejects undefined, which catches both.
      walk(object[i], `${path}[${i}]`, seen);
    }
    seen.delete(object);
    return;
  }

  if (!isPlainObject(object)) {
    throw new PromptCanonError(
      `The value at ${path} is ${describe(object)}, which does not inherit directly from Object.prototype. Only own enumerable properties are serialised, so anything reached through the prototype is invisible to the fingerprint, and any toJSON on that prototype can be replaced at runtime. Convert it to a plain object first: a Date becomes a string through toISOString, a Map or Set becomes an array or object you control, and an instance becomes a literal with the fields you meant to send.`,
      'unsupportedValue',
      path,
    );
  }

  const symbols = Object.getOwnPropertySymbols(object);
  const firstSymbol = symbols[0];
  if (firstSymbol !== undefined) {
    throw new PromptCanonError(
      `The object at ${path} has the symbol-keyed property ${String(firstSymbol)}. JSON.stringify ignores symbol keys, so that data would be invisible to the fingerprint while still being present in the object a reader inspects. Move it to a string key, or strip it before rendering.`,
      'unsupportedValue',
      path,
    );
  }

  seen.add(object);
  for (const key of Object.keys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor && typeof descriptor.get === 'function') {
      throw new PromptCanonError(
        `The property ${path}.${key} is a getter. A getter can return a different value on each read, so the value that went into the fingerprint is not guaranteed to be the value that went into the prompt. Read it once into a plain property before rendering.`,
        'unsupportedValue',
        `${path}.${key}`,
      );
    }
    walk((object as Record<string, unknown>)[key], `${path}.${key}`, seen);
  }
  seen.delete(object);
}

/**
 * Own enumerable string keys in Unicode code point order.
 *
 * `Object.keys` is deliberately not trusted here. It returns integer-like
 * keys first in numeric order and the rest in insertion order, which means
 * the enumeration of `{ "10": ..., "2": ... }` is `["2", "10"]` and the
 * enumeration of two payloads with the same entries can differ.
 */
export function canonicalKeys(object: { [key: string]: unknown }): string[] {
  return Object.keys(object).sort(compareCodePoints);
}

const ESCAPES: Record<number, string> = {
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0c: '\\f',
  0x0d: '\\r',
  0x22: '\\"',
  0x5c: '\\\\',
};

/**
 * A JSON string literal with the minimum escaping the grammar requires.
 *
 * Non-ASCII characters are written through as themselves. Escaping them to
 * `\uXXXX` would be a normalisation in disguise: it erases the difference
 * between a precomposed character and its decomposed form in the rendered
 * text, and those two forms tokenise to different token counts.
 */
function quote(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    const escape = ESCAPES[unit];
    if (escape !== undefined) {
      out += escape;
    } else if (unit < 0x20) {
      out += '\\u' + unit.toString(16).padStart(4, '0');
    } else {
      out += text.charAt(i);
    }
  }
  return out + '"';
}

/**
 * JSON with keys in code point order and numbers in shortest round-trip
 * form. This is what an object-valued variable renders as, in place of
 * `JSON.stringify`, so that the text in the prompt does not depend on the
 * order the payload happened to be built in.
 */
export function canonicalJson(value: CanonicalValue): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return quote(value);
    case 'number':
      return canonicalNumber(value);
    case 'boolean':
      return value ? 'true' : 'false';
    default:
      break;
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const object = value as { [key: string]: CanonicalValue };
  const parts = canonicalKeys(object).map((key) => {
    const child = object[key];
    return quote(key) + ':' + canonicalJson(child as CanonicalValue);
  });
  return '{' + parts.join(',') + '}';
}

const TAG_NULL = 0x4e;
const TAG_FALSE = 0x46;
const TAG_TRUE = 0x54;
const TAG_NUMBER = 0x44;
const TAG_STRING = 0x53;
const TAG_ARRAY = 0x41;
const TAG_OBJECT = 0x4f;

function framed(tag: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = tag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function counted(tag: number, count: number, parts: Buffer[]): Buffer {
  const header = Buffer.alloc(5);
  header[0] = tag;
  header.writeUInt32BE(count, 1);
  return Buffer.concat([header, ...parts]);
}

/**
 * A byte encoding that no two distinct canonical values share.
 *
 * Hashing the canonical JSON directly would be shorter, and wrong for the
 * same reason hashing a concatenation is wrong: the delimiters are inside
 * the data. A string containing `","` and two adjacent array elements
 * produce overlapping byte sequences. Every scalar here carries a type tag
 * and an explicit length, and every container carries an element count, so
 * the encoding parses back to exactly one value and collisions have to come
 * from SHA-256 rather than from the framing.
 */
export function encodeCanonical(value: CanonicalValue): Buffer {
  if (value === null) return Buffer.from([TAG_NULL]);
  switch (typeof value) {
    case 'boolean':
      return Buffer.from([value ? TAG_TRUE : TAG_FALSE]);
    case 'number':
      return framed(TAG_NUMBER, Buffer.from(canonicalNumber(value), 'utf8'));
    case 'string':
      return framed(TAG_STRING, Buffer.from(value, 'utf8'));
    default:
      break;
  }
  if (Array.isArray(value)) {
    return counted(
      TAG_ARRAY,
      value.length,
      value.map((item) => encodeCanonical(item)),
    );
  }
  const object = value as { [key: string]: CanonicalValue };
  const keys = canonicalKeys(object);
  const parts: Buffer[] = [];
  for (const key of keys) {
    parts.push(framed(TAG_STRING, Buffer.from(key, 'utf8')));
    parts.push(encodeCanonical(object[key] as CanonicalValue));
  }
  return counted(TAG_OBJECT, keys.length, parts);
}

const SUITE = 'prompt-render-canon/1';

/**
 * SHA-256 over the framed encoding, separated by domain.
 *
 * The domain string keeps the identifier spaces apart. Without it a
 * template whose source happens to equal a rendered output would produce
 * the same digest from two functions that mean different things, and a
 * cache keyed on one would answer lookups meant for the other.
 */
export function digest(domain: string, value: CanonicalValue): string {
  const hash = createHash('sha256');
  hash.update(Buffer.from(`${SUITE} ${domain} `, 'utf8'));
  hash.update(encodeCanonical(value));
  return hash.digest('hex');
}
