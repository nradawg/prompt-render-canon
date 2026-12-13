import { describe, expect, it } from 'vitest';
import { run, type CliIo } from '../src/cli.js';

const base = {
  model: 'claude-test',
  max_tokens: 1024,
  system: 'You are a support agent.\nBe brief.',
  messages: [{ role: 'user', content: 'Where is my order?' }],
};

const harness = (files: Record<string, unknown>) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    read: (path) => {
      const file = files[path];
      if (file === undefined) throw new Error('no such file');
      return typeof file === 'string' ? file : JSON.stringify(file);
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  return { io, out, err };
};

describe('the command line', () => {
  it('prints one prefix id per block', () => {
    const { io, out } = harness({ 'a.json': base });
    expect(run(['fingerprint', 'a.json'], io)).toBe(0);
    const printed = JSON.parse(out[0] ?? '') as { model: string; segments: { path: string }[] };
    expect(printed.model).toBe('claude-test');
    expect(printed.segments.map((s) => s.path)).toEqual(['system', 'messages[0]']);
  });

  it('exits 0 when the second request extends the first', () => {
    const next = {
      ...base,
      messages: [...base.messages, { role: 'assistant', content: 'Checking.' }],
    };
    const { io, out } = harness({ 'a.json': base, 'b.json': next });
    expect(run(['compare', 'a.json', 'b.json'], io)).toBe(0);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({ relation: 'extends', sharedSegments: 2 });
  });

  it('exits 1 and names the block when the prefix diverges', () => {
    const crlf = { ...base, system: 'You are a support agent.\r\nBe brief.' };
    const { io, out } = harness({ 'a.json': base, 'b.json': crlf });
    expect(run(['compare', 'a.json', 'b.json'], io)).toBe(1);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({
      relation: 'diverges',
      divergesAt: 'system',
      causes: ['lineEndings'],
    });
  });

  it('exits 1 when history was dropped', () => {
    const shorter = { ...base, messages: [] };
    const { io } = harness({ 'a.json': base, 'b.json': shorter });
    expect(run(['compare', 'a.json', 'b.json'], io)).toBe(1);
  });

  it('prints a canonical body that is the same for any key order', () => {
    const { model, max_tokens, system, messages } = base;
    const { io, out } = harness({ 'a.json': base, 'b.json': { messages, system, max_tokens, model } });
    expect(run(['canonical', 'a.json'], io)).toBe(0);
    expect(run(['canonical', 'b.json'], io)).toBe(0);
    expect(out[0]).toBe(out[1]);
    expect(JSON.parse(out[0] ?? '')).toEqual(base);
  });

  it('exits 2 on a file that is not JSON, and says which file', () => {
    const { io, err } = harness({ 'a.json': '{"messages": [' });
    expect(run(['fingerprint', 'a.json'], io)).toBe(2);
    expect(err[0]).toContain('a.json is not valid JSON');
  });

  it('exits 2 on a missing file', () => {
    const { io, err } = harness({});
    expect(run(['fingerprint', 'gone.json'], io)).toBe(2);
    expect(err[0]).toContain('Could not read gone.json');
  });

  it('exits 2 on a refused request and passes the reason through', () => {
    const { io, err } = harness({ 'a.json': { messages: 'hi' } });
    expect(run(['fingerprint', 'a.json'], io)).toBe(2);
    expect(err[0]).toContain('a.json was refused (unsupportedValue)');
  });

  it('prints usage and exits 2 on anything it does not recognise', () => {
    const { io, err } = harness({});
    expect(run([], io)).toBe(2);
    expect(run(['compare', 'only-one.json'], io)).toBe(2);
    expect(err[0]).toContain('Usage:');
    expect(err).toHaveLength(2);
  });

  it('prints usage and exits 0 on --help', () => {
    const { io, out } = harness({});
    expect(run(['--help'], io)).toBe(0);
    expect(out[0]).toContain('Usage:');
  });
});
