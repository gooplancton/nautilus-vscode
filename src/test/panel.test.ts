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
  hasNarration: true,
  speaking: false,
  tts: 'os',
  files: [],
  notices: [],
  offers: [],
  questions: [],
  hasSpotlight: true,
  spotlightOff: false,
  steps: [0, 1, 2, 3, 4].map((i) => ({ index: i, title: `s${i}`, complete: i < 2, partStart: i === 2 || i === 4 })),
  parts: parts(1, true),
  step: { id: 'build', title: 'Build', blocks: [{ type: 'markdown', index: 0, html: '<p>Hi</p>' }] },
  ...extra,
});

test('panel: parts header, banner, pip gaps, outline; hop-aware nav; spotlight toggle', { skip: !chromium && 'Playwright not installed' }, async () => {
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

    // Hop-by-hop trace: nav says "Next hop" until the last hop; spotlight toggle posts.
    await show(model({ parts: undefined, traceNav: { hasNext: true, hasPrev: true, hop: 2, count: 4 } }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Prev hop', '🔊 Play', '◉ Spotlight', 'Next hop ›']);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('nav button:text-is("◉ Spotlight")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'toggleSpotlight' }]);
    await show(model({ parts: undefined, spotlightOff: true, traceNav: { hasNext: false, hasPrev: true, hop: 4, count: 4 } }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Prev hop', '🔊 Play', '◯ Spotlight', 'Next ›']);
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

test('panel: editor-area host, side bar placeholder, caption line', { skip: !chromium && 'Playwright not installed' }, async () => {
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

    // A sentence with no matching segment in the panel shows under the step, then hides.
    assert.equal(await page.locator('.caption-line').isVisible(), false);
    await page.evaluate(() => window.postMessage({ kind: 'caption', caption: { block: 9, seg: 0, html: 'Look at <code>charge()</code>.' } }, '*'));
    await page.waitForTimeout(50);
    assert.equal(await page.locator('.caption-line').isVisible(), true);
    assert.equal(await page.textContent('.caption-line'), 'Look at charge().');
    await page.evaluate(() => window.postMessage({ kind: 'caption', caption: null }, '*'));
    await page.waitForTimeout(50);
    assert.equal(await page.locator('.caption-line').isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('panel: history timeline and diff focus links', { skip: !chromium && 'Playwright not installed' }, async () => {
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
    const history = {
      type: 'history',
      index: 0,
      title: 'How retries came to be',
      snippet: 'src/retry.ts:10-24',
      current: 1,
      revisions: [
        { sha: 'aaaaaaa', subject: 'add retry', author: 'ana', when: '2 years ago', added: 8, removed: 0, html: '<p>Added for flaky uploads.</p>' },
        { sha: 'bbbbbbb', subject: 'cap retries', author: 'bo', when: '1 year ago', added: 2, removed: 1 },
        { today: true, subject: 'Today', html: 'Now with jitter.' },
      ],
    };
    const diff = {
      type: 'diff',
      index: 1,
      range: 'main...HEAD',
      label: 'main...HEAD',
      commits: [],
      files: [],
      focus: [{ label: 'src/retry.ts:12-15 (before)', noteHtml: 'the old cap' }, { label: 'src/x.ts:3', error: 'text "zzz" not found' }],
    };
    await show(model({ parts: undefined, step: { id: 's', title: 'S', blocks: [history, diff] }, traceNav: { hasNext: true, hasPrev: true, hop: 2, count: 3, unit: 'revision' } }));
    assert.deepEqual(await page.locator('nav button').allTextContents(), ['‹ Prev revision', '🔊 Play', '◉ Spotlight', 'Next revision ›']);
    assert.equal(await page.textContent('.history .block-label'), 'History · How retries came to be');
    assert.equal(await page.textContent('.history .hop-count'), '2 / 3');
    assert.equal(await page.locator('.revisions .hop').count(), 3);
    assert.match((await page.textContent('.revisions .hop.current')) ?? '', /bbbbbbb\s*cap retries\s*\+2 −1/);
    assert.match((await page.textContent('.revisions .hop:last-child')) ?? '', /Today\s*Now with jitter/);
    await page.evaluate(() => ((window as any).sent = []));
    await page.click('.revisions .hop:first-child');
    await page.click('.diff-focus button:has-text("src/retry.ts")');
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [{ kind: 'hop', block: 0, hop: 0 }, { kind: 'diffFocus', block: 1, focus: 0 }]);
    assert.match((await page.textContent('.diff-focus')) ?? '', /the old cap.*✖ text "zzz" not found/s);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
