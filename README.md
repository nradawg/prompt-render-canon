# prompt-render-canon

One prompt gets one id, and no id is ever shared by two prompts.

```ts
import { defineTemplate, render, comparePrompts } from 'prompt-render-canon';

const reply = defineTemplate({
  id: 'support.refund-reply',
  version: '3',
  source: 'Customer: {{name}}\nOrder: {{order}}\n\n{{instructions}}\n',
});

const result = render(reply, {
  name: 'Ada',
  order: { id: 'A-1', items: 2, total: 41.5 },
  instructions: 'Offer a refund.',
});

result.text;      // exactly what you send, byte for byte
result.renderId;  // digest of those bytes: the prefix cache key
result.promptId;  // digest of template identity plus bindings: the version key
```

## The obvious fingerprint has two bugs, and the obvious fix has a third

The obvious fingerprint is `sha256(rendered)` and the obvious render drops object variables in with `JSON.stringify`. That pair splits one logical prompt across several ids.

V8 does not enumerate own properties in insertion order. Keys that look like array indices come first, in ascending numeric order, and only then the string keys:

```js
Object.keys({ '10': 'ten', '2': 'two', b: 1, a: 2 });
// ['2', '10', 'b', 'a']

JSON.stringify({ '10': 'ten', '2': 'two', b: 1, a: 2 });
// '{"2":"two","10":"ten","b":1,"a":2}'
```

So a payload authored `10` before `2` renders in the other order, and it does not match the source it was written from. The string keys are worse in a quieter way: they come out in insertion order, so the same entries assembled by a different code path, or round-tripped through a store that does not preserve field order, produce a different string and a different id. The prefix cache never hits. The version diff shows a change that no one made.

The reflex fix is to normalise before hashing: lowercase, collapse runs of whitespace, fold CRLF into LF. That does make the ids agree, and it is a worse bug than the one it fixes. `"a\r\nb"` and `"a\nb"` are different byte sequences with different token counts. So are the two spellings of `café`:

```js
Buffer.byteLength('caf' + String.fromCodePoint(0x00e9));  // 5, precomposed
Buffer.byteLength('cafe' + String.fromCodePoint(0x0301)); // 6, decomposed
```

Fold those together and two prompts that tokenise differently, cost differently and complete differently share one cache entry and one version record. Nothing left in the data can tell you they ever differed.

## What this does instead

**Canonicalise the structure. Never touch the text.**

Keys sort by Unicode code point, so neither insertion order nor V8's integer rule reaches the output. Bytes pass through exactly as written, so CRLF keeps the id it earned and NFD keeps the id it earned.

Sorting is by code point rather than by the built-in comparison, which orders UTF-16 code units. The two disagree on astral characters, because a lead surrogate (U+D800 to U+DBFF) sorts below U+E000 to U+FFFF while the code point it encodes is far above them. A canonicaliser written in Go, Rust or Python sorts by code point, so matching it is the interoperable choice.

**Two identifiers, because one cannot answer both questions.**

`renderId` is a digest of exactly the bytes that go to the provider. That is what a prefix cache matches on, and nothing else belongs in it.

`promptId` is a digest of the template identity together with the bindings the template actually reads, each framed separately. That is what a version record is about. It survives a payload rebuilt in a different order and a payload carrying extra fields no placeholder reads, and it separates two payloads that happen to render the same characters:

```ts
const t = defineTemplate({ id: 't', version: '1', source: '{{a}}{{b}}' });
const left = render(t, { a: 'xy', b: 'z' });
const right = render(t, { a: 'x', b: 'yz' });

left.text === right.text;          // true, both are 'xyz'
left.renderId === right.renderId;  // true, same bytes to the provider
left.promptId === right.promptId;  // false, different bindings
```

**Framing, so the delimiters are not inside the data.** Hashing canonical JSON directly fails the same way hashing a concatenation fails: a string containing `","` and two adjacent elements produce overlapping bytes. Every scalar carries a type tag and an explicit byte length, every container carries an element count, and each digest is domain separated. `["ab","c"]` and `["a","bc"]` land on different ids, and so do the number `1` and the string `"1"`.

**Normalisation exists, but only to explain.** When two renders differ with nothing visible to show for it, the difference gets a name instead of a silent merge:

```ts
comparePrompts(before, after);
// { identicalRender: false, renderCauses: ['lineEndings'],
//   changedVariables: ['body'], templateChanged: false, ... }
```

The ids stay apart, because the token streams are apart. What you get is `renderCauses: ['lineEndings']` on a diff nobody made, which points at an editor setting rather than at the prompt.

## Whole requests, and where the cached prefix ends

`render` covers one templated string. What reaches the provider is a request: tool definitions, a system prompt and a list of messages. A prefix cache matches that request from the front and stops at the first block that differs, and everything after that block is paid for again. So one id for the whole request answers the wrong question. Two turns of the same conversation are supposed to differ, at the end.

`fingerprintRequest` takes the body you already have, an Anthropic Messages request or an OpenAI chat completions request, and gives every block a cumulative id in the order the cache reads them: tools, then system, then messages.

```ts
import { fingerprintRequest, compareRequests } from 'prompt-render-canon';

const before = fingerprintRequest(lastRequest);
const after = fingerprintRequest(nextRequest);

after.segments.map((s) => s.path);
// ['tools[0]', 'system[0]', 'system[1]', 'messages[0]', 'messages[1]']

compareRequests(before, after);
// { relation: 'diverges', divergesAt: 'system[1]', causes: ['lineEndings'],
//   sharedSegments: 2, lastSharedBreakpoint: null,
//   keyOrderOnly: [], changedParams: [], modelChanged: false }
```

`relation` is the gate. `extends` is what the next turn of a conversation should be: every earlier block intact, new ones appended. `diverges` names the first block that changed, down to the content block (`messages[4].content[1]`), and `causes` says whether somebody edited it (`content`) or an editor did (`lineEndings`, `unicodeNormalization`, `invisibleCharacters`). `lastSharedBreakpoint` is the last surviving block that sets `cache_control`, which is the furthest point an explicit Anthropic breakpoint can still be read back from.

The same rule holds as everywhere else in the module. A tool schema rebuilt in a different key order keeps its id. A system prompt saved with CRLF does not. And because unstable key order is itself a way to miss a cache, since a body serialised from an unordered map is different bytes on every run, the mismatch is reported rather than hidden: `keyOrderOnly` lists the blocks whose data agrees and whose serialisation does not, and `fingerprint.canonicalBody` is the request as JSON with keys in code point order, ready to send in its place.

The model seeds the chain, so two models never share a prefix id. Everything that is not `model`, `tools`, `system` or `messages` stays out of the prefix and is reported by name in `changedParams`. That list is worth reading: on Anthropic a changed `tool_choice` or thinking setting invalidates the cached messages even when every block matches.

### In CI

The same two functions run from the command line, JSON in and JSON out:

```bash
npx prompt-render-canon fingerprint request.json
npx prompt-render-canon compare turn-1.json turn-2.json   # exit 1 unless identical or extends
npx prompt-render-canon canonical request.json > body.json
```

From a checkout, `npm run build` and then `node dist/bin.js compare turn-1.json turn-2.json` is the same command.

Record the request bodies from an eval or an agent run, compare each to the one before it, and a timestamp in the system prompt or a reshuffled tool list fails the build with the block named instead of surfacing later as a bill. Exit codes are 0 for ok, 1 when the prefix was not preserved, and 2 when the input was refused.

## Refusals

The module refuses input that has more than one reading rather than picking one. Every refusal below is a case where two distinct inputs would otherwise reach one id:

| Input | What `JSON.stringify` does with it |
| --- | --- |
| `undefined` value | deletes the key, so present and absent hash alike |
| `NaN`, `Infinity` | writes `null`, so three values share one id |
| sparse array hole | writes `null` |
| `bigint` | throws, and writing it as a number loses precision |
| function, symbol | dropped from objects, `null` inside arrays |
| symbol-keyed property | ignored entirely |
| `Date`, `Map`, `Set`, class instance | serialised through a replaceable prototype method |
| getter | can answer differently on each read |
| unpaired surrogate | UTF-8 cannot encode it, so every one becomes U+FFFD |

Two more refusals are about names rather than values, since a name is matched and a value is not. A variable name containing a zero-width or bidi character is refused, because it is indistinguishable on screen from the same name without it and the lookup would simply miss. And a template or payload carrying two names that differ only in normalization form is refused outright: normalising them together is the exact collapse this library exists to prevent, and choosing one would make the other unreachable.

Template errors are refusals too. An unterminated `{{` is an error rather than literal text, because rendering it as text silently drops a variable the prompt was written to include. A brace inside a placeholder is an error, because `{{{a}}}` has two parses. Mixed CRLF and LF in a template source is an error by default, since a template is an authored file and the mixture is almost always a merge rather than an intention; pass `mixedLineEndings: 'allow'` when it is deliberate. Values are held to a looser standard, because pasted input is not the prompt author's doing.

Every message names the problem, why it matters, and what to do:

```
The template reads "café" at index 0 and the payload has "café". Those two
render identically but are different sequences of code points: one is
composed and one is decomposed. This module will not normalise them
together, because NFC and NFD tokenise to different token counts and
folding them would give two different prompts one id. Convert the payload
key to the same form the template uses.
```

## Known limitations

**Byte length is not token count.** `report.byteLength` is what the provider receives, not what it charges for. It is a good proxy for detecting that two renders differ in cost, and a bad substitute for a tokenizer.

**Key ordering follows code points, not RFC 8785.** JSON Canonicalization Scheme sorts by UTF-16 code unit, which orders astral keys differently. Payloads whose keys are all in the Basic Multilingual Plane sort identically under both, which covers most real payloads, but a digest from this module will not match a JCS implementation for keys outside it.

**`promptId` ignores payload fields the template does not read.** That is deliberate: an unused field cannot change the bytes the model sees, so letting it move the version id would fill the history with edits nobody made. If you need provenance over the whole payload, digest it separately with `digest('payload', payload)`.

**Rendering is a single pass and placeholders do not nest.** A value containing `{{name}}` is emitted as those characters and never rescanned, which is what stops payload content from reaching variables the template never named. It also means there is no way to build a placeholder name at runtime.

**The escape is asymmetric.** `{{{{` produces a literal `{{`; closing braces are never special, so `}}}}` in a template stays `}}}}`. The symmetric rule would quietly rewrite innocent text that happens to end four braces deep, and a renderer that edits literal text is worse than one with an odd escape.

**Numbers render in shortest round-trip form.** `10.0` renders as `10`, not `10.00`. Pass a string when the formatting is part of the prompt.

**Request fingerprints model the cache, they do not query it.** The block order is the one Anthropic documents; OpenAI does not document where tools sit in the prompt it builds, so they are placed first, which is the conservative reading. Minimum cacheable lengths, expiry and breakpoint limits are the provider's business and are not modelled. A string `system` and the same text as a one-element array are different shapes and get different ids. The authority on whether a cache was hit is still the usage block in the response.

**Digests are SHA-256 over an encoding with no version byte.** Ids are stable within a major version of this package and are not promised across one.

## Test

```bash
npm install
npm test   # 188 tests: key order, framing, refusals, template parsing, diffs, request prefixes, CLI
```

## License

MIT
