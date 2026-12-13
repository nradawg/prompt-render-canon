/**
 * Rendering, and the two identifiers that come out of it.
 *
 * A single id over the rendered string answers two questions at once and
 * gets both wrong. As a VERSION key it is too loose: `{{a}}{{b}}` with
 * `{ a: "xy", b: "z" }` and with `{ a: "x", b: "yz" }` renders the same
 * characters, so one id covers two payloads. As a CACHE key it is too
 * strict once you widen it: add a payload field no placeholder reads and
 * the id moves although the model receives identical bytes.
 *
 * So there are two. `renderId` digests exactly the bytes sent, because
 * that is what a prefix cache matches on. `promptId` digests the template
 * identity together with the bindings the template actually reads, each
 * framed separately, because that is what a version record is about.
 * Neither digests normalised text: see text.ts for why.
 */

import {
  assertCanonical,
  canonicalJson,
  canonicalKeys,
  canonicalNumber,
  digest,
  PromptCanonError,
  type CanonicalValue,
} from './canonical.js';
import {
  classifyLineEndings,
  compareCodePoints,
  explainTextDifference,
  findInvisible,
  findLoneSurrogate,
  formatCodePoint,
  inspectText,
  type DifferenceCause,
  type TextReport,
} from './text.js';

type Segment = { kind: 'text'; text: string } | { kind: 'variable'; name: string; at: number };

export interface TemplateInput {
  /** Stable human identifier, for example `support.refund-reply`. */
  id: string;
  /** Version label. Any string; it is compared, never parsed. */
  version: string;
  /** The template body, with `{{name}}` placeholders. */
  source: string;
  /**
   * What to do when the source mixes CRLF and LF.
   *
   * Rejecting is the default because a template is an authored artefact
   * under your control, and mixed endings in one are almost always an
   * editor or a merge rather than an intention. They are not harmless:
   * they change the token count, so they change the cost and the id, and
   * the reviewer looking at the diff sees nothing.
   */
  mixedLineEndings?: 'reject' | 'allow';
}

export interface Template {
  readonly id: string;
  readonly version: string;
  readonly source: string;
  /** Placeholder names, deduplicated, in code point order. */
  readonly variables: readonly string[];
  /** Digest of id, version and source together. */
  readonly fingerprint: string;
  readonly segments: readonly Segment[];
}

export interface RenderResult {
  /** Exactly the characters to send. Never normalised. */
  readonly text: string;
  /** Digest of the rendered bytes. The correct prefix cache key. */
  readonly renderId: string;
  /** Digest of template identity plus the bindings it reads. */
  readonly promptId: string;
  readonly templateId: string;
  readonly version: string;
  readonly templateFingerprint: string;
  /** Names the template read, in code point order. */
  readonly usedVariables: readonly string[];
  /** Payload keys no placeholder referenced. Reported, not an error. */
  readonly unusedVariables: readonly string[];
  /** The subset of the payload that reached the output. */
  readonly bindings: Readonly<Record<string, CanonicalValue>>;
  readonly report: TextReport;
}

const NAME_LIMIT = 12;

function listNames(names: readonly string[]): string {
  if (names.length === 0) return 'the payload is empty';
  const shown = names.slice(0, NAME_LIMIT).join(', ');
  return names.length > NAME_LIMIT
    ? `${shown} and ${names.length - NAME_LIMIT} more`
    : shown;
}

/**
 * Placeholder names are matched, so any character that can make two names
 * look alike is a source of silent misses. Whitespace, braces, control
 * characters and zero-width format characters are all refused by name and
 * by code point, because "variable not found" on a name that is visibly
 * present in both files is an hour nobody gets back.
 */
function assertUsableName(name: string, where: string): void {
  if (name.length === 0) {
    throw new PromptCanonError(
      `${where} is empty. A placeholder has to name a variable, and an empty name cannot be matched against anything. Write {{name}}, or if you meant two literal braces write {{{{ to escape them.`,
      'badTemplate',
    );
  }
  const surrogate = findLoneSurrogate(name);
  if (surrogate !== -1) {
    throw new PromptCanonError(
      `${where} contains the unpaired surrogate ${formatCodePoint(name.charCodeAt(surrogate))} at index ${surrogate}. UTF-8 cannot encode it, so the name has no stable byte form to match on. Remove it, or replace it with the character that was intended.`,
      'loneSurrogate',
    );
  }
  const invisible = findInvisible(name)[0];
  if (invisible !== undefined) {
    throw new PromptCanonError(
      `${where} contains ${invisible.label} at index ${invisible.index}, which has no visual width. A name carrying one is indistinguishable on screen from the same name without it, so a lookup will miss and the diff will look identical. Delete the character.`,
      'ambiguousName',
    );
  }
  for (const character of name) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (character === '{' || character === '}') {
      throw new PromptCanonError(
        `${where} contains a brace. Braces inside a placeholder make the parse ambiguous: {{{a}}} could be a literal brace around {{a}} or a name of {a}. Remove it, and write {{{{ if you need a literal pair of opening braces.`,
        'badTemplate',
      );
    }
    if (/\s/u.test(character)) {
      throw new PromptCanonError(
        `${where} contains the whitespace character ${formatCodePoint(codePoint)}. Only spaces and tabs directly inside the braces are ignored; whitespace within the name itself is refused because a non-breaking space and an ordinary space are different keys that look the same. Remove it.`,
        'ambiguousName',
      );
    }
    if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      throw new PromptCanonError(
        `${where} contains the control character ${formatCodePoint(codePoint)}. Control characters do not display, so the name cannot be read or compared by eye. Remove it.`,
        'ambiguousName',
      );
    }
  }
}

/**
 * Two names that differ only in Unicode normalization form are the one
 * case this module refuses outright rather than choosing between. `café`
 * composed and `café` decomposed are different keys and identical on
 * screen. Normalising them together would be the very collapse this
 * library exists to avoid, and picking one arbitrarily would make the
 * other silently unreachable.
 */
function assertNoNormalizationTwins(names: readonly string[], subject: string): void {
  const byNfc = new Map<string, string>();
  for (const name of names) {
    const key = name.normalize('NFC');
    const existing = byNfc.get(key);
    if (existing !== undefined && existing !== name) {
      throw new PromptCanonError(
        `${subject} contains two names that are different sequences of code points but the same text once normalised: ${JSON.stringify(existing)} and ${JSON.stringify(name)}. One is composed and one is decomposed. This module does not normalise, because NFC and NFD tokenise to different token counts and folding them together would give two genuinely different prompts one id. Pick one form and use it in both the template and the payload.`,
        'ambiguousName',
      );
    }
    byNfc.set(key, name);
  }
}

function trimSpacesAndTabs(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text.charAt(start) === ' ' || text.charAt(start) === '\t')) start++;
  while (end > start && (text.charAt(end - 1) === ' ' || text.charAt(end - 1) === '\t')) end--;
  return text.slice(start, end);
}

/**
 * `{{` is the only special sequence, and `{{{{` escapes it.
 *
 * Closing braces are never special. The symmetric rule, where `}}}}`
 * collapses to `}}`, would rewrite innocent text that happens to end four
 * braces deep, and a template engine that quietly edits literal text is a
 * template engine you cannot trust with a prompt.
 */
function parse(source: string): Segment[] {
  const segments: Segment[] = [];
  let literal = '';
  let i = 0;
  const flush = (): void => {
    if (literal.length > 0) {
      segments.push({ kind: 'text', text: literal });
      literal = '';
    }
  };
  while (i < source.length) {
    const open = source.indexOf('{{', i);
    if (open === -1) {
      literal += source.slice(i);
      break;
    }
    literal += source.slice(i, open);
    if (source.startsWith('{{{{', open)) {
      literal += '{{';
      i = open + 4;
      continue;
    }
    const close = source.indexOf('}}', open + 2);
    if (close === -1) {
      throw new PromptCanonError(
        `The placeholder opened at index ${open} of the template is never closed. Everything after it would be rendered as literal text, which silently drops a variable the prompt was written to include. Add the closing }}, or write {{{{ if you meant two literal opening braces.`,
        'badTemplate',
      );
    }
    const name = trimSpacesAndTabs(source.slice(open + 2, close));
    assertUsableName(name, `The placeholder at index ${open} of the template`);
    flush();
    segments.push({ kind: 'variable', name, at: open });
    i = close + 2;
  }
  flush();
  return segments;
}

/**
 * Parses and validates a template once, so that every later render is a
 * substitution rather than a re-parse that could fail on the hot path.
 */
export function defineTemplate(input: TemplateInput): Template {
  for (const [field, value] of [
    ['id', input.id],
    ['version', input.version],
    ['source', input.source],
  ] as const) {
    const at = findLoneSurrogate(value);
    if (at !== -1) {
      throw new PromptCanonError(
        `The template ${field} contains the unpaired surrogate ${formatCodePoint(value.charCodeAt(at))} at index ${at}. UTF-8 cannot encode it, so the bytes that get hashed are not the string that was written and two different templates could hash alike. Remove it, or replace it with the character that was intended.`,
        'loneSurrogate',
      );
    }
  }
  if (input.id.length === 0) {
    throw new PromptCanonError(
      'The template id is empty. The id is part of the prompt fingerprint and part of every version record, so an empty one makes two unrelated templates with the same body indistinguishable. Give it a stable name such as "support.refund-reply".',
      'badTemplate',
    );
  }
  if (input.version.length === 0) {
    throw new PromptCanonError(
      'The template version is empty. The version is what a version record compares, so an empty one means an edit to the body cannot be told apart from a different template. Give it a label such as "3" or "2026-08-01".',
      'badTemplate',
    );
  }

  const style = classifyLineEndings(input.source);
  if (style === 'mixed' && input.mixedLineEndings !== 'allow') {
    throw new PromptCanonError(
      'The template source mixes CRLF and LF line endings. CRLF and LF tokenise differently, so the mixture changes the token count and the fingerprint while looking identical in every editor and every diff, and a reviewer cannot see which lines moved. Pick one ending for the whole file, or pass mixedLineEndings: "allow" if the mixture is deliberate.',
      'badTemplate',
    );
  }

  const segments = parse(input.source);
  const names = new Set<string>();
  for (const segment of segments) {
    if (segment.kind === 'variable') names.add(segment.name);
  }
  const variables = [...names].sort(compareCodePoints);
  assertNoNormalizationTwins(variables, 'The template');

  return Object.freeze({
    id: input.id,
    version: input.version,
    source: input.source,
    variables: Object.freeze(variables),
    fingerprint: digest('template', {
      id: input.id,
      version: input.version,
      source: input.source,
    }),
    segments: Object.freeze(segments),
  });
}

/**
 * How a value reads inside the prompt.
 *
 * Objects and arrays go through the canonical serialiser rather than
 * `JSON.stringify`, which is the point of the whole module: with
 * `JSON.stringify` the text of the prompt depends on the order the payload
 * object was built in, and on V8 putting integer-like keys first.
 */
function toText(value: CanonicalValue): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
      return canonicalNumber(value);
    case 'boolean':
      return value ? 'true' : 'false';
    default:
      return canonicalJson(value);
  }
}

export interface RenderOptions {
  /**
   * Reject a variable value whose text mixes CRLF and LF.
   *
   * Off by default, because values often carry text somebody pasted and
   * the mixture there is a fact about the input rather than a mistake in
   * the prompt. Turn it on when the values are authored alongside the
   * template.
   */
  mixedLineEndingsInValues?: 'reject' | 'allow';
}

export function render(
  template: Template,
  payload: Record<string, unknown>,
  options: RenderOptions = {},
): RenderResult {
  assertCanonical(payload);

  const payloadKeys = canonicalKeys(payload);
  for (const key of payloadKeys) {
    assertUsableName(key, `The payload key ${JSON.stringify(key)}`);
  }
  assertNoNormalizationTwins(payloadKeys, 'The payload');

  const bindings: Record<string, CanonicalValue> = {};
  const pieces: string[] = [];

  for (const segment of template.segments) {
    if (segment.kind === 'text') {
      pieces.push(segment.text);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(payload, segment.name)) {
      throw new PromptCanonError(
        missingMessage(segment, payloadKeys),
        'missingVariable',
      );
    }
    const value = payload[segment.name] as CanonicalValue;
    const text = toText(value);
    if (
      options.mixedLineEndingsInValues === 'reject' &&
      classifyLineEndings(text) === 'mixed'
    ) {
      throw new PromptCanonError(
        `The value of ${JSON.stringify(segment.name)} mixes CRLF and LF line endings. The two tokenise differently, so the mixture changes the token count and the render id while being invisible on screen. Convert the value to one ending before rendering, or drop mixedLineEndingsInValues if the input is out of your control.`,
        'badTemplate',
      );
    }
    // Defined, not assigned. `bindings['__proto__'] = value` would run the
    // inherited setter and store nothing, so a payload parsed from JSON
    // with that key would drop out of the prompt id.
    Object.defineProperty(bindings, segment.name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    pieces.push(text);
  }

  // Single pass on purpose. A value containing `{{admin}}` is data, not
  // template, and rescanning the output would let payload content reach
  // variables the template never named.
  const text = pieces.join('');
  const used = [...template.variables];
  const unused = payloadKeys.filter((key) => !used.includes(key));

  return Object.freeze({
    text,
    renderId: renderIdOf(text),
    // Only the bindings the template read take part. An unused payload
    // field cannot change the bytes the model sees, so letting it change
    // the version id would fill the history with edits nobody made.
    promptId: digest('prompt', { template: template.fingerprint, bindings }),
    templateId: template.id,
    version: template.version,
    templateFingerprint: template.fingerprint,
    usedVariables: Object.freeze(used),
    unusedVariables: Object.freeze(unused),
    bindings: Object.freeze(bindings),
    report: inspectText(text),
  });
}

function missingMessage(
  segment: { name: string; at: number },
  payloadKeys: readonly string[],
): string {
  const twin = payloadKeys.find(
    (key) => key !== segment.name && key.normalize('NFC') === segment.name.normalize('NFC'),
  );
  if (twin !== undefined) {
    return `The template reads ${JSON.stringify(segment.name)} at index ${segment.at} and the payload has ${JSON.stringify(twin)}. Those two render identically but are different sequences of code points: one is composed and one is decomposed. This module will not normalise them together, because NFC and NFD tokenise to different token counts and folding them would give two different prompts one id. Convert the payload key to the same form the template uses.`;
  }
  return `The template reads the variable ${JSON.stringify(segment.name)} at index ${segment.at} and the payload does not have that key. Rendering it as an empty string would produce a prompt with a hole in it that still gets a valid id and still reaches the model. Supply the value, or pass an empty string if the absence is intentional. The payload has: ${listNames(payloadKeys)}.`;
}

/**
 * The digest of a rendered prompt, from the text alone.
 *
 * Use it to key a prefix cache when you already hold the string. It is a
 * digest of the exact bytes, so text differing only in line endings or in
 * normalization form gets a different id, which is correct: those are
 * different token streams and the provider will price and complete them
 * differently.
 */
export function renderIdOf(text: string): string {
  const at = findLoneSurrogate(text);
  if (at !== -1) {
    throw new PromptCanonError(
      `The text contains the unpaired surrogate ${formatCodePoint(text.charCodeAt(at))} at index ${at}. UTF-8 cannot encode it, so Node substitutes U+FFFD and every distinct unpaired surrogate would hash to the same value. Remove it, or replace it with the character that was intended.`,
      'loneSurrogate',
    );
  }
  return digest('render', text);
}

export interface PromptComparison {
  /** The provider would receive identical bytes. */
  identicalRender: boolean;
  /** The same template version bound to the same values. */
  identicalPrompt: boolean;
  templateChanged: boolean;
  versionChanged: boolean;
  /** Variables present in both, bound to different values. */
  changedVariables: string[];
  addedVariables: string[];
  removedVariables: string[];
  /**
   * Why the rendered text differs, when it does. `['lineEndings']` on a
   * diff nobody made means an editor changed the file, not the prompt.
   */
  renderCauses: DifferenceCause[];
}

/**
 * Explains the difference between two renders without collapsing it.
 *
 * The comparison of values is on the canonical encoding, so a payload
 * rebuilt in a different order reports no change, while a value that
 * differs only by a zero-width character reports as changed and says so.
 */
export function comparePrompts(before: RenderResult, after: RenderResult): PromptComparison {
  const beforeKeys = canonicalKeys(before.bindings);
  const afterKeys = canonicalKeys(after.bindings);
  const beforeSet = new Set(beforeKeys);
  const afterSet = new Set(afterKeys);

  const changed: string[] = [];
  for (const key of beforeKeys) {
    if (!afterSet.has(key)) continue;
    const a = canonicalJson(before.bindings[key] as CanonicalValue);
    const b = canonicalJson(after.bindings[key] as CanonicalValue);
    if (a !== b) changed.push(key);
  }

  const difference = explainTextDifference(before.text, after.text);

  return {
    identicalRender: before.renderId === after.renderId,
    identicalPrompt: before.promptId === after.promptId,
    templateChanged: before.templateFingerprint !== after.templateFingerprint,
    versionChanged: before.version !== after.version,
    changedVariables: changed,
    addedVariables: afterKeys.filter((key) => !beforeSet.has(key)),
    removedVariables: beforeKeys.filter((key) => !afterSet.has(key)),
    renderCauses: difference.causes,
  };
}
