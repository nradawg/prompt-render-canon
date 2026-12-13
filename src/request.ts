/**
 * Prefix fingerprints for a whole provider request.
 *
 * `render` covers one templated string. What actually reaches a provider
 * is a request: tool definitions, a system prompt, and a list of messages.
 * A prefix cache matches that request from the front, in that order, and
 * stops at the first block that differs. Everything after the first
 * difference is paid for again, however small the difference was.
 *
 * So one id for the whole request answers the wrong question. Two turns of
 * the same conversation are SUPPOSED to differ, at the end. What you need
 * to know is how far the shared prefix runs, and when it runs short, which
 * block ended it and why.
 *
 * This file takes the shapes people already have, an Anthropic Messages
 * request or an OpenAI chat completions request, and gives every block a
 * cumulative id. Structure is canonicalised and text is not, exactly as in
 * render.ts: a tool schema rebuilt in a different key order keeps its id,
 * and a system prompt saved with CRLF does not.
 */

import {
  assertCanonical,
  canonicalJson,
  canonicalKeys,
  digest,
  PromptCanonError,
  type CanonicalValue,
} from './canonical.js';
import { explainTextDifference, type DifferenceCause } from './text.js';

export type RequestSegmentKind = 'tools' | 'system' | 'messages';

export interface RequestSegment {
  /** Where the block sits in the request, written as `messages[3]`. */
  readonly path: string;
  readonly kind: RequestSegmentKind;
  /** Digest of this block alone, keys in canonical order. */
  readonly segmentId: string;
  /** Digest of the model and every block up to and including this one. */
  readonly prefixId: string;
  /**
   * Digest of the block as `JSON.stringify` writes it, key order included.
   * Two blocks with one `segmentId` and two `asWrittenId`s hold the same
   * data and go over the wire as different bytes.
   */
  readonly asWrittenId: string;
  /** True when the block, or a content block inside it, sets `cache_control`. */
  readonly cacheBreakpoint: boolean;
  readonly value: CanonicalValue;
}

export interface RequestFingerprint {
  /** The `model` field, or null. A cache is never shared between models. */
  readonly model: string | null;
  /** Blocks in the order a prefix cache reads them: tools, system, messages. */
  readonly segments: readonly RequestSegment[];
  /** The `prefixId` of the last block: the whole cacheable prefix. */
  readonly prefixId: string;
  /** Every top-level field that is not model, tools, system or messages. */
  readonly params: Readonly<Record<string, CanonicalValue>>;
  readonly paramsId: string;
  /** Digest of prefix and params together: this exact request. */
  readonly requestId: string;
  /**
   * The request as JSON with keys in code point order. Send this body and
   * the bytes no longer depend on the order the request was assembled in.
   */
  readonly canonicalBody: string;
}

const PREFIX_FIELDS = new Set(['model', 'tools', 'system', 'messages']);

function isRecord(value: unknown): value is Record<string, CanonicalValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasCacheControl(value: CanonicalValue): boolean {
  if (!isRecord(value)) return false;
  const own = value['cache_control'];
  if (own !== undefined && own !== null) return true;
  const content = value['content'];
  return Array.isArray(content) && content.some((block) => hasCacheControl(block));
}

function blocksOf(
  request: Record<string, CanonicalValue>,
  field: 'tools' | 'messages',
): CanonicalValue[] {
  const value = request[field];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PromptCanonError(
      `The request field ${field} is not an array. A prefix cache reads ${field} one entry at a time, so there is no way to say where a shared prefix ends inside anything else. Pass an array, or leave the field out.`,
      'unsupportedValue',
      `request.${field}`,
    );
  }
  return value;
}

/**
 * Fingerprints an Anthropic Messages request or an OpenAI chat completions
 * request, block by block.
 *
 * The order is tools, then system, then messages, which is the order
 * Anthropic documents for its cache hierarchy. OpenAI does not document
 * where tools sit in the prompt it builds, so putting them first is the
 * conservative reading: a changed tool is reported as ending the prefix
 * for everything after it.
 */
export function fingerprintRequest(request: unknown): RequestFingerprint {
  if (!isRecord(request)) {
    throw new PromptCanonError(
      'The request is not an object. Pass the same body you would hand to the provider SDK: an object with messages, and optionally model, system and tools.',
      'unsupportedValue',
      'request',
    );
  }
  assertCanonical(request, 'request');

  const model = typeof request['model'] === 'string' ? request['model'] : null;

  const blocks: Array<{ path: string; kind: RequestSegmentKind; value: CanonicalValue }> = [];
  blocksOf(request, 'tools').forEach((value, i) => {
    blocks.push({ path: `tools[${i}]`, kind: 'tools', value });
  });
  const system = request['system'];
  if (Array.isArray(system)) {
    system.forEach((value, i) => {
      blocks.push({ path: `system[${i}]`, kind: 'system', value });
    });
  } else if (system !== undefined && system !== null) {
    blocks.push({ path: 'system', kind: 'system', value: system });
  }
  blocksOf(request, 'messages').forEach((value, i) => {
    blocks.push({ path: `messages[${i}]`, kind: 'messages', value });
  });

  // The model seeds the chain, so the same blocks under two models never
  // share a prefix id. Each link digests the previous link rather than the
  // blocks so far, which keeps the chain linear in the size of the request.
  let previous = digest('prefix', { model });
  const segments: RequestSegment[] = blocks.map((block) => {
    const segmentId = digest('segment', block.value);
    previous = digest('prefix', { previous, kind: block.kind, segment: segmentId });
    return Object.freeze({
      path: block.path,
      kind: block.kind,
      segmentId,
      prefixId: previous,
      asWrittenId: digest('as-written', JSON.stringify(block.value)),
      cacheBreakpoint: hasCacheControl(block.value),
      value: block.value,
    });
  });

  // Object.fromEntries defines each key rather than assigning it, so a
  // body parsed from JSON with a `__proto__` field keeps that field.
  const params: Record<string, CanonicalValue> = Object.fromEntries(
    canonicalKeys(request)
      .filter((key) => !PREFIX_FIELDS.has(key))
      .map((key) => [key, request[key] as CanonicalValue]),
  );
  const paramsId = digest('params', params);

  return Object.freeze({
    model,
    segments: Object.freeze(segments),
    prefixId: previous,
    params: Object.freeze(params),
    paramsId,
    requestId: digest('request', { prefix: previous, params: paramsId }),
    canonicalBody: canonicalJson(request),
  });
}

export interface RequestComparison {
  /**
   * `identical`: every block matches. `extends`: the later request is the
   * earlier one plus more blocks, which is what the next turn of a
   * conversation should be. `truncates`: the reverse. `diverges`: a block
   * the two share a position for is different, so the cache stops there.
   */
  relation: 'identical' | 'extends' | 'truncates' | 'diverges';
  modelChanged: boolean;
  /** How many leading blocks the two requests share. */
  sharedSegments: number;
  /** The first block that differs, as `tools[2]` or `messages[4].content[1]`. */
  divergesAt: string | null;
  /**
   * Why that block differs. `['lineEndings']` means nobody edited the
   * prompt; `['content']` means somebody did. Empty unless diverging.
   */
  causes: DifferenceCause[];
  /**
   * The last shared block that sets `cache_control`: the furthest point an
   * explicit Anthropic cache breakpoint can still be read back from.
   */
  lastSharedBreakpoint: string | null;
  /**
   * Shared blocks holding the same data in a different key order. Their
   * ids agree and their serialised bytes do not.
   */
  keyOrderOnly: string[];
  /** Top-level fields outside the prefix whose values differ. */
  changedParams: string[];
}

const CAUSE_ORDER: readonly DifferenceCause[] = [
  'lineEndings',
  'unicodeNormalization',
  'invisibleCharacters',
];

/** Blanks every string value, collecting the originals in canonical order. */
function skeleton(value: CanonicalValue, strings: string[]): CanonicalValue {
  if (typeof value === 'string') {
    strings.push(value);
    return '';
  }
  if (Array.isArray(value)) return value.map((item) => skeleton(item, strings));
  if (isRecord(value)) {
    return Object.fromEntries(
      canonicalKeys(value).map((key) => [key, skeleton(value[key] as CanonicalValue, strings)]),
    );
  }
  return value;
}

/**
 * Names the cause when two blocks have the same shape and differ only
 * inside their strings, and says `content` otherwise.
 */
function explainBlockDifference(a: CanonicalValue, b: CanonicalValue): DifferenceCause[] {
  const left: string[] = [];
  const right: string[] = [];
  if (canonicalJson(skeleton(a, left)) !== canonicalJson(skeleton(b, right))) return ['content'];
  const found = new Set<DifferenceCause>();
  for (let i = 0; i < left.length; i++) {
    for (const cause of explainTextDifference(left[i] ?? '', right[i] ?? '').causes) {
      if (cause === 'content') return ['content'];
      found.add(cause);
    }
  }
  return CAUSE_ORDER.filter((cause) => found.has(cause));
}

/** Narrows `messages[4]` to `messages[4].content[1]` when both sides allow it. */
function refinePath(before: RequestSegment, after: RequestSegment): string {
  if (before.path !== after.path || !isRecord(before.value) || !isRecord(after.value)) {
    return after.path;
  }
  const left = before.value['content'];
  const right = after.value['content'];
  if (!Array.isArray(left) || !Array.isArray(right)) return after.path;
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (canonicalJson(left[i] as CanonicalValue) !== canonicalJson(right[i] as CanonicalValue)) {
      return `${after.path}.content[${i}]`;
    }
  }
  return left.length === right.length ? after.path : `${after.path}.content[${shared}]`;
}

/**
 * Says how far two requests share a cacheable prefix, and what ended it.
 *
 * Pass the request you sent last and the one you are about to send. The
 * healthy answer for a conversation is `extends`. `diverges` at
 * `tools[0]` with `causes: ['content']` is a tool description somebody
 * edited; `diverges` at `system` with `causes: ['lineEndings']` is a file
 * somebody saved on a different machine.
 */
export function compareRequests(
  before: RequestFingerprint,
  after: RequestFingerprint,
): RequestComparison {
  const modelChanged = before.model !== after.model;
  const overlap = Math.min(before.segments.length, after.segments.length);

  let shared = 0;
  while (
    shared < overlap &&
    before.segments[shared]?.prefixId === after.segments[shared]?.prefixId
  ) {
    shared++;
  }

  let relation: RequestComparison['relation'];
  let divergesAt: string | null = null;
  let causes: DifferenceCause[] = [];
  if (modelChanged) {
    relation = 'diverges';
    divergesAt = 'model';
    causes = ['content'];
  } else if (shared < overlap) {
    const left = before.segments[shared] as RequestSegment;
    const right = after.segments[shared] as RequestSegment;
    relation = 'diverges';
    divergesAt = refinePath(left, right);
    causes = left.kind === right.kind ? explainBlockDifference(left.value, right.value) : ['content'];
  } else if (before.segments.length === after.segments.length) {
    relation = 'identical';
  } else {
    relation = before.segments.length < after.segments.length ? 'extends' : 'truncates';
  }

  let lastSharedBreakpoint: string | null = null;
  const keyOrderOnly: string[] = [];
  for (let i = 0; i < shared; i++) {
    const left = before.segments[i] as RequestSegment;
    const right = after.segments[i] as RequestSegment;
    if (right.cacheBreakpoint) lastSharedBreakpoint = right.path;
    if (left.asWrittenId !== right.asWrittenId) keyOrderOnly.push(right.path);
  }

  const paramKeys = new Set([...canonicalKeys(before.params), ...canonicalKeys(after.params)]);
  const changedParams = canonicalKeys(Object.fromEntries([...paramKeys].map((key) => [key, null])))
    .filter((key) => {
      const a = before.params[key];
      const b = after.params[key];
      if (a === undefined || b === undefined) return a !== b;
      return canonicalJson(a) !== canonicalJson(b);
    });

  return {
    relation,
    modelChanged,
    sharedSegments: shared,
    divergesAt,
    causes,
    lastSharedBreakpoint,
    keyOrderOnly,
    changedParams,
  };
}
