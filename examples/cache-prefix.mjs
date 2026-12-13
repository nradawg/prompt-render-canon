// Run after `npm run build`:  node examples/cache-prefix.mjs
//
// Three requests from one conversation. The second extends the first, as
// it should. The third was assembled on a machine that saved the system
// prompt with CRLF, and the cache stops at the block that says so.
import { compareRequests, fingerprintRequest } from '../dist/index.js';

const tools = [
  {
    name: 'get_order',
    description: 'Look up an order by id.',
    input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
];
const policy = 'Policy:\nRefunds within 30 days.';
const request = (system, messages) => ({
  model: 'claude-opus-5-5',
  max_tokens: 1024,
  tools,
  system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
  messages,
});

const first = [{ role: 'user', content: 'Where is order A-1?' }];
const second = [...first, { role: 'assistant', content: 'Let me check.' }, { role: 'user', content: 'Thanks.' }];

const turn1 = fingerprintRequest(request(policy, first));
const turn2 = fingerprintRequest(request(policy, second));
const turn3 = fingerprintRequest(request(policy.replace('\n', '\r\n'), second));

console.log('turn 1 -> turn 2', compareRequests(turn1, turn2));
console.log('turn 2 -> turn 3', compareRequests(turn2, turn3));
