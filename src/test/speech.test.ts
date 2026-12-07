import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sayToSpeech, speakIdentifier, spellAcronyms, splitForSpeech, toSpeech } from '../core/speech';

test('identifiers are spoken like a person would', () => {
  assert.equal(speakIdentifier('OrderService.submit()'), 'Order Service dot submit');
  assert.equal(speakIdentifier('useCart'), 'use Cart');
  assert.equal(speakIdentifier('get_state'), 'get state');
  assert.equal(speakIdentifier('HTTPServer'), 'H-T-T-P Server');
  assert.equal(speakIdentifier('OrderServiceAPI'), 'Order Service A-P-I');
  assert.equal(speakIdentifier('parseJSON'), 'parse JSON');
  assert.equal(speakIdentifier('oauth2Client'), 'oauth 2 Client');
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

test('acronyms are spelled with hyphens unless people say them as words', () => {
  assert.equal(spellAcronyms('The API returns JSON over HTTP via REST and gRPC'), 'The A-P-I returns JSON over H-T-T-P via REST and gRPC');
  assert.equal(spellAcronyms('I said A word'), 'I said A word', 'single letters are left alone');
});

test('reading cursor: identifiers from the subtitle; say keeps its words', async () => {
  const { captionIdentifiers } = await import('../core/speech');
  assert.deepEqual(captionIdentifiers('`capturePayment` wraps `charge()` in `retry.withRetry(fn)`.'), [
    ['capturePayment'],
    ['charge'],
    ['retry.withRetry', 'withRetry'],
  ]);
  assert.deepEqual(captionIdentifiers('No code here.'), []);
  assert.equal(sayToSpeech('It **retries** `twice`.'), 'It retries twice.', 'say is spoken as written, minus Markdown');
});
