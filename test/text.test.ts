import { describe, expect, it } from 'vitest';
import {
  classifyLineEndings,
  explainTextDifference,
  findInvisible,
  findLoneSurrogate,
  formatCodePoint,
  inspectText,
  isInvisibleFormat,
  stripInvisible,
  toLf,
} from '../src/index.js';

// Written as escapes on purpose. The whole subject of this file is text
// that looks identical on screen, so a literal here would be unreadable.
const NFC = 'caf' + String.fromCodePoint(0x00e9);
const NFD = 'cafe' + String.fromCodePoint(0x0301);
const ZWSP = String.fromCodePoint(0x200b);

describe('line ending classification', () => {
  it('names each pure style', () => {
    expect(classifyLineEndings('a\nb')).toBe('lf');
    expect(classifyLineEndings('a\r\nb')).toBe('crlf');
    expect(classifyLineEndings('a\rb')).toBe('cr');
    expect(classifyLineEndings('ab')).toBe('none');
  });

  it('does not count the LF of a CRLF as a bare LF', () => {
    expect(classifyLineEndings('a\r\nb\r\nc')).toBe('crlf');
  });

  it('reports a mixture', () => {
    expect(classifyLineEndings('a\r\nb\nc')).toBe('mixed');
    expect(classifyLineEndings('a\rb\nc')).toBe('mixed');
  });

  it('handles a CR at the very end without reading past it', () => {
    expect(classifyLineEndings('a\r')).toBe('cr');
  });
});

describe('normalization forms are reported, never applied', () => {
  it('tells the two forms apart', () => {
    expect(inspectText(NFC).isNfc).toBe(true);
    expect(inspectText(NFC).isNfd).toBe(false);
    expect(inspectText(NFD).isNfd).toBe(true);
    expect(inspectText(NFD).isNfc).toBe(false);
  });

  it('marks pure ASCII as both', () => {
    const report = inspectText('plain');
    expect(report.isNfc).toBe(true);
    expect(report.isNfd).toBe(true);
  });

  it('reports the byte length that actually differs between them', () => {
    // This is why the forms must not be folded together: different byte
    // counts mean different token counts and a different price.
    expect(inspectText(NFC).byteLength).toBe(5);
    expect(inspectText(NFD).byteLength).toBe(6);
  });
});

describe('invisible characters', () => {
  it('finds a zero-width space and labels it', () => {
    const found = findInvisible(`na${ZWSP}me`);
    expect(found).toHaveLength(1);
    expect(found[0]?.index).toBe(2);
    expect(found[0]?.label).toBe('U+200B');
  });

  it('finds a byte order mark in the middle of text', () => {
    expect(findInvisible('a' + String.fromCodePoint(0xfeff) + 'b')[0]?.label).toBe('U+FEFF');
  });

  it('finds a bidi override', () => {
    expect(findInvisible('a' + String.fromCodePoint(0x202e) + 'b')[0]?.label).toBe('U+202E');
  });

  it('does not flag ordinary text or an emoji', () => {
    expect(findInvisible('hello \u{1F600}')).toEqual([]);
  });

  it('reports the index in code units for text after an astral character', () => {
    const found = findInvisible(`\u{1F600}${ZWSP}`);
    expect(found[0]?.index).toBe(2);
  });

  it('classifies a soft hyphen and a word joiner', () => {
    expect(isInvisibleFormat(0x00ad)).toBe(true);
    expect(isInvisibleFormat(0x2060)).toBe(true);
    expect(isInvisibleFormat(0x0041)).toBe(false);
  });

  it('strips them without touching anything else', () => {
    expect(stripInvisible(`na${ZWSP}me`)).toBe('name');
    expect(stripInvisible('na\u{1F600}me')).toBe('na\u{1F600}me');
  });

  it('formats code points the way Unicode writes them', () => {
    expect(formatCodePoint(0x0a)).toBe('U+000A');
    expect(formatCodePoint(0x1f600)).toBe('U+1F600');
  });
});

describe('lone surrogates', () => {
  it('finds an unpaired lead', () => {
    expect(findLoneSurrogate('a\uD800b')).toBe(1);
  });

  it('finds an unpaired trail', () => {
    expect(findLoneSurrogate('\uDC00')).toBe(0);
  });

  it('accepts a well-formed pair', () => {
    expect(findLoneSurrogate('\u{1F600}')).toBe(-1);
  });

  it('accepts a pair surrounded by other text', () => {
    expect(findLoneSurrogate('x\u{1F600}y')).toBe(-1);
  });

  it('finds a lead at the very end of the string', () => {
    expect(findLoneSurrogate('ab\uD800')).toBe(2);
  });
});

describe('explaining a difference without erasing it', () => {
  it('says nothing when the strings match', () => {
    expect(explainTextDifference('a', 'a')).toEqual({ equal: true, causes: [] });
  });

  it('names line endings', () => {
    const result = explainTextDifference('a\r\nb', 'a\nb');
    expect(result.equal).toBe(false);
    expect(result.causes).toEqual(['lineEndings']);
  });

  it('names normalization form', () => {
    expect(explainTextDifference(NFC, NFD).causes).toEqual(['unicodeNormalization']);
  });

  it('names an invisible character', () => {
    expect(explainTextDifference('name', `na${ZWSP}me`).causes).toEqual([
      'invisibleCharacters',
    ]);
  });

  it('names both when both apply', () => {
    const result = explainTextDifference(`${NFC}\r\n`, `${NFD}\n`);
    expect(result.causes).toEqual(['lineEndings', 'unicodeNormalization']);
  });

  it('falls back to content when a person really did edit the text', () => {
    expect(explainTextDifference('hello', 'goodbye').causes).toEqual(['content']);
  });

  it('reports content even when a line ending also moved', () => {
    const result = explainTextDifference('one\r\ntwo', 'one\nthree');
    expect(result.causes).toEqual(['content']);
  });

  it('does not blame a transform that changed nothing', () => {
    const result = explainTextDifference(`a${ZWSP}b`, 'ab');
    expect(result.causes).not.toContain('lineEndings');
  });
});

describe('toLf is a debugging aid only', () => {
  it('folds both CRLF and bare CR', () => {
    expect(toLf('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });
});

describe('inspectText', () => {
  it('summarises a clean prompt', () => {
    const report = inspectText('Hello there.\nHow are you?\n');
    expect(report.lineEndings).toBe('lf');
    expect(report.invisible).toEqual([]);
    expect(report.loneSurrogateAt).toBe(-1);
    expect(report.byteLength).toBe(26);
  });

  it('surfaces a lone surrogate rather than throwing', () => {
    expect(inspectText('a\uD800').loneSurrogateAt).toBe(1);
  });
});
