import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speakIdentifier, splitForSpeech, toSpeech } from '../core/speech';

test('identifiers are spoken like a person would', () => {
  assert.equal(speakIdentifier('OrderService.submit()'), 'Order Service dot submit');
  assert.equal(speakIdentifier('useCart'), 'use Cart');
  assert.equal(speakIdentifier('get_state'), 'get state');
  assert.equal(speakIdentifier('HTTPServer'), 'HTTP Server');
  assert.equal(speakIdentifier('src/api/checkout.ts'), 'checkout dot ts');
  assert.equal(speakIdentifier('cart-total'), 'cart total');
});

test('markdown narration becomes plain speech', () => {
  const t = toSpeech('Everything starts in `checkoutHandler`. It calls **`OrderService.submit()`** — see [the docs](http://x).\n\n```ts\ncode()\n```');
  assert.equal(t, 'Everything starts in checkout Handler. It calls Order Service dot submit — see the docs.\n\n(see the code block)');
});

test('first chunk is one sentence, later chunks group sentences', () => {
  const text = 'One short opener. Two is here. Three follows! Four? Five ends it.';
  assert.deepEqual(splitForSpeech(text, 40), ['One short opener.', 'Two is here. Three follows! Four?', 'Five ends it.']);
  assert.deepEqual(splitForSpeech('  '), []);
  // Overlong sentences are split at commas/spaces.
  const long = splitForSpeech(`${'word, '.repeat(100)}end.`, 120);
  assert.ok(long.every((c) => c.length <= 120));
  assert.equal(long.join(' ').replace(/\s+/g, ' '), `${'word, '.repeat(100)}end.`.trim());
  // Version numbers and file names don't break sentences.
  assert.deepEqual(splitForSpeech('It uses v2.4.3 of the client. Done.'), ['It uses v2.4.3 of the client.', 'Done.']);
});
