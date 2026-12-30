/**
 * Renders the real panel (media/panel.js + panel.css) in headless Chromium.
 * Skipped when Playwright isn't installed (it is not a project dependency).
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

let chromium: any;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  chromium = require('playwright').chromium;
} catch {
  chromium = undefined;
}

const ROOT = path.join(__dirname, '..', '..');
const html = () => `<!DOCTYPE html><html><head><style>${fs.readFileSync(path.join(ROOT, 'media/panel.css'), 'utf8')}</style></head>
<body class="vscode-dark"><div id="app"></div>
<script>window.sent=[];window.acquireVsCodeApi=()=>({postMessage:m=>sent.push(m),getState:()=>undefined,setState:()=>{}});</script>
<script>${fs.readFileSync(path.join(ROOT, 'media/panel.js'), 'utf8')}</script></body></html>`;

const parts = (current: number, isPartStart: boolean) => ({
  current,
  count: 3,
  isPartStart,
  boundaries: [2, 4],
  parts: [
    { index: 0, name: 'Basics', current: current === 0, steps: [{ index: 0, title: 'Intro', complete: true }, { index: 1, title: 'Model', complete: true }] },
    { index: 1, name: 'Book building', current: current === 1, steps: [{ index: 2, title: 'Build', complete: false, current: true }, { index: 3, title: 'Render', complete: false }] },
    { index: 2, name: 'Release', current: current === 2, steps: [{ index: 4, title: 'Ship', complete: false }] },
  ],
});

const model = (extra: Record<string, unknown> = {}) => ({
  loaded: true,
  title: 'Book pipeline',
  index: 2,
  mainIndex: 2,
  count: 5,
  isFirst: false,
  isLast: false,
  stepComplete: true,
  tts: 'os',
  files: [],
  notices: [],
  offers: [],
  hasSpotlight: true,
  spotlightOff: false,
  steps: [0, 1, 2, 3, 4].map((i) => ({ index: i, title: `s${i}`, complete: i < 2, partStart: i === 2 || i === 4 })),
  parts: parts(1, true),
  play: { playing: false, position: 1, done: false, beat: 1, beats: 3, next: 'Continue ›', voice: true },
  step: { id: 'build', title: 'Build', transcript: [{ type: 'markdown', i: 0, html: '<p>Hi</p>' }], discussion: [] },
  ...extra,
});

test('panel: parts header, banner, pip gaps, outline; nav labels; spotlight toggle', { skip: !chromium && 'Playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    await page.setContent(html());
    const show = async (m: unknown) => {
      await page.evaluate((x: unknown) => window.postMessage({ kind: 'model', model: x }, '*'), m);
      await page.waitForTimeout(50);
    };

    await show(model());
    assert.equal((await page.textContent('.position'))?.replace(/\s+/g, ' ').trim(), 'Part 2 of 3 · Book building ▾ · Step 3 / 5');
    assert.equal((await page.textContent('.part-banner'))?.replace(/\s+/g, ' ').trim(), 'Part 2Book building');
    assert.equal(await page.locator('.pip.part-start').count(), 2);
    assert.equal(await page.locator('.outline').count(), 0);
    await page.click('button.part-name');
    assert.deepEqual(await page.locator('.outline-part-name').allTextContents(), ['Basics', 'Book building', 'Release']);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('.outline-step button:text-is("Ship")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'nav', target: 4 }]);

    // Not the first step of its part → no banner; no parts → plain header.
    await show(model({ parts: parts(1, false) }));
    assert.equal(await page.locator('.part-banner').count(), 0);
    await show(model({ parts: undefined }));
    assert.equal((await page.textContent('.position'))?.trim(), 'Step 3 / 5');

    // Nav: the Next label comes from the player; Play turns into Stop / Replay step.
    await show(model({ parts: undefined }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Back', '▶ Play', '◉', 'Continue ›']);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('nav button:text-is("◉")');
    await page.click('nav button:text-is("▶ Play")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'toggleSpotlight' }, { kind: 'play' }]);
    await show(model({ parts: undefined, spotlightOff: true, play: { playing: true, position: 2, beat: 1, beats: 3, next: 'Skip ›' } }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Back', '■ Stop', '◯', 'Skip ›']);
    await show(model({ parts: undefined, play: { playing: false, position: 5, done: true, beat: 2, beats: 3, next: 'Next step ›' } }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Back', '↺ Replay step', '◉', 'Next step ›']);
    // Steps not reached yet are hidden.
    await show(model({ parts: undefined, steps: [0, 1, 2, 3, 4].map((i) => ({ index: i, title: `s${i}`, hidden: i > 2 })) }));
    assert.equal(await page.locator('.pip.hidden').count(), 2);
    assert.equal(await page.locator('.pip.hidden[disabled]').count(), 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: pinned-commit banner states', { skip: !chromium && 'Playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    await page.setContent(html());
    const show = async (m: unknown) => {
      await page.evaluate((x: unknown) => window.postMessage({ kind: 'model', model: x }, '*'), m);
      await page.waitForTimeout(50);
    };
    const pin = (state: string, summary: string) => ({ state, summary, short: 'abc1234', commit: 'abc1234'.padEnd(40, '0'), changed: ['src/a.ts'] });
    const buttons = () => page.locator('.pin button').allTextContents();

    await show(model({ parts: undefined, pin: pin('changed', 'Written at abc1234 (main), 3 commits before def5678 (feat). One file it uses has changed since (src/a.ts), so some highlights may be off.') }));
    assert.match((await page.textContent('.pin-changed')) ?? '', /One file it uses has changed/);
    assert.deepEqual(await buttons(), ['Check out abc1234', '✕']);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('.pin button:text-is("Check out abc1234")');
    await page.click('.pin button:text-is("✕")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'checkoutPin' }, { kind: 'dismissPin' }]);

    await show(model({ parts: undefined, pin: pin('missing', "Written at abc1234, which isn't in your clone.") }));
    assert.deepEqual(await buttons(), ['Fetch', '✕']);

    // On the pinned commit after a checkout: only the way back.
    await show(model({ parts: undefined, pin: pin('match', ''), pinReturn: { to: 'feat', stashed: true } }));
    assert.equal((await page.textContent('.pin-text'))?.trim(), '📌 On abc1234 (detached HEAD); your changes are stashed.');
    assert.deepEqual(await buttons(), ['↩ Return to feat']);
    await show(model({ parts: undefined, pin: pin('match', '') }));
    assert.equal(await page.locator('.pin').count(), 0);

    // Closed walkthrough, still detached: the welcome screen offers the way back.
    await show({ loaded: false, files: [], pinReturn: { to: 'feat', stashed: false } });
    assert.deepEqual(await buttons(), ['↩ Return to feat']);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: editor-area host, side bar placeholder', { skip: !chromium && 'Playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    const show = async (m: unknown) => {
      await page.evaluate((x: unknown) => window.postMessage({ kind: 'model', model: x }, '*'), m);
      await page.waitForTimeout(50);
    };
    const sent = () => page.evaluate(() => (window as any).sent);

    // Side bar while the player is in an editor tab.
    await page.setContent(html());
    await show({ elsewhere: true });
    assert.match((await page.textContent('#app')) ?? '', /open in the editor area/);
    await page.click('button:text-is("Move it back here")');
    assert.deepEqual((await sent()).at(-1), { kind: 'openInSidebar' });

    // In the editor area: a dock button in the header.
    await page.setContent(html().replace('<body class="vscode-dark">', '<body class="vscode-dark" data-host="editor">'));
    await show(model({ parts: undefined }));
    await page.click('header button[title^="Move the player back"]');
    assert.deepEqual((await sent()).at(-1), { kind: 'openInSidebar' });

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: transcript reveals as it plays; chips and sentences seek; discussion', { skip: !chromium && 'Playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    await page.setContent(html());
    const show = async (m: unknown) => {
      await page.evaluate((x: unknown) => window.postMessage({ kind: 'model', model: x }, '*'), m);
      await page.waitForTimeout(50);
    };
    const transcript = [
      { type: 'open', i: 0, label: 'src/retry.ts › withRetry', meta: { group: 'history', index: 0, count: 3, title: 'How retries came to be', label: 'aaaaaaa add retry', detail: 'ana, 2 years ago' } },
      { type: 'highlight', i: 1, color: 'warning', label: ':3-5', noteHtml: 'the cap' },
      { type: 'say', i: 2, html: 'Retries began here.' },
      { type: 'say', i: 3, html: 'Then <code>cap</code> came.' },
      { type: 'pause', i: 4 },
      { type: 'open', i: 5, label: 'src/x.ts', diff: true, meta: { group: 'history', index: 1, count: 3, label: 'bbbbbbb', error: "isn't in your clone" } },
    ];
    const step = {
      id: 's',
      title: 'S',
      transcript,
      problems: ['src/x.ts "zzz": text not found'],
      discussion: [
        { n: 0, from: 'you', text: 'why a cap?' },
        { n: 1, from: 'agent', html: '<p>To bound latency.</p>', canShow: true },
        { n: 2, from: 'you', text: 'and jitter?', waiting: 'answer' },
      ],
    };
    await show(model({ parts: undefined, step, play: { playing: true, speakingAt: 3, position: 3, beat: 0, beats: 2, next: 'Skip ›' } }));
    assert.equal(await page.textContent('.t-open .block-label'), 'How retries came to be');
    assert.match((await page.textContent('.t-open .chip')) ?? '', /1\/3.*aaaaaaa add retry/);
    assert.equal(await page.locator('.say').count(), 2);
    assert.equal(await page.locator('.say-para').count(), 1, 'consecutive says flow as one paragraph');
    assert.equal(await page.textContent('.say.speaking'), 'Then cap came.');
    assert.equal(await page.locator('.chip.mark.c-warning').count(), 1);
    assert.equal(await page.locator('.t-pause').count(), 1);
    assert.match((await page.textContent('.transcript')) ?? '', /✖ isn't in your clone.*✖ src\/x.ts "zzz"/s);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('.say >> nth=0');
    await page.click('.chip.mark');
    await page.click('.discussion button:text-is("▶ Show")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'seek', i: 2 }, { kind: 'seek', i: 1 }, { kind: 'showAside', entry: 1 }]);
    assert.match((await page.textContent('.discussion')) ?? '', /You: why a cap\?\s*To bound latency\..*You: and jitter\?.*waiting for an answer/s);
    // Nothing played yet.
    await show(model({ parts: undefined, step: { ...step, transcript: [], problems: [] }, play: { playing: false, position: 0, beat: 0, beats: 2, next: 'Start ›' } }));
    assert.equal((await page.textContent('.transcript-empty'))?.trim(), 'Press ▶ Play to start.');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: replay blocks, comments that survive re-renders, review, uncovered changes', { skip: !chromium && 'Playwright not installed' }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    await page.setContent(html());
    const show = async (m: unknown) => {
      await page.evaluate((x: unknown) => window.postMessage({ kind: 'model', model: x }, '*'), m);
      await page.waitForTimeout(50);
    };
    const sent = () => page.evaluate(() => (window as any).sent.splice(0));
    const step = {
      id: 'loop',
      title: 'Loop',
      discussion: [],
      transcript: [
        { type: 'write', i: 0, label: 'src/up.ts:4-9', added: 6, removed: 2 },
        { type: 'say', i: 1, html: 'A loop.' },
        { type: 'write', i: 2, label: 'src/zz.ts', added: 0, removed: 0, error: 'nothing left' },
      ],
    };
    const replay = { inferred: true, label: 'main...feat', atEnd: false, comments: [], notShown: [] };
    const base = { parts: undefined, step, play: { playing: true, position: 2, beat: 0, beats: 1, next: 'Skip ›' } };
    await show(model({ ...base, mainIndex: 0, replay }));
    assert.match((await page.textContent('.replay-inferred')) ?? '', /inferred/);
    assert.match((await page.textContent('.t-write .chip')) ?? '', /up\.ts:4-9 \+6 −2/);
    assert.match((await page.textContent('.t-write .error')) ?? '', /nothing left/);
    assert.equal(await page.locator('.review').count(), 0);
    await sent();

    // Commenting stops playback, targets the last block, and a re-render doesn't interrupt typing.
    await page.click('nav button:text-is("💬")');
    assert.deepEqual(await sent(), [{ kind: 'stopToComment' }]);
    await page.keyboard.type('Why no');
    await show(model({ ...base, replay }));
    await page.keyboard.type(' jitter?');
    await page.click('button:text-is("Add comment")');
    assert.deepEqual(await sent(), [{ kind: 'comment', text: 'Why no jitter?', i: 0 }]);
    assert.equal(await page.locator('.comment-box').count(), 0);

    // At the end: what wasn't shown, the comments, and sending them.
    const comments = [{ id: 'c1', where: 'src/up.ts:4-9', text: 'Why no jitter?', sent: false }, { id: 'c0', where: 'Loop', text: 'old', sent: true }];
    const notShown = [{ path: 'package-lock.json', status: 'modified', added: 40, removed: 3 }];
    await show(model({ ...base, replay: { ...replay, atEnd: true, comments, notShown } }));
    await page.click('.review .change-file');
    await page.click('.review .link-btn >> nth=0');
    assert.equal(await page.locator('.review button[title="Delete comment"]').count(), 1, 'sent comments stay');
    await page.fill('textarea[data-key="review-note"]', 'Good');
    await page.click('button:text-is("Send review (1)")');
    assert.deepEqual(await sent(), [{ kind: 'openReplayDiff', path: 'package-lock.json' }, { kind: 'showComment', id: 'c1' }, { kind: 'sendReview', note: 'Good' }]);
    // An ordinary walkthrough has none of this.
    await show(model({ parts: undefined }));
    assert.equal(await page.locator('nav button:text-is("💬")').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
