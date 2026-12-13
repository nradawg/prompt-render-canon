import { describe, expect, it } from 'vitest';
import { compareRequests, fingerprintRequest, PromptCanonError } from '../src/index.js';

const NFC = 'caf' + String.fromCodePoint(0x00e9);
const NFD = 'cafe' + String.fromCodePoint(0x0301);
const ZWSP = String.fromCodePoint(0x200b);

const fail = (fn: () => unknown): PromptCanonError => {
  try {
    fn();
  } catch (error) {
    return error as PromptCanonError;
  }
  throw new Error('expected a refusal');
};

const weatherTool = {
  name: 'get_weather',
  description: 'Look up the weather for a city.',
  input_schema: {
    type: 'object',
    properties: { city: { type: 'string' }, unit: { type: 'string' } },
    required: ['city'],
  },
};

const anthropic = (extra: Record<string, unknown> = {}) => ({
  model: 'claude-test',
  max_tokens: 1024,
  tools: [weatherTool],
  system: [
    { type: 'text', text: 'You are a support agent.' },
    { type: 'text', text: 'Policy:\nRefunds within 30 days.', cache_control: { type: 'ephemeral' } },
  ],
  messages: [{ role: 'user', content: 'Where is my order?' }],
  ...extra,
});

describe('fingerprintRequest on an Anthropic Messages request', () => {
  it('lists blocks in cache order: tools, system, messages', () => {
    const fp = fingerprintRequest(anthropic());
    expect(fp.segments.map((s) => s.path)).toEqual([
      'tools[0]',
      'system[0]',
      'system[1]',
      'messages[0]',
    ]);
    expect(fp.segments.map((s) => s.kind)).toEqual(['tools', 'system', 'system', 'messages']);
  });

  it('does not depend on the order the top-level fields were written in', () => {
    const { messages, system, tools, model, max_tokens } = anthropic();
    const reordered = { messages, max_tokens, system, model, tools };
    expect(fingerprintRequest(reordered).requestId).toBe(fingerprintRequest(anthropic()).requestId);
  });

  it('gives every block a different cumulative id', () => {
    const ids = fingerprintRequest(anthropic()).segments.map((s) => s.prefixId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(fingerprintRequest(anthropic()).prefixId).toBe(ids[ids.length - 1]);
  });

  it('treats a string system prompt as one block', () => {
    const fp = fingerprintRequest(anthropic({ system: 'You are a support agent.' }));
    expect(fp.segments.map((s) => s.path)).toEqual(['tools[0]', 'system', 'messages[0]']);
  });

  it('marks blocks that set cache_control, at block or content level', () => {
    const fp = fingerprintRequest(
      anthropic({
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
          },
        ],
      }),
    );
    expect(fp.segments.map((s) => s.cacheBreakpoint)).toEqual([false, false, true, true]);
  });

  it('keeps a tool schema id when its keys are rebuilt in another order', () => {
    const rebuilt = {
      input_schema: {
        required: ['city'],
        properties: { unit: { type: 'string' }, city: { type: 'string' } },
        type: 'object',
      },
      description: weatherTool.description,
      name: weatherTool.name,
    };
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ tools: [rebuilt] }));
    expect(b.prefixId).toBe(a.prefixId);
    expect(b.segments[0]?.asWrittenId).not.toBe(a.segments[0]?.asWrittenId);
    expect(b.canonicalBody).toBe(a.canonicalBody);
  });

  it('emits a canonical body that parses back to the same request', () => {
    const request = anthropic();
    const body = fingerprintRequest(request).canonicalBody;
    expect(JSON.parse(body)).toEqual(request);
    expect(body.startsWith('{"max_tokens":1024,"messages":')).toBe(true);
  });

  it('never shares a prefix id between two models', () => {
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ model: 'claude-other' }));
    expect(b.segments[0]?.segmentId).toBe(a.segments[0]?.segmentId);
    expect(b.segments[0]?.prefixId).not.toBe(a.segments[0]?.prefixId);
  });

  it('keeps sampling parameters out of the prefix and in the request id', () => {
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ temperature: 0 }));
    expect(b.prefixId).toBe(a.prefixId);
    expect(b.paramsId).not.toBe(a.paramsId);
    expect(b.requestId).not.toBe(a.requestId);
  });

  it('does not merge CRLF and LF system prompts', () => {
    const a = fingerprintRequest(anthropic({ system: 'a\nb' }));
    const b = fingerprintRequest(anthropic({ system: 'a\r\nb' }));
    expect(b.prefixId).not.toBe(a.prefixId);
  });
});

describe('fingerprintRequest on an OpenAI chat completions request', () => {
  const openai = (extra: Record<string, unknown> = {}) => ({
    model: 'gpt-test',
    tools: [
      {
        type: 'function',
        function: { name: 'get_weather', parameters: weatherTool.input_schema },
      },
    ],
    messages: [
      { role: 'system', content: 'You are a support agent.' },
      { role: 'user', content: 'Where is my order?' },
    ],
    ...extra,
  });

  it('reads the system prompt as the first message', () => {
    const fp = fingerprintRequest(openai());
    expect(fp.segments.map((s) => s.path)).toEqual(['tools[0]', 'messages[0]', 'messages[1]']);
  });

  it('reports a tool edit as ending the prefix before any message', () => {
    const edited = openai({
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
    });
    const result = compareRequests(fingerprintRequest(openai()), fingerprintRequest(edited));
    expect(result.relation).toBe('diverges');
    expect(result.divergesAt).toBe('tools[0]');
    expect(result.sharedSegments).toBe(0);
  });

  it('accepts a request with no tools and no system', () => {
    const fp = fingerprintRequest({ messages: [{ role: 'user', content: 'hi' }] });
    expect(fp.model).toBeNull();
    expect(fp.segments.map((s) => s.path)).toEqual(['messages[0]']);
  });
});

describe('compareRequests', () => {
  const turn1 = anthropic();
  const turn2 = anthropic({
    messages: [
      ...turn1.messages,
      { role: 'assistant', content: 'Let me check.' },
      { role: 'user', content: 'Thanks.' },
    ],
  });

  it('calls two equal requests identical', () => {
    const result = compareRequests(fingerprintRequest(turn1), fingerprintRequest(anthropic()));
    expect(result).toEqual({
      relation: 'identical',
      modelChanged: false,
      sharedSegments: 4,
      divergesAt: null,
      causes: [],
      lastSharedBreakpoint: 'system[1]',
      keyOrderOnly: [],
      changedParams: [],
    });
  });

  it('calls the next turn of a conversation an extension', () => {
    const result = compareRequests(fingerprintRequest(turn1), fingerprintRequest(turn2));
    expect(result.relation).toBe('extends');
    expect(result.sharedSegments).toBe(4);
    expect(result.divergesAt).toBeNull();
  });

  it('calls a shortened history a truncation', () => {
    const result = compareRequests(fingerprintRequest(turn2), fingerprintRequest(turn1));
    expect(result.relation).toBe('truncates');
  });

  it('names the block where an edited system prompt ends the prefix', () => {
    const edited = anthropic({
      system: [turn1.system[0], { ...turn1.system[1], text: 'Policy:\nRefunds within 14 days.' }],
    });
    const result = compareRequests(fingerprintRequest(turn1), fingerprintRequest(edited));
    expect(result.relation).toBe('diverges');
    expect(result.divergesAt).toBe('system[1]');
    expect(result.sharedSegments).toBe(2);
    expect(result.causes).toEqual(['content']);
    expect(result.lastSharedBreakpoint).toBeNull();
  });

  it('names line endings when that is all that changed', () => {
    const crlf = anthropic({
      system: [turn1.system[0], { ...turn1.system[1], text: 'Policy:\r\nRefunds within 30 days.' }],
    });
    const result = compareRequests(fingerprintRequest(turn1), fingerprintRequest(crlf));
    expect(result.divergesAt).toBe('system[1]');
    expect(result.causes).toEqual(['lineEndings']);
  });

  it('names normalization and invisible characters together', () => {
    const a = fingerprintRequest(anthropic({ system: `Serve ${NFC} menus.` }));
    const b = fingerprintRequest(anthropic({ system: `Serve ${NFD} me${ZWSP}nus.` }));
    expect(compareRequests(a, b).causes).toEqual(['unicodeNormalization', 'invisibleCharacters']);
  });

  it('says content when the shape of a block changed', () => {
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ tools: [{ ...weatherTool, strict: true }] }));
    const result = compareRequests(a, b);
    expect(result.divergesAt).toBe('tools[0]');
    expect(result.causes).toEqual(['content']);
  });

  it('narrows a message difference to the content block', () => {
    const message = (second: string) => ({
      role: 'user',
      content: [
        { type: 'text', text: 'Here is the document.' },
        { type: 'text', text: second },
      ],
    });
    const a = fingerprintRequest(anthropic({ messages: [message('Summarise it.')] }));
    const b = fingerprintRequest(anthropic({ messages: [message('Translate it.')] }));
    expect(compareRequests(a, b).divergesAt).toBe('messages[0].content[1]');
  });

  it('reports an inserted tool as diverging at its position', () => {
    const other = { ...weatherTool, name: 'get_time' };
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ tools: [weatherTool, other] }));
    const result = compareRequests(a, b);
    expect(result.relation).toBe('diverges');
    expect(result.divergesAt).toBe('tools[1]');
    expect(result.sharedSegments).toBe(1);
  });

  it('reports a model change as diverging before every block', () => {
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ model: 'claude-other' }));
    const result = compareRequests(a, b);
    expect(result.modelChanged).toBe(true);
    expect(result.divergesAt).toBe('model');
    expect(result.sharedSegments).toBe(0);
  });

  it('lists blocks that match in data and differ in key order', () => {
    const flipped = { content: 'Where is my order?', role: 'user' };
    const a = fingerprintRequest(anthropic());
    const b = fingerprintRequest(anthropic({ messages: [flipped] }));
    const result = compareRequests(a, b);
    expect(result.relation).toBe('identical');
    expect(result.keyOrderOnly).toEqual(['messages[0]']);
  });

  it('lists changed, added and removed parameters by name', () => {
    const a = fingerprintRequest(anthropic({ temperature: 0, top_p: 1 }));
    const b = fingerprintRequest(anthropic({ temperature: 1, tool_choice: { type: 'auto' } }));
    const result = compareRequests(a, b);
    expect(result.relation).toBe('identical');
    expect(result.changedParams).toEqual(['temperature', 'tool_choice', 'top_p']);
  });
});

describe('a request field named __proto__', () => {
  it('still reaches the params id', () => {
    const a = fingerprintRequest(JSON.parse('{"messages":[],"__proto__":{"x":1}}'));
    const b = fingerprintRequest(JSON.parse('{"messages":[],"__proto__":{"x":2}}'));
    expect(a.paramsId).not.toBe(b.paramsId);
    expect(compareRequests(a, b).changedParams).toEqual(['__proto__']);
  });
});

describe('request refusals', () => {
  it('refuses a request that is not an object', () => {
    expect(fail(() => fingerprintRequest('hello')).code).toBe('unsupportedValue');
    expect(fail(() => fingerprintRequest([])).code).toBe('unsupportedValue');
    expect(fail(() => fingerprintRequest(null)).code).toBe('unsupportedValue');
  });

  it('refuses messages that are not an array, and says where', () => {
    const error = fail(() => fingerprintRequest({ messages: 'hi' }));
    expect(error.code).toBe('unsupportedValue');
    expect(error.path).toBe('request.messages');
  });

  it('refuses an undefined field anywhere in the request, with its path', () => {
    const error = fail(() =>
      fingerprintRequest({ messages: [{ role: 'user', content: undefined }] }),
    );
    expect(error.code).toBe('unsupportedValue');
    expect(error.path).toBe('request.messages[0].content');
  });

  it('refuses an unpaired surrogate in a tool description', () => {
    const error = fail(() =>
      fingerprintRequest({ tools: [{ name: 't', description: '\ud800' }], messages: [] }),
    );
    expect(error.code).toBe('loneSurrogate');
  });
});
