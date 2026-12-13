import { describe, expect, it } from 'vitest';
import {
  comparePrompts,
  defineTemplate,
  PromptCanonError,
  render,
  renderIdOf,
} from '../src/index.js';

const NFC = 'caf' + String.fromCodePoint(0x00e9);
const NFD = 'cafe' + String.fromCodePoint(0x0301);
const ZWSP = String.fromCodePoint(0x200b);
const NBSP = String.fromCodePoint(0x00a0);

const template = (source: string, version = '1') =>
  defineTemplate({ id: 'test.template', version, source });

const fail = (fn: () => unknown): PromptCanonError => {
  try {
    fn();
  } catch (error) {
    return error as PromptCanonError;
  }
  throw new Error('expected a refusal');
};

describe('the key order problem, end to end', () => {
  const tpl = template('Config: {{config}}');

  it('renders an object variable in canonical order, not V8 order', () => {
    const payload = { config: { '10': 'ten', '2': 'two', b: 1, a: 2 } };
    // What the naive renderer would have produced:
    expect(JSON.stringify(payload.config)).toBe('{"2":"two","10":"ten","b":1,"a":2}');
    expect(render(tpl, payload).text).toBe(
      'Config: {"10":"ten","2":"two","a":2,"b":1}',
    );
  });

  it('gives two insertion orders of one payload the same renderId', () => {
    const first = render(tpl, { config: { a: 1, b: 2, c: 3 } });
    const rebuilt: Record<string, number> = {};
    rebuilt.c = 3;
    rebuilt.b = 2;
    rebuilt.a = 1;
    const second = render(tpl, { config: rebuilt });
    expect(second.text).toBe(first.text);
    expect(second.renderId).toBe(first.renderId);
    expect(second.promptId).toBe(first.promptId);
  });

  it('gives them the same promptId even when the payload keys differ in order', () => {
    const tpl2 = template('{{a}}|{{b}}');
    const one = render(tpl2, { a: 'x', b: 'y' });
    const two = render(tpl2, { b: 'y', a: 'x' });
    expect(two.promptId).toBe(one.promptId);
  });

  it('reports a stable variable list regardless of where placeholders appear', () => {
    expect(template('{{b}} {{a}} {{b}}').variables).toEqual(['a', 'b']);
  });
});

describe('the reflex fix, refused', () => {
  const tpl = template('Note:\n{{body}}');

  it('gives CRLF and LF different ids rather than folding them', () => {
    const crlf = render(tpl, { body: 'one\r\ntwo' });
    const lf = render(tpl, { body: 'one\ntwo' });
    expect(crlf.renderId).not.toBe(lf.renderId);
    expect(crlf.promptId).not.toBe(lf.promptId);
    // The difference is real: the byte counts differ, so the token counts do.
    expect(crlf.report.byteLength).toBe(lf.report.byteLength + 1);
  });

  it('gives NFC and NFD different ids rather than folding them', () => {
    const composed = render(tpl, { body: NFC });
    const decomposed = render(tpl, { body: NFD });
    expect(composed.renderId).not.toBe(decomposed.renderId);
    expect(composed.report.byteLength).toBe(decomposed.report.byteLength - 1);
  });

  it('gives case differences different ids', () => {
    expect(render(tpl, { body: 'Yes' }).renderId).not.toBe(
      render(tpl, { body: 'yes' }).renderId,
    );
  });

  it('gives a doubled space a different id from a single space', () => {
    expect(render(tpl, { body: 'a  b' }).renderId).not.toBe(
      render(tpl, { body: 'a b' }).renderId,
    );
  });

  it('names the cause instead of erasing it', () => {
    const crlf = render(tpl, { body: 'one\r\ntwo' });
    const lf = render(tpl, { body: 'one\ntwo' });
    const diff = comparePrompts(crlf, lf);
    expect(diff.identicalRender).toBe(false);
    expect(diff.renderCauses).toEqual(['lineEndings']);
    expect(diff.changedVariables).toEqual(['body']);
    expect(diff.templateChanged).toBe(false);
  });

  it('names a normalization difference too', () => {
    const diff = comparePrompts(render(tpl, { body: NFC }), render(tpl, { body: NFD }));
    expect(diff.renderCauses).toEqual(['unicodeNormalization']);
  });
});

describe('one id cannot be both a cache key and a version key', () => {
  const tpl = template('{{a}}{{b}}');

  it('two payloads that render the same text share a renderId', () => {
    const left = render(tpl, { a: 'xy', b: 'z' });
    const right = render(tpl, { a: 'x', b: 'yz' });
    expect(left.text).toBe('xyz');
    expect(right.text).toBe('xyz');
    expect(left.renderId).toBe(right.renderId);
  });

  it('and are still told apart by promptId', () => {
    const left = render(tpl, { a: 'xy', b: 'z' });
    const right = render(tpl, { a: 'x', b: 'yz' });
    expect(left.promptId).not.toBe(right.promptId);
    expect(comparePrompts(left, right).identicalRender).toBe(true);
    expect(comparePrompts(left, right).identicalPrompt).toBe(false);
  });

  it('a payload field no placeholder reads does not move either id', () => {
    const bare = render(tpl, { a: '1', b: '2' });
    const extra = render(tpl, { a: '1', b: '2', unused: 'anything' });
    expect(extra.renderId).toBe(bare.renderId);
    expect(extra.promptId).toBe(bare.promptId);
    expect(extra.unusedVariables).toEqual(['unused']);
    expect(extra.usedVariables).toEqual(['a', 'b']);
  });

  it('two templates that render the same text get different promptIds', () => {
    const one = render(template('hello {{name}}'), { name: 'world' });
    const two = render(template('hello {{greeting}}'), { greeting: 'world' });
    expect(one.text).toBe(two.text);
    expect(one.renderId).toBe(two.renderId);
    expect(one.promptId).not.toBe(two.promptId);
  });

  it('bumping the version moves promptId but not renderId', () => {
    const v1 = render(template('hi {{n}}', '1'), { n: 'a' });
    const v2 = render(template('hi {{n}}', '2'), { n: 'a' });
    expect(v2.renderId).toBe(v1.renderId);
    expect(v2.promptId).not.toBe(v1.promptId);
    expect(comparePrompts(v1, v2).versionChanged).toBe(true);
    expect(comparePrompts(v1, v2).templateChanged).toBe(true);
  });

  it('renderIdOf matches the id of a render of the same text', () => {
    const result = render(tpl, { a: 'p', b: 'q' });
    expect(renderIdOf(result.text)).toBe(result.renderId);
  });

  it('renderIdOf refuses text it cannot hash faithfully', () => {
    expect(fail(() => renderIdOf('a\uD800')).code).toBe('loneSurrogate');
  });
});

describe('template parsing', () => {
  it('renders literal text with no placeholders', () => {
    expect(render(template('just text'), {}).text).toBe('just text');
  });

  it('renders an empty template', () => {
    expect(render(template(''), {}).text).toBe('');
  });

  it('substitutes a repeated variable everywhere', () => {
    expect(render(template('{{x}}-{{x}}'), { x: 'a' }).text).toBe('a-a');
  });

  it('ignores spaces and tabs directly inside the braces', () => {
    expect(template('{{  name\t}}').variables).toEqual(['name']);
    expect(render(template('{{ name }}'), { name: 'v' }).text).toBe('v');
  });

  it('escapes a literal pair of opening braces with four', () => {
    expect(render(template('{{{{name}}'), {}).text).toBe('{{name}}');
  });

  it('leaves closing braces alone, because rewriting literal text is worse', () => {
    expect(render(template('a}}}}b'), {}).text).toBe('a}}}}b');
  });

  it('keeps a trailing brace after a placeholder', () => {
    expect(render(template('{{x}}}'), { x: 'v' }).text).toBe('v}');
  });

  it('refuses an unterminated placeholder rather than rendering it as text', () => {
    const error = fail(() => template('hello {{name'));
    expect(error.code).toBe('badTemplate');
    expect(error.message).toMatch(/never closed/);
    expect(error.message).toMatch(/index 6/);
  });

  it('refuses a brace inside a placeholder', () => {
    expect(fail(() => template('{{{a}}}')).message).toMatch(/Braces inside a placeholder/);
  });

  it('refuses a nested placeholder', () => {
    expect(fail(() => template('{{a{{b}}}}')).code).toBe('badTemplate');
  });

  it('refuses an empty placeholder', () => {
    expect(fail(() => template('{{}}')).message).toMatch(/is empty/);
  });

  it('refuses a placeholder that is only whitespace', () => {
    expect(fail(() => template('{{   }}')).message).toMatch(/is empty/);
  });

  it('refuses a newline inside a placeholder', () => {
    expect(fail(() => template('{{a\nb}}')).code).toBe('ambiguousName');
  });

  it('refuses a non-breaking space in a name, which reads as a space', () => {
    const error = fail(() => template(`{{a${NBSP}b}}`));
    expect(error.code).toBe('ambiguousName');
    expect(error.message).toMatch(/U\+00A0/);
  });

  it('refuses a zero-width space in a name', () => {
    const error = fail(() => template(`{{na${ZWSP}me}}`));
    expect(error.code).toBe('ambiguousName');
    expect(error.message).toMatch(/U\+200B/);
    expect(error.message).toMatch(/no visual width/);
  });

  it('refuses a control character in a name', () => {
    expect(fail(() => template('{{a' + String.fromCodePoint(0x0007) + 'b}}')).message).toMatch(/U\+0007/);
  });

  it('accepts a dotted name without treating it as a path', () => {
    expect(render(template('{{user.name}}'), { 'user.name': 'Ada' }).text).toBe('Ada');
  });

  it('accepts a non-ASCII name', () => {
    expect(render(template(`{{${NFC}}}`), { [NFC]: 'x' }).text).toBe('x');
  });
});

describe('template identity', () => {
  it('refuses an empty id', () => {
    expect(
      fail(() => defineTemplate({ id: '', version: '1', source: 'x' })).message,
    ).toMatch(/id is empty/);
  });

  it('refuses an empty version', () => {
    expect(
      fail(() => defineTemplate({ id: 'a', version: '', source: 'x' })).message,
    ).toMatch(/version is empty/);
  });

  it('refuses a lone surrogate in the source', () => {
    expect(
      fail(() => defineTemplate({ id: 'a', version: '1', source: 'x\uD800' })).code,
    ).toBe('loneSurrogate');
  });

  it('refuses mixed line endings in the source by default', () => {
    const error = fail(() => template('a\r\nb\nc'));
    expect(error.code).toBe('badTemplate');
    expect(error.message).toMatch(/mixes CRLF and LF/);
  });

  it('allows them when the mixture is declared deliberate', () => {
    const tpl = defineTemplate({
      id: 'a',
      version: '1',
      source: 'a\r\nb\nc',
      mixedLineEndings: 'allow',
    });
    expect(tpl.source).toBe('a\r\nb\nc');
  });

  it('accepts a pure CRLF source', () => {
    expect(template('a\r\nb').fingerprint).not.toBe(template('a\nb').fingerprint);
  });

  it('gives the same id, version and source the same fingerprint', () => {
    expect(template('x {{v}}').fingerprint).toBe(template('x {{v}}').fingerprint);
  });

  it('freezes the template so a later edit cannot desync the fingerprint', () => {
    const tpl = template('x');
    expect(Object.isFrozen(tpl)).toBe(true);
  });
});

describe('names that look the same', () => {
  it('refuses a template using both normalization forms of one name', () => {
    const error = fail(() => template(`{{${NFC}}} {{${NFD}}}`));
    expect(error.code).toBe('ambiguousName');
    expect(error.message).toMatch(/composed and one is decomposed/);
  });

  it('refuses a payload carrying both forms of one key', () => {
    const tpl = template('{{x}}');
    const error = fail(() => render(tpl, { x: 1, [NFC]: 'a', [NFD]: 'b' }));
    expect(error.code).toBe('ambiguousName');
    expect(error.message).toMatch(/The payload contains/);
  });

  it('explains the mismatch when template and payload disagree on form', () => {
    const tpl = template(`{{${NFC}}}`);
    const error = fail(() => render(tpl, { [NFD]: 'value' }));
    expect(error.code).toBe('missingVariable');
    expect(error.message).toMatch(/render identically but are different sequences/);
  });

  it('refuses a payload key no placeholder could ever reach', () => {
    const error = fail(() => render(template('{{a}}'), { a: 1, ['b c']: 2 }));
    expect(error.code).toBe('ambiguousName');
  });
});

describe('missing variables', () => {
  it('refuses rather than rendering a hole', () => {
    const error = fail(() => render(template('Dear {{name}},'), {}));
    expect(error.code).toBe('missingVariable');
    expect(error.message).toMatch(/does not have that key/);
    expect(error.message).toMatch(/the payload is empty/);
  });

  it('lists the keys that are present', () => {
    const error = fail(() => render(template('{{name}}'), { first: 1, last: 2 }));
    expect(error.message).toMatch(/first, last/);
  });

  it('truncates a very long key list', () => {
    const payload: Record<string, number> = {};
    for (let i = 0; i < 20; i++) payload[`k${i}`] = i;
    expect(fail(() => render(template('{{missing}}'), payload)).message).toMatch(
      /and 8 more/,
    );
  });

  it('accepts an explicit empty string', () => {
    expect(render(template('[{{x}}]'), { x: '' }).text).toBe('[]');
  });

  it('refuses a payload that reaches its keys through a prototype', () => {
    // JSON.stringify serialises own enumerable properties only, so an
    // inherited key is invisible to a fingerprint while being visible to
    // anyone inspecting the object.
    const base = { name: 'inherited' };
    const payload = Object.create(base) as Record<string, unknown>;
    expect(JSON.stringify(payload)).toBe('{}');
    const error = fail(() => render(template('{{name}}'), payload));
    expect(error.code).toBe('unsupportedValue');
    expect(error.message).toMatch(/does not inherit directly from Object.prototype/);
  });
});

describe('how values read in the prompt', () => {
  const tpl = template('{{v}}');

  it('writes a number in shortest round-trip form', () => {
    expect(render(tpl, { v: 10.0 }).text).toBe('10');
    expect(render(tpl, { v: 0.5 }).text).toBe('0.5');
  });

  it('writes negative zero without the sign', () => {
    expect(render(tpl, { v: -0 }).text).toBe('0');
  });

  it('writes booleans and null as words', () => {
    expect(render(tpl, { v: true }).text).toBe('true');
    expect(render(tpl, { v: null }).text).toBe('null');
  });

  it('writes an array in canonical JSON', () => {
    expect(render(tpl, { v: [1, 'a', null] }).text).toBe('[1,"a",null]');
  });

  it('does not rescan a substituted value for placeholders', () => {
    // A value carrying template syntax is data. Rescanning it would let
    // payload content reach variables the template never named.
    const result = render(template('{{v}}'), { v: '{{secret}}' });
    expect(result.text).toBe('{{secret}}');
    expect(result.usedVariables).toEqual(['v']);
  });

  it('refuses a value that JSON.stringify would silently drop', () => {
    expect(fail(() => render(tpl, { v: undefined })).code).toBe('unsupportedValue');
  });

  it('refuses NaN reaching a prompt as the word null', () => {
    expect(fail(() => render(tpl, { v: NaN })).code).toBe('nonFiniteNumber');
  });

  it('refuses a Date rather than guessing a format', () => {
    expect(fail(() => render(tpl, { v: new Date(0) })).code).toBe('unsupportedValue');
  });

  it('rejects a value with mixed line endings when asked to', () => {
    const error = fail(() =>
      render(tpl, { v: 'a\r\nb\nc' }, { mixedLineEndingsInValues: 'reject' }),
    );
    expect(error.message).toMatch(/mixes CRLF and LF/);
  });

  it('allows them by default, because pasted input is not the prompt author', () => {
    expect(render(tpl, { v: 'a\r\nb\nc' }).text).toBe('a\r\nb\nc');
  });
});

describe('comparePrompts', () => {
  const tpl = template('{{a}} {{b}}');

  it('reports an identical render as identical', () => {
    const one = render(tpl, { a: '1', b: '2' });
    const two = render(tpl, { a: '1', b: '2' });
    const diff = comparePrompts(one, two);
    expect(diff.identicalRender).toBe(true);
    expect(diff.identicalPrompt).toBe(true);
    expect(diff.renderCauses).toEqual([]);
    expect(diff.changedVariables).toEqual([]);
  });

  it('names the variable that moved', () => {
    const diff = comparePrompts(
      render(tpl, { a: '1', b: '2' }),
      render(tpl, { a: '1', b: '3' }),
    );
    expect(diff.changedVariables).toEqual(['b']);
    expect(diff.renderCauses).toEqual(['content']);
  });

  it('compares values canonically, so a reordered object is not a change', () => {
    const objTpl = template('{{cfg}}');
    const diff = comparePrompts(
      render(objTpl, { cfg: { x: 1, y: 2 } }),
      render(objTpl, { cfg: { y: 2, x: 1 } }),
    );
    expect(diff.changedVariables).toEqual([]);
    expect(diff.identicalPrompt).toBe(true);
  });

  it('reports variables added and removed when the template changed', () => {
    const before = render(template('{{a}}'), { a: '1' });
    const after = render(template('{{b}}'), { b: '1' });
    const diff = comparePrompts(before, after);
    expect(diff.addedVariables).toEqual(['b']);
    expect(diff.removedVariables).toEqual(['a']);
    expect(diff.templateChanged).toBe(true);
    expect(diff.identicalRender).toBe(true);
  });

  it('flags an invisible character as the only cause', () => {
    const diff = comparePrompts(
      render(tpl, { a: 'x', b: 'y' }),
      render(tpl, { a: `x${ZWSP}`, b: 'y' }),
    );
    expect(diff.renderCauses).toEqual(['invisibleCharacters']);
    expect(diff.changedVariables).toEqual(['a']);
  });
});

describe('the render report', () => {
  it('describes the text that will actually be sent', () => {
    const result = render(template('a\n{{v}}\n'), { v: NFD });
    expect(result.report.lineEndings).toBe('lf');
    expect(result.report.isNfd).toBe(true);
    expect(result.report.byteLength).toBe(Buffer.byteLength(result.text, 'utf8'));
  });

  it('surfaces an invisible character that arrived through a value', () => {
    const result = render(template('{{v}}'), { v: `ok${ZWSP}` });
    expect(result.report.invisible[0]?.label).toBe('U+200B');
  });

  it('freezes the result', () => {
    expect(Object.isFrozen(render(template('x'), {}))).toBe(true);
  });
});

describe('a payload key named __proto__', () => {
  // JSON.parse creates `__proto__` as an ordinary own property, so this is
  // what a payload read from a file or a queue looks like.
  const tpl = template('{{__proto__}}');
  const left = render(tpl, JSON.parse('{"__proto__":"x"}') as Record<string, unknown>);
  const right = render(tpl, JSON.parse('{"__proto__":"y"}') as Record<string, unknown>);

  it('is kept in the bindings', () => {
    expect(left.text).toBe('x');
    expect(Object.keys(left.bindings)).toEqual(['__proto__']);
  });

  it('does not let two prompts share one prompt id', () => {
    expect(left.promptId).not.toBe(right.promptId);
    expect(comparePrompts(left, right).changedVariables).toEqual(['__proto__']);
  });
});
