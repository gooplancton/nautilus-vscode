import assert from 'node:assert/strict';
import { test } from 'node:test';
import { narrationPlan, narrationSegments, speakIdentifier, spellAcronyms, splitForSpeech, toSpeech } from '../core/speech';
import { parseWalkthrough, WalkthroughValidationError } from '../core/schema';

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

test('narration segments: captions keep markdown, speech is speakable', () => {
  const plan = narrationSegments('Everything starts in `checkoutHandler`. It stays **thin**.\n\nThen `OrderService.submit()` takes over.');
  assert.equal(plan.inline, true);
  assert.deepEqual(plan.segments, [
    { caption: 'Everything starts in `checkoutHandler`.', speech: 'Everything starts in checkout Handler.', paragraph: true },
    { caption: 'It stays **thin**.', speech: 'It stays thin.', paragraph: false },
    { caption: 'Then `OrderService.submit()` takes over.', speech: 'Then Order Service dot submit takes over.', paragraph: true },
  ]);
});

test('narration segments: block markdown is captioned but not rendered inline', () => {
  const plan = narrationSegments('Two steps:\n\n- Validate the cart.\n- Submit it.\n\n```ts\nsubmit()\n```');
  assert.equal(plan.inline, false);
  assert.deepEqual(plan.segments.map((s) => s.caption), ['Two steps:', 'Validate the cart.', 'Submit it.', '(see the code block)']);
});

test('narration segments: a speech override is what gets captioned', () => {
  const plan = narrationSegments('`useCart()` returns `{items, total}`', 'The use cart hook returns the items. And the total.');
  assert.equal(plan.inline, false);
  assert.deepEqual(plan.segments.map((s) => [s.caption, s.speech]), [
    ['The use cart hook returns the items.', 'The use cart hook returns the items.'],
    ['And the total.', 'And the total.'],
  ]);
});

test('acronyms are spelled with hyphens unless people say them as words', () => {
  assert.equal(spellAcronyms('The API returns JSON over HTTP via REST and gRPC'), 'The A-P-I returns JSON over H-T-T-P via REST and gRPC');
  assert.equal(spellAcronyms('I said A word'), 'I said A word', 'single letters are left alone');
});

test('narration lines: say is spoken as written, show is the subtitle', () => {
  const plan = narrationPlan({
    lines: [
      { say: 'The Order Service A-P-I validates the cart first.', show: 'The `OrderServiceAPI` validates the cart first.' },
      { say: 'Then it hands off to payments.' },
      { say: 'Next, the **retry** logic.', paragraph: true },
    ],
  });
  assert.equal(plan.inline, true);
  assert.deepEqual(plan.segments, [
    { caption: 'The `OrderServiceAPI` validates the cart first.', speech: 'The Order Service A-P-I validates the cart first.', paragraph: true },
    { caption: 'Then it hands off to payments.', speech: 'Then it hands off to payments.', paragraph: false },
    { caption: 'Next, the **retry** logic.', speech: 'Next, the retry logic.', paragraph: true },
  ]);
});

test('a narrate block needs lines or text', () => {
  const wt = (block: unknown) => ({ title: 't', steps: [{ title: 's', blocks: [block] }] });
  assert.throws(() => parseWalkthrough(wt({ type: 'narrate' })), WalkthroughValidationError);
  assert.throws(() => parseWalkthrough(wt({ type: 'narrate', lines: [] })), WalkthroughValidationError);
  assert.ok(parseWalkthrough(wt({ type: 'narrate', lines: [{ say: 'Hi.' }] })));
  assert.ok(parseWalkthrough(wt({ type: 'narrate', text: 'Hi.' })));
});

test('trace hops become narration segments; narration lines carry diagram nodes', async () => {
  const { traceSegments } = await import('../core/speech');
  const segs = traceSegments([
    { at: { path: 'src/api.ts', symbol: 'checkoutHandler' }, say: 'The handler validates the request.' },
    { at: { path: 'src/orders/service.ts', symbol: 'OrderService.submit' }, show: 'Then `OrderService.submit()` takes over.' },
    { at: { path: 'src/db.ts' } },
  ]);
  assert.deepEqual(segs.map((x) => [x.caption, x.speech]), [
    ['The handler validates the request.', 'The handler validates the request.'],
    ['Then `OrderService.submit()` takes over.', 'Then Order Service dot submit takes over.'],
    ['`db.ts`', 'db dot ts'],
  ]);
  const plan = narrationPlan({ lines: [{ say: 'Requests enter here.', nodes: ['api'] }, { say: 'No nodes.' }] });
  assert.deepEqual(plan.segments.map((x) => x.nodes), [['api'], undefined]);
});

test('diagram, diff and trace blocks validate', () => {
  const wt = parseWalkthrough({
    title: 't',
    steps: [
      {
        title: 's',
        blocks: [
          { type: 'diagram', mermaid: 'flowchart LR\n a --> b', links: { a: { path: 'a.ts', symbol: 'A' } } },
          { type: 'diff', range: 'main...HEAD', files: ['a.ts'] },
          { type: 'trace', hops: [{ at: { path: 'a.ts', symbol: 'A' } }, { at: { path: 'b.ts', symbol: 'B' }, say: 'Then B.' }] },
        ],
      },
    ],
  });
  assert.equal(wt.steps[0].blocks.length, 3);
  assert.throws(() => parseWalkthrough({ title: 't', steps: [{ title: 's', blocks: [{ type: 'trace', hops: [{ at: { path: 'a' } }] }] }] }), WalkthroughValidationError);
});

test('reading cursor: identifiers from the subtitle, and authored focus on lines', async () => {
  const { captionIdentifiers } = await import('../core/speech');
  assert.deepEqual(captionIdentifiers('`capturePayment` wraps `charge()` in `retry.withRetry(fn)`.'), [
    ['capturePayment'],
    ['charge'],
    ['retry.withRetry', 'withRetry'],
  ]);
  assert.deepEqual(captionIdentifiers('No code here.'), []);
  const plan = narrationPlan({ lines: [{ say: 'It retries.', at: { match: 'return withRetry(' } }, { say: 'Done.' }] });
  assert.deepEqual(plan.segments.map((x) => x.focus), [{ match: 'return withRetry(' }, undefined]);
});
