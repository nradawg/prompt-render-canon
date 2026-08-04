/**
 * Text inspection. Nothing in this file is used to produce an identifier.
 *
 * That separation is the whole point. The reflex fix for "the same prompt
 * got two different ids" is to normalise line endings and Unicode form
 * before hashing. It works, and it is a worse bug than the one it fixes:
 * "a\r\nb" and "a\nb" are different token streams with different token
 * counts, and so are "café" in NFC and in NFD. Collapsing them means two
 * prompts that cost different amounts and produce different completions
 * share one cache entry and one version record, and no diff will ever
 * show you why.
 *
 * So the identifier is computed over the exact bytes, and the functions
 * here exist only to EXPLAIN a difference after the fact. Normalisation is
 * a debugging aid, never an input to a hash.
 */

/** How a piece of text terminates its lines. */
export type LineEndingStyle = 'none' | 'lf' | 'crlf' | 'cr' | 'mixed';

export interface InvisibleCodePoint {
  /** Index into the string, in UTF-16 code units. */
  index: number;
  codePoint: number;
  /** The code point written as `U+200B`, for error messages. */
  label: string;
}

export interface TextReport {
  /** Length in UTF-8 bytes, which is what a provider actually receives. */
  byteLength: number;
  lineEndings: LineEndingStyle;
  /** True when the text is already in Normalization Form C. */
  isNfc: boolean;
  /** True when the text is already in Normalization Form D. */
  isNfd: boolean;
  /** Zero-width and bidi control characters, which no reviewer will see. */
  invisible: InvisibleCodePoint[];
  /** Index of the first unpaired surrogate, or -1. */
  loneSurrogateAt: number;
}

/** Formats a code point the way the Unicode standard writes it. */
export function formatCodePoint(codePoint: number): string {
  return 'U+' + codePoint.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * True for format characters that occupy no visual width.
 *
 * These matter because a variable name containing one looks byte-for-byte
 * identical to the same name without it in every editor, diff view and
 * code review, and yet resolves to a different key.
 */
export function isInvisibleFormat(codePoint: number): boolean {
  return (
    codePoint === 0x00ad ||
    codePoint === 0x061c ||
    codePoint === 0x180e ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x2028 && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    (codePoint >= 0x2066 && codePoint <= 0x206f) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xfff9 && codePoint <= 0xfffb) ||
    (codePoint >= 0x1d173 && codePoint <= 0x1d17a) ||
    (codePoint >= 0xe0000 && codePoint <= 0xe007f)
  );
}

/**
 * Compares two strings by Unicode code point, not by UTF-16 code unit.
 *
 * JavaScript's `<` compares code units, which places every astral
 * character (lead surrogate U+D800 to U+DBFF) before U+E000 to U+FFFF.
 * A canonicaliser written in Go, Rust or Python sorts by code point and
 * gets the opposite answer for those keys, so a fingerprint produced here
 * would not match one produced there for the same payload. Sorting by
 * code point is the interoperable choice.
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const left = [...a];
  const right = [...b];
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    const l = left[i];
    const r = right[i];
    if (l === undefined || r === undefined) break;
    const lc = l.codePointAt(0) ?? 0;
    const rc = r.codePointAt(0) ?? 0;
    if (lc !== rc) return lc < rc ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/**
 * Index of the first unpaired surrogate, or -1.
 *
 * An unpaired surrogate has no UTF-8 encoding. `Buffer.from` substitutes
 * U+FFFD for it, so "\uD800" and "\uD801" produce identical bytes and
 * would receive identical fingerprints while being different strings. The
 * module refuses them rather than hash a substitution.
 */
export function findLoneSurrogate(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return i;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return i;
  }
  return -1;
}

export function classifyLineEndings(text: string): LineEndingStyle {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === 0x0a) {
      lf++;
    }
  }
  const styles = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  if (styles === 0) return 'none';
  if (styles > 1) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (lf > 0) return 'lf';
  return 'cr';
}

export function findInvisible(text: string): InvisibleCodePoint[] {
  const found: InvisibleCodePoint[] = [];
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const width = codePoint > 0xffff ? 2 : 1;
    if (isInvisibleFormat(codePoint)) {
      found.push({ index: i, codePoint, label: formatCodePoint(codePoint) });
    }
    i += width;
  }
  return found;
}

export function inspectText(text: string): TextReport {
  return {
    byteLength: Buffer.byteLength(text, 'utf8'),
    lineEndings: classifyLineEndings(text),
    isNfc: text.normalize('NFC') === text,
    isNfd: text.normalize('NFD') === text,
    invisible: findInvisible(text),
    loneSurrogateAt: findLoneSurrogate(text),
  };
}

/** Debugging aid only. Never call this on anything about to be hashed. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Debugging aid only. Never call this on anything about to be hashed. */
export function stripInvisible(text: string): string {
  let out = '';
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (!isInvisibleFormat(codePoint)) out += ch;
  }
  return out;
}

/** What, if anything, accounts for two strings not being equal. */
export type DifferenceCause =
  | 'lineEndings'
  | 'unicodeNormalization'
  | 'invisibleCharacters'
  | 'content';

export interface TextDifference {
  equal: boolean;
  /**
   * The transforms that had to be applied before the two strings matched.
   * Empty when they were already equal. `['content']` when no combination
   * of them makes the strings match, which means somebody really did edit
   * the text.
   */
  causes: DifferenceCause[];
}

const REPAIRS: Array<{ cause: DifferenceCause; apply: (text: string) => string }> = [
  { cause: 'lineEndings', apply: toLf },
  { cause: 'unicodeNormalization', apply: (t) => t.normalize('NFC') },
  { cause: 'invisibleCharacters', apply: stripInvisible },
];

/**
 * Explains why two renders of the same prompt are not byte-identical.
 *
 * This is the honest version of the normalise-before-hashing shortcut. The
 * ids stay different, because the token streams are different. What you get
 * instead is a name for the difference, so a reviewer staring at a version
 * diff with no visible change can read `causes: ['lineEndings']` and go fix
 * the editor setting rather than the prompt.
 */
export function explainTextDifference(a: string, b: string): TextDifference {
  if (a === b) return { equal: true, causes: [] };
  let left = a;
  let right = b;
  const causes: DifferenceCause[] = [];
  for (const repair of REPAIRS) {
    const nextLeft = repair.apply(left);
    const nextRight = repair.apply(right);
    if (nextLeft !== left || nextRight !== right) causes.push(repair.cause);
    left = nextLeft;
    right = nextRight;
    if (left === right) return { equal: false, causes };
  }
  return { equal: false, causes: ['content'] };
}
