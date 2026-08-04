import { describe, expect, it } from 'vitest';
import {
  assertCanonical,
  canonicalJson,
  canonicalKeys,
  canonicalNumber,
  compareCodePoints,
  digest,
  encodeCanonical,
  PromptCanonError,
  type CanonicalValue,
} from '../src/index.js';

describe('the V8 key order the naive implementation inherits', () => {
  it('reorders integer-like keys ahead of string keys, ascending', () => {
    // This is the bug, reproduced against the real engine. Nothing in this
    // assertion is about the library; it is about what JSON.stringify does.
    const payload = { '10': 'ten', '2': 'two', b: 'bee', a: 'ay' };
    expect(Object.keys(payload)).toEqual(['2', '10', 'b', 'a']);
    expect(JSON.stringify(payload)).toBe('{"2":"two","10":"ten","b":"bee","a":"ay"}');
  });

  it('canonicalKeys ignores that order entirely', () => {
    const payload = { '10': 'ten', '2': 'two', b: 'bee', a: 'ay' };
    expect(canonicalKeys(payload)).toEqual(['10', '2', 'a', 'b']);
  });

  it('gives two insertion orders of one payload the same canonical JSON', () => {
    const first = { a: 1, b: 2, c: 3 };
    const second: Record<string, number> = {};
    second.c = 3;
    second.a = 1;
    second.b = 2;
    expect(JSON.stringify(first)).not.toBe(JSON.stringify(second));
    expect(canonicalJson(first)).toBe(canonicalJson(second));
  });

  it('gives them the same digest', () => {
    const first = { '10': 'ten', '2': 'two' };
    const second = { '2': 'two', '10': 'ten' };
    expect(digest('t', first)).toBe(digest('t', second));
  });

  it('still separates payloads that differ in value', () => {
    expect(digest('t', { a: 1 })).not.toBe(digest('t', { a: 2 }));
  });

  it('sorts nested object keys too', () => {
    expect(canonicalJson({ z: { b: 1, a: 2 } })).toBe('{"z":{"a":2,"b":1}}');
  });

  it('preserves array order, which is data rather than layout', () => {
    expect(canonicalJson(['b', 'a'])).toBe('["b","a"]');
    expect(digest('t', ['b', 'a'])).not.toBe(digest('t', ['a', 'b']));
  });
});

describe('code point ordering', () => {
  it('disagrees with the built-in UTF-16 comparison on astral keys', () => {
    const emoji = '\u{1F600}';
    const replacement = '�';
    // `<` compares UTF-16 code units, and the lead surrogate U+D83D sorts
    // below U+FFFD, so the built-in puts the astral character first.
    expect([emoji, replacement].sort()).toEqual([emoji, replacement]);
    expect(compareCodePoints(emoji, replacement)).toBe(1);
    expect([emoji, replacement].sort(compareCodePoints)).toEqual([replacement, emoji]);
  });

  it('treats a prefix as smaller than the string extending it', () => {
    expect(compareCodePoints('ab', 'abc')).toBe(-1);
    expect(compareCodePoints('abc', 'ab')).toBe(1);
    expect(compareCodePoints('ab', 'ab')).toBe(0);
  });

  it('orders the empty key first', () => {
    expect(canonicalKeys({ a: 1, '': 2 })).toEqual(['', 'a']);
  });
});

describe('numbers', () => {
  it('uses the shortest round-trip decimal', () => {
    expect(canonicalNumber(1)).toBe('1');
    expect(canonicalNumber(1.0)).toBe('1');
    expect(canonicalNumber(0.1)).toBe('0.1');
    expect(canonicalNumber(1e21)).toBe('1e+21');
  });

  it('writes negative zero as zero', () => {
    expect(canonicalNumber(-0)).toBe('0');
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
  });

  it('refuses NaN, because JSON.stringify writes it as null', () => {
    expect(JSON.stringify({ n: NaN })).toBe('{"n":null}');
    expect(() => canonicalNumber(NaN)).toThrow(PromptCanonError);
    expect(() => canonicalNumber(NaN)).toThrow(/no canonical form/);
  });

  it('refuses both infinities', () => {
    expect(() => canonicalNumber(Infinity)).toThrow(/JSON.stringify writes NaN, Infinity/);
    expect(() => canonicalNumber(-Infinity)).toThrow(PromptCanonError);
  });

  it('keeps a numeric 1 and a string "1" apart in the digest', () => {
    expect(digest('t', { a: 1 })).not.toBe(digest('t', { a: '1' }));
  });

  it('keeps true and the string "true" apart', () => {
    expect(digest('t', { a: true })).not.toBe(digest('t', { a: 'true' }));
  });

  it('keeps null and the string "null" apart', () => {
    expect(digest('t', { a: null })).not.toBe(digest('t', { a: 'null' }));
  });
});

describe('refusals that stop two payloads sharing one id', () => {
  const reject = (value: unknown): PromptCanonError => {
    try {
      assertCanonical(value);
    } catch (error) {
      return error as PromptCanonError;
    }
    throw new Error('expected a refusal');
  };

  it('refuses undefined, which JSON.stringify deletes', () => {
    expect(JSON.stringify({ a: 1, b: undefined })).toBe(JSON.stringify({ a: 1 }));
    const error = reject({ a: 1, b: undefined });
    expect(error.code).toBe('unsupportedValue');
    expect(error.path).toBe('payload.b');
    expect(error.message).toMatch(/drops undefined properties/);
  });

  it('refuses a hole in a sparse array', () => {
    const sparse = [1, , 3];
    expect(JSON.stringify(sparse)).toBe('[1,null,3]');
    expect(() => assertCanonical({ a: sparse })).toThrow(PromptCanonError);
  });

  it('refuses bigint with a path', () => {
    const error = reject({ big: BigInt(1) });
    expect(error.path).toBe('payload.big');
    expect(error.message).toMatch(/lose precision/);
  });

  it('refuses a function', () => {
    expect(reject({ fn: () => 1 }).message).toMatch(/silently drops functions/);
  });

  it('refuses a symbol value', () => {
    expect(reject({ s: Symbol('x') }).code).toBe('unsupportedValue');
  });

  it('refuses a symbol-keyed property', () => {
    const object: Record<string, unknown> = { a: 1 };
    (object as Record<symbol, unknown>)[Symbol('hidden')] = 2;
    expect(reject(object).message).toMatch(/ignores symbol keys/);
  });

  it('refuses a Date, whose text comes from a replaceable prototype method', () => {
    expect(reject({ when: new Date(0) }).message).toMatch(/toISOString/);
  });

  it('refuses a Map, which stringifies to an empty object', () => {
    expect(JSON.stringify({ m: new Map([['a', 1]]) })).toBe('{"m":{}}');
    expect(reject({ m: new Map() }).code).toBe('unsupportedValue');
  });

  it('refuses a class instance', () => {
    class Thing {
      value = 1;
    }
    expect(reject({ t: new Thing() }).message).toMatch(/Thing/);
  });

  it('accepts an object with a null prototype', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.a = 1;
    expect(() => assertCanonical({ bare })).not.toThrow();
  });

  it('refuses a getter, which can answer differently on each read', () => {
    let reads = 0;
    const object = {
      get counter() {
        reads++;
        return reads;
      },
    };
    expect(reject(object).message).toMatch(/is a getter/);
  });

  it('refuses a cycle and names the path', () => {
    const object: Record<string, unknown> = { a: {} };
    (object.a as Record<string, unknown>).back = object;
    const error = reject(object);
    expect(error.code).toBe('cycle');
    expect(error.path).toBe('payload.a.back');
  });

  it('allows the same object twice when it is not a cycle', () => {
    const shared = { a: 1 };
    expect(() => assertCanonical({ x: shared, y: shared })).not.toThrow();
  });

  it('refuses an unpaired lead surrogate', () => {
    const error = reject({ s: 'a\uD800b' });
    expect(error.code).toBe('loneSurrogate');
    expect(error.message).toMatch(/U\+D800/);
  });

  it('refuses an unpaired trail surrogate', () => {
    expect(reject({ s: '\uDC00' }).code).toBe('loneSurrogate');
  });

  it('accepts a well-formed surrogate pair', () => {
    expect(() => assertCanonical({ s: '\u{1F600}' })).not.toThrow();
  });

  it('exists because UTF-8 collapses every lone surrogate to one value', () => {
    // Without the refusal these two distinct strings would hash alike.
    expect(Buffer.from('\uD800', 'utf8')).toEqual(Buffer.from('\uD801', 'utf8'));
  });
});

describe('the framed encoding', () => {
  it('keeps a split of the same characters apart', () => {
    // Hashing a plain concatenation would give these the same digest.
    expect(digest('t', ['ab', 'c'])).not.toBe(digest('t', ['a', 'bc']));
  });

  it('keeps a key and a value carrying the delimiter apart', () => {
    expect(digest('t', { 'a":1,"b': 2 })).not.toBe(digest('t', { a: 1, b: 2 }));
  });

  it('keeps a one-element array of an array apart from a flat array', () => {
    expect(digest('t', [['a']])).not.toBe(digest('t', ['a']));
  });

  it('keeps an empty object apart from an empty array', () => {
    expect(digest('t', {})).not.toBe(digest('t', []));
  });

  it('separates domains, so two functions never collide', () => {
    expect(digest('render', 'x')).not.toBe(digest('prompt', 'x'));
  });

  it('encodes scalars with a type tag', () => {
    expect(encodeCanonical(null)).toEqual(Buffer.from([0x4e]));
    expect(encodeCanonical(true)).toEqual(Buffer.from([0x54]));
    expect(encodeCanonical(false)).toEqual(Buffer.from([0x46]));
  });

  it('length-prefixes strings in bytes rather than code units', () => {
    const encoded = encodeCanonical('é');
    expect(encoded.readUInt32BE(1)).toBe(2);
  });

  it('is stable across runs for a nested value', () => {
    const value: CanonicalValue = { b: [1, { z: null, a: 'x' }], a: false };
    expect(digest('t', value)).toBe(digest('t', value));
  });
});

describe('canonical JSON text', () => {
  it('escapes only what the grammar requires', () => {
    expect(canonicalJson('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(canonicalJson('\n\t')).toBe('"\\n\\t"');
    expect(canonicalJson('\u0001')).toBe('"\\u0001"');
  });

  it('leaves non-ASCII alone, so NFD stays NFD in the prompt', () => {
    const composed = 'caf\u00E9';
    const decomposed = 'cafe\u0301';
    expect(canonicalJson(decomposed)).toBe(`"${decomposed}"`);
    expect(canonicalJson(decomposed)).not.toBe(`"${composed}"`);
    expect(digest('t', decomposed)).not.toBe(digest('t', composed));
  });

  it('renders nested structures without whitespace', () => {
    expect(canonicalJson({ b: [1, 2], a: null })).toBe('{"a":null,"b":[1,2]}');
  });
});
