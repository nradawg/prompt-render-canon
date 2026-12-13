/**
 * The command line: JSON files in, JSON out, and an exit code CI can gate on.
 *
 * `run` takes its arguments and its I/O as parameters and returns the exit
 * code, so the tests drive exactly the code the binary runs. bin.ts is the
 * only file that touches the real process.
 */

import { readFileSync } from 'node:fs';
import { PromptCanonError } from './canonical.js';
import { compareRequests, fingerprintRequest, type RequestFingerprint } from './request.js';

export interface CliIo {
  /** Returns the contents of a file. `-` means standard input. */
  read(path: string): string;
  out(text: string): void;
  err(text: string): void;
}

const USAGE = `Usage:
  prompt-render-canon fingerprint <request.json>
      Print the prefix id of every block in a provider request.
  prompt-render-canon compare <before.json> <after.json>
      Print how far two requests share a cacheable prefix.
      Exits 1 when the relation is "diverges" or "truncates".
  prompt-render-canon canonical <request.json>
      Print the request body with keys in canonical order.

A request is the JSON body of an Anthropic Messages call or an OpenAI chat
completions call. Pass - to read it from standard input.
Exit codes: 0 ok, 1 the prefix was not preserved, 2 the input was refused.`;

const defaultIo: CliIo = {
  read: (path) => readFileSync(path === '-' ? 0 : path, 'utf8'),
  out: (text) => process.stdout.write(text + '\n'),
  err: (text) => process.stderr.write(text + '\n'),
};

class InputError extends Error {}

function load(path: string, io: CliIo): RequestFingerprint {
  let text: string;
  try {
    text = io.read(path);
  } catch (error) {
    throw new InputError(`Could not read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new InputError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  try {
    return fingerprintRequest(parsed);
  } catch (error) {
    if (error instanceof PromptCanonError) {
      throw new InputError(`${path} was refused (${error.code}): ${error.message}`);
    }
    throw error;
  }
}

function summary(fingerprint: RequestFingerprint): unknown {
  return {
    model: fingerprint.model,
    requestId: fingerprint.requestId,
    prefixId: fingerprint.prefixId,
    paramsId: fingerprint.paramsId,
    segments: fingerprint.segments.map((segment) => ({
      path: segment.path,
      kind: segment.kind,
      prefixId: segment.prefixId,
      segmentId: segment.segmentId,
      cacheBreakpoint: segment.cacheBreakpoint,
    })),
  };
}

export function run(argv: readonly string[], io: CliIo = defaultIo): number {
  const [command, first, second, ...rest] = argv;
  try {
    if (command === 'fingerprint' && first !== undefined && second === undefined) {
      io.out(JSON.stringify(summary(load(first, io)), null, 2));
      return 0;
    }
    if (command === 'canonical' && first !== undefined && second === undefined) {
      io.out(load(first, io).canonicalBody);
      return 0;
    }
    if (command === 'compare' && first !== undefined && second !== undefined && rest.length === 0) {
      const result = compareRequests(load(first, io), load(second, io));
      io.out(JSON.stringify(result, null, 2));
      return result.relation === 'diverges' || result.relation === 'truncates' ? 1 : 0;
    }
  } catch (error) {
    if (error instanceof InputError) {
      io.err(error.message);
      return 2;
    }
    throw error;
  }
  if (command === '--help' || command === '-h') {
    io.out(USAGE);
    return 0;
  }
  io.err(USAGE);
  return 2;
}
