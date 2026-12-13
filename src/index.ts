/**
 * prompt-render-canon: one prompt, one id, and no id shared by two
 * prompts.
 *
 * The obvious fingerprint is a hash of the rendered string, and the
 * obvious render drops object variables in with `JSON.stringify`. That
 * pair fails in both directions at once.
 *
 * IT SPLITS ONE PROMPT INTO SEVERAL IDS. V8 enumerates integer-like own
 * keys first, in ascending numeric order, and only then the string keys in
 * insertion order. A payload authored `{ "10": ..., "2": ... }` renders in the
 * order `2, 10`, and two payloads with identical entries built by
 * different code paths render as different strings. The prefix cache never
 * hits, and the version history shows an edit nobody made.
 *
 * THE REFLEX FIX MERGES TWO PROMPTS INTO ONE ID, WHICH IS WORSE. Lowercase
 * and collapse whitespace before hashing and "a\r\nb" meets "a\nb", NFC
 * meets NFD. Those are different token streams with different token counts
 * and different completions, and now they share one cache entry and one
 * version record, with nothing left in the data to show that they ever
 * differed.
 *
 * So: canonicalise the STRUCTURE and never the TEXT. Keys sort by Unicode
 * code point, so insertion order and V8's integer rule stop mattering.
 * Bytes are passed through exactly as written, so CRLF keeps the id it
 * earned. Anything genuinely ambiguous is refused rather than guessed at:
 * `undefined` (which `JSON.stringify` deletes), `NaN` (which it writes as
 * `null`), unpaired surrogates (which UTF-8 cannot encode), and two
 * variable names that differ only by normalization form or by a zero-width
 * character.
 *
 * Two identifiers come out, because one cannot answer both questions:
 *
 *     renderId  digest of the exact rendered bytes; the prefix cache key
 *     promptId  digest of template identity plus the bindings it reads;
 *               the version record key
 *
 * And when two renders differ with nothing visible to show for it,
 * `comparePrompts` names the cause instead of hiding it:
 *
 *     comparePrompts(before, after).renderCauses  // ['lineEndings']
 */

export {
  assertCanonical,
  canonicalJson,
  canonicalKeys,
  canonicalNumber,
  digest,
  encodeCanonical,
  PromptCanonError,
  type CanonError,
  type CanonicalValue,
} from './canonical.js';

export {
  classifyLineEndings,
  compareCodePoints,
  explainTextDifference,
  findInvisible,
  findLoneSurrogate,
  formatCodePoint,
  inspectText,
  isInvisibleFormat,
  stripInvisible,
  toLf,
  type DifferenceCause,
  type InvisibleCodePoint,
  type LineEndingStyle,
  type TextDifference,
  type TextReport,
} from './text.js';

export {
  comparePrompts,
  defineTemplate,
  render,
  renderIdOf,
  type PromptComparison,
  type RenderOptions,
  type RenderResult,
  type Template,
  type TemplateInput,
} from './render.js';

export {
  compareRequests,
  fingerprintRequest,
  type RequestComparison,
  type RequestFingerprint,
  type RequestSegment,
  type RequestSegmentKind,
} from './request.js';
