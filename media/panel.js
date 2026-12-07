// @ts-check
// Nautilus walkthrough panel. Renders the view model sent by the extension.
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** Draft inputs survive re-renders (the model is re-sent on every change). */
  const drafts = /** @type {Record<string, any>} */ (vscode.getState()?.drafts ?? {});
  let lastStepKey = '';

  const post = (msg) => vscode.postMessage(msg);
  const saveDrafts = () => vscode.setState({ drafts });

  /**
   * Tiny element helper.
   * @param {string} tag
   * @param {Record<string, any>} [props]
   * @param {...any} children
   */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v; // Markdown rendered by the extension (raw HTML disabled)
      else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') /** @type {any} */ (el).value = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const md = (html, cls = 'md') => h('div', { class: cls, html });

  let lastModel = null;
  const rerender = () => lastModel && render(lastModel);

  function render(m) {
    lastModel = m;
    const stepKey = m.loaded ? `${m.title}#${m.step?.id}` : '';
    const scroll = window.scrollY;
    app.replaceChildren(m.elsewhere ? elsewhereView() : m.loaded ? walkthroughView(m) : emptyView(m));
    if (stepKey !== lastStepKey) {
      window.scrollTo(0, 0);
      lastStepKey = stepKey;
    } else {
      window.scrollTo(0, scroll);
    }
  }

  const host = document.body.dataset.host || 'sidebar';

  /** Side bar placeholder while the player is in an editor tab. */
  function elsewhereView() {
    return h(
      'div',
      { class: 'empty' },
      h('p', { class: 'muted' }, 'The walkthrough player is open in the editor area.'),
      h('button', { class: 'secondary', onclick: () => post({ kind: 'openInSidebar' }) }, 'Move it back here'),
    );
  }

  /** In an editor tab: the way back to the side bar. */
  function dockButton() {
    return host === 'editor'
      ? h('button', { class: 'icon', title: 'Move the player back to the side bar', onclick: () => post({ kind: 'openInSidebar' }) }, '⇤')
      : null;
  }

  // ------------------------------------------------------------------ empty

  function emptyView(m) {
    return h(
      'div',
      { class: 'empty' },
      h('h2', {}, 'Nautilus'),
      h('p', {}, 'Interactive walkthroughs of your codebase.'),
      pinBanner(m),
      m.files.length
        ? h(
            'div',
            { class: 'file-list' },
            h('h3', {}, 'Walkthroughs in this workspace'),
            m.files.map((f) => h('button', { class: 'link-btn', onclick: () => post({ kind: 'open', path: f }) }, f)),
          )
        : h('p', { class: 'muted' }, 'No *.walkthrough.json files found yet. Ask your agent to create one (see the Nautilus skill).'),
      h('button', { onclick: () => post({ kind: 'open' }) }, 'Open walkthrough…'),
      agentBadge(m),
    );
  }

  /** True when the learner's actions reach an agent right away. */
  const agentConnected = (m) => !!(m.opencode?.state === 'connected' && m.opencode.link) || m.agentListening;

  function agentBadge(m) {
    const oc = m.opencode;
    if (oc) {
      if (oc.state === 'connected' && oc.link) {
        const name = oc.link.title || oc.link.id;
        return h(
          'button',
          { class: `agent link-chip ${oc.link.busy ? 'busy' : 'on'}`, title: `Linked to opencode session ${oc.link.id}. Click to change.`, onclick: () => post({ kind: 'linkSession' }) },
          h('span', { class: 'dot' }),
          h('span', { class: 'session-name' }, name),
          oc.link.busy ? ' · working…' : ' · idle',
        );
      }
      if (oc.state === 'connected') {
        return h('button', { class: 'agent link-chip', title: `opencode ${oc.version ?? ''}`, onclick: () => post({ kind: 'linkSession' }) }, h('span', { class: 'dot' }), 'Link opencode session');
      }
      if (!m.agentListening) {
        return h(
          'button',
          { class: 'agent link-chip off', title: oc.error ? `opencode: ${oc.error}. Click to retry.` : 'Looking for opencode… Click to retry.', onclick: () => post({ kind: 'retryOpencode' }) },
          h('span', { class: 'dot' }),
          'opencode not running',
        );
      }
    }
    if (!m.mcp && !m.agentListening) return h('div', { class: 'agent off' }, 'No agent connected');
    return h(
      'div',
      { class: `agent ${m.agentListening ? 'on' : ''}`, title: m.mcp ?? '' },
      h('span', { class: 'dot' }),
      m.agentListening ? 'Agent listening' : 'Agent not listening',
    );
  }

  /** "Waiting for…" text, aware of how the agent is connected. */
  function waitingText(m, what) {
    const link = m.opencode?.state === 'connected' && m.opencode.link;
    if (link) return link.busy ? `⏳ Sent to your agent in opencode. It's working on it…` : `⏳ Sent to your agent in opencode.`;
    return `⏳ Waiting for your agent to ${what}…`;
  }

  // ----------------------------------------------------------- walkthrough

  function walkthroughView(m) {
    const step = m.step;
    const d = step?.detour;
    const header = h(
      'header',
      {},
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'wt-title', title: m.file ?? '' }, m.task ? h('span', { class: 'task-tag' }, 'Task') : null, m.title),
        dockButton(),
        h('button', { class: 'icon', title: 'Close walkthrough', onclick: () => post({ kind: 'close' }) }, '✕'),
      ),
      h(
        'div',
        { class: 'progress', title: `Step ${m.mainIndex + 1} of ${m.count}` },
        m.steps.map((s) =>
          h('button', {
            class: `pip ${s.partStart ? 'part-start' : ''} ${s.index === m.index ? 'current' : ''} ${s.complete ? 'done' : ''} ${s.detour ? 'detour' : ''} ${s.ephemeral ? 'live' : ''} ${s.status ? `st-${s.status}` : ''}`,
            title: s.title,
            onclick: () => post({ kind: 'nav', target: s.index }),
          }),
        ),
      ),
      h(
        'div',
        { class: 'row meta' },
        h(
          'span',
          { class: 'position' },
          m.parts ? partLabel(m.parts) : null,
          d ? `Step ${m.mainIndex + 1} / ${m.count} · detour ${d.position}/${d.count}` : `Step ${m.mainIndex + 1} / ${m.count}`,
        ),
        agentBadge(m),
      ),
      m.parts && outlineOpen ? outlineView(m) : null,
    );

    if (!step) {
      return h('div', {}, header, pinBanner(m), h('p', { class: 'muted' }, 'This walkthrough has no steps yet.'));
    }

    const blocks = step.blocks.map((b) => blockView(b, step, m));
    const backLabel = d?.returnTitle ? `↩ Back to “${d.returnTitle}”` : '↩ Back to the main path';
    const tn = m.traceNav;
    const nextLabel = tn?.hasNext
      ? `Next ${tn.unit ?? 'hop'} ›`
      : d
        ? d.position === d.count ? 'Done ↩' : m.stepComplete ? 'Next ›' : 'Skip ›'
        : m.isLast ? 'Finish ✓' : m.stepComplete ? 'Next ›' : 'Skip ›';
    const nav = h(
      'nav',
      {},
      h('button', { class: 'secondary', disabled: !d && m.isFirst && !tn?.hasPrev, onclick: () => post({ kind: 'nav', target: 'prev' }) }, tn?.hasPrev ? `‹ Prev ${tn.unit ?? 'hop'}` : '‹ Back'),
      m.hasNarration
        ? h(
            'button',
            { class: 'secondary', title: m.speaking ? 'Stop narration' : `Replay narration (${m.tts})`, onclick: () => post({ kind: m.speaking ? 'stopSpeaking' : 'speak' }) },
            m.speaking ? '■ Stop' : '🔊 Play',
          )
        : null,
      m.hasSpotlight
        ? h(
            'button',
            {
              class: `secondary toggle ${m.spotlightOff ? 'off' : 'on'}`,
              title: m.spotlightOff ? 'Spotlight is off: turn it back on (Ctrl/Cmd+Alt+L)' : 'Turn the spotlight off to look around the surrounding code (Ctrl/Cmd+Alt+L)',
              'aria-pressed': m.spotlightOff ? 'false' : 'true',
              onclick: () => post({ kind: 'toggleSpotlight' }),
            },
            m.spotlightOff ? '◯ Spotlight' : '◉ Spotlight',
          )
        : null,
      h(
        'button',
        {
          onclick: () => post({ kind: 'nav', target: 'next' }),
          title: d && d.position === d.count ? backLabel : m.stepComplete ? '' : 'You have unfinished quizzes/exercises on this step',
        },
        nextLabel,
      ),
    );

    return h(
      'div',
      {},
      header,
      pinBanner(m),
      noticesView(m),
      d ? detourBanner(d, backLabel) : null,
      m.parts?.isPartStart ? partBanner(m.parts) : null,
      h('h2', { class: `step-title ${d ? 'in-detour' : ''}` }, step.title),
      m.mainIndex === 0 && !d && m.description ? md(m.description, 'md description') : null,
      blocks,
      step.task ? taskView(step, m) : null,
      d && !d.kept && d.position === d.count ? keepView(d) : null,
      nav,
      h('div', { class: 'caption-line', hidden: true }),
      m.ttsStatus ? h('div', { class: 'muted small tts-status' }, `🔊 ${m.ttsStatus}`) : null,
      offersView(m),
      questionsView(m),
    );
  }

  /** The walkthrough's pinned commit vs what is checked out. */
  function pinBanner(m) {
    const p = m.pin;
    const back = m.pinReturn
      ? h(
          'button',
          {
            class: 'secondary',
            title: m.pinReturn.stashed ? 'Your stashed changes are put back too' : '',
            onclick: () => post({ kind: 'returnFromPin' }),
          },
          `↩ Return to ${m.pinReturn.to}`,
        )
      : null;
    const dismiss = h('button', { class: 'icon', title: 'Dismiss', onclick: () => post({ kind: 'dismissPin' }) }, '✕');
    if (!p || p.state === 'match') {
      if (!back) return null;
      return h(
        'div',
        { class: 'pin pin-detached' },
        h('span', { class: 'pin-text' }, `📌 On ${p?.short ?? 'the walkthrough’s commit'} (detached HEAD)${m.pinReturn.stashed ? '; your changes are stashed' : ''}.`),
        back,
      );
    }
    const checkout = h(
      'button',
      { class: p.state === 'changed' ? '' : 'secondary', title: `git checkout --detach ${p.short}`, onclick: () => post({ kind: 'checkoutPin' }) },
      `Check out ${p.short}`,
    );
    if (p.state === 'missing') {
      return h(
        'div',
        { class: 'pin pin-missing' },
        h('span', { class: 'pin-text' }, `📌 ${p.summary}`),
        h('button', { class: 'secondary', title: 'git fetch --all', onclick: () => post({ kind: 'fetchPin' }) }, 'Fetch'),
        dismiss,
      );
    }
    return h(
      'div',
      { class: `pin pin-${p.state}` },
      h('span', { class: 'pin-text', title: p.changed.join('\n') }, `📌 ${p.summary}`),
      checkout,
      back,
      dismiss,
    );
  }

  function noticesView(m) {
    if (!m.notices?.length) return null;
    return h(
      'div',
      { class: 'notices' },
      m.notices.map((n) =>
        h(
          'div',
          { class: `notice ${n.kind}` },
          h('span', { class: 'notice-text' }, n.kind === 'detour' ? `↪ ${n.text}` : `✎ ${n.text}`),
          n.detourId ? h('button', { onclick: () => post({ kind: 'takeDetour', detourId: n.detourId }) }, 'Take it') : null,
          h('button', { class: 'secondary', title: 'Dismiss', onclick: () => post({ kind: 'dismissNotice', id: n.id }) }, n.detourId ? 'Later' : '✕'),
        ),
      ),
    );
  }

  function detourBanner(d, backLabel) {
    return h(
      'div',
      { class: 'detour-banner' },
      h('div', { class: 'detour-label' }, `↪ Detour · ${d.title}`),
      d.question ? h('div', { class: 'detour-q' }, `You asked: “${d.question}”`) : null,
      h('button', { class: 'link-btn detour-back', onclick: () => post({ kind: 'returnFromDetour' }) }, backLabel),
    );
  }

  function keepView(d) {
    return h(
      'div',
      { class: 'keep' },
      h('span', { class: 'muted small' }, 'Your agent made this detour for you. Keep it in the walkthrough for whoever comes next?'),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => post({ kind: 'keepDetour', detourId: d.id }) }, 'Keep'),
        h('button', { class: 'secondary', onclick: () => post({ kind: 'dropDetour', detourId: d.id }) }, 'Discard'),
      ),
    );
  }

  function offersView(m) {
    if (!m.offers?.length) return null;
    return h(
      'section',
      { class: 'offers' },
      h('div', { class: 'block-label' }, 'Side trips from here'),
      m.offers.map((o) =>
        h(
          'button',
          { class: 'offer', title: o.question ? `Answers: ${o.question}` : '', onclick: () => post({ kind: 'takeDetour', detourId: o.id }) },
          h('span', {}, `↪ ${o.title}`),
          h('span', { class: 'muted small' }, ` · ${o.count} step${o.count > 1 ? 's' : ''}${o.kept ? '' : ' · new'}`),
        ),
      ),
    );
  }

  function blockView(b, step, m) {
    switch (b.type) {
      case 'narrate':
        if (!b.segments) return h('section', { class: 'block narrate' }, md(b.html));
        // Sentence spans, so the one being spoken can be highlighted.
        return h(
          'section',
          { class: 'block narrate md' },
          paragraphsOf(b.segments).map((para) =>
            h('p', {}, para.map(({ seg, i }) => [h('span', { class: 'seg', 'data-block': b.index, 'data-seg': i, html: seg.html }), ' '])),
          ),
        );
      case 'markdown':
        return h('section', { class: 'block' }, md(b.html));
      case 'spotlight':
      case 'highlight':
        return h(
          'section',
          { class: 'block locs' },
          b.targets.map((t, ti) =>
            h(
              'div',
              { class: 'loc' },
              h('button', { class: 'chip', title: 'Show in editor', onclick: () => post({ kind: 'reveal', block: b.index, target: ti }) }, `📍 ${t.label}`),
              t.note ? h('span', { class: 'note' }, t.note) : null,
              t.warning ? h('div', { class: 'warn' }, `⚠ ${t.warning}`) : null,
              t.error ? h('div', { class: 'error' }, `✖ ${t.error}`) : null,
            ),
          ),
        );
      case 'quiz':
        return quizView(b, step, m);
      case 'exercise':
        return exerciseView(b, step, m);
      case 'decision':
        return decisionView(b);
      case 'diagram':
        return diagramView(b);
      case 'trace':
        return traceView(b);
      case 'diff':
        return diffView(b);
      case 'history':
        return historyView(b);
      case 'command':
        return h(
          'section',
          { class: 'block command' },
          h('button', { class: 'secondary', title: b.command, onclick: () => post({ kind: 'runCommand', block: b.index }) }, `▶ ${b.label}`),
          h('code', {}, b.command),
        );
      default:
        return h('section', { class: 'block muted' }, `Unknown block type ${b.type}`);
    }
  }

  /** Group segments into paragraphs (each keeps its index within the block). */
  function paragraphsOf(segments) {
    const out = [];
    segments.forEach((seg, i) => {
      if (seg.paragraph || !out.length) out.push([]);
      out[out.length - 1].push({ seg, i });
    });
    return out;
  }

  // --------------------------------------------------------------- parts

  let outlineOpen = false;

  function partLabel(p) {
    const cur = p.parts[p.current];
    return h(
      'span',
      { class: 'part-label' },
      `Part ${p.current + 1} of ${p.count}`,
      cur?.name ? ' · ' : '',
      cur?.name
        ? h('button', { class: 'link-btn part-name', title: 'Show all parts', 'aria-expanded': String(outlineOpen), onclick: () => { outlineOpen = !outlineOpen; rerender(); } }, `${cur.name} ${outlineOpen ? '▴' : '▾'}`)
        : h('button', { class: 'link-btn part-name', title: 'Show all parts', onclick: () => { outlineOpen = !outlineOpen; rerender(); } }, outlineOpen ? '▴' : '▾'),
      ' · ',
    );
  }

  function partBanner(p) {
    const cur = p.parts[p.current];
    return h('div', { class: 'part-banner' }, h('span', { class: 'part-num' }, `Part ${p.current + 1}`), cur?.name ? h('span', {}, cur.name) : null);
  }

  function outlineView(m) {
    return h(
      'ol',
      { class: 'outline' },
      m.parts.parts.map((p) =>
        h(
          'li',
          { class: `outline-part ${p.current ? 'current' : ''}` },
          h('div', { class: 'outline-part-name' }, p.name ?? `Part ${p.index + 1}`),
          h(
            'ol',
            {},
            p.steps.map((st) =>
              h(
                'li',
                { class: `outline-step ${st.current ? 'current' : ''} ${st.complete ? 'done' : ''}` },
                h('button', { class: 'link-btn', onclick: () => { outlineOpen = false; post({ kind: 'nav', target: st.index }); } }, st.title),
              ),
            ),
          ),
        ),
      ),
    );
  }

  // ------------------------------------------------------------ diagrams

  const SCRIPT_NONCE = /** @type {HTMLScriptElement} */ (document.currentScript)?.nonce ?? '';
  /** Rendered SVG by Mermaid source (the model is re-rendered often). */
  const svgCache = new Map();
  let mermaidReady;

  function loadMermaid() {
    mermaidReady ??= new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = document.body.dataset.mermaid ?? '';
      el.nonce = SCRIPT_NONCE;
      el.onload = () => {
        const dark = document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
        // @ts-ignore
        window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default', fontFamily: getComputedStyle(document.body).fontFamily });
        // @ts-ignore
        resolve(window.mermaid);
      };
      el.onerror = () => reject(new Error('could not load the diagram renderer'));
      document.head.append(el);
    });
    return mermaidReady;
  }

  let diagramSeq = 0;
  function diagramView(b) {
    const box = h('div', { class: 'diagram-svg', 'data-block': b.index }, h('div', { class: 'muted small' }, 'Rendering diagram…'));
    const cached = svgCache.get(b.mermaid);
    const attach = (svg) => {
      box.innerHTML = svg;
      // Clickable nodes: the ones with a code link.
      for (const node of box.querySelectorAll('g.node, g.actor, g[id*="flowchart-"]')) {
        const id = nodeId(node);
        if (id && b.links.includes(id)) {
          node.classList.add('linked');
          node.addEventListener('click', () => post({ kind: 'diagramNode', block: b.index, node: id }));
        }
      }
      applyCaption();
    };
    if (cached) {
      attach(cached);
    } else {
      loadMermaid()
        .then((mermaid) => mermaid.render(`nautilus-diagram-${++diagramSeq}`, b.mermaid))
        .then(({ svg }) => {
          svgCache.set(b.mermaid, svg);
          attach(svg);
        })
        .catch((e) => {
          box.replaceChildren(h('div', { class: 'error' }, `✖ Diagram error: ${String(e?.message ?? e).split('\n')[0]}`), h('pre', {}, b.mermaid));
        });
    }
    return h('section', { class: 'block diagram' }, box, b.captionHtml ? md(b.captionHtml, 'md muted small diagram-caption') : null);
  }

  /**
   * Mermaid node ids: data-id when present, else parsed from the element id,
   * which Mermaid prefixes with the render id: "<render>-flowchart-<id>-<n>"
   * (also classId-… for class diagrams, state-… for state diagrams).
   */
  function nodeId(node) {
    return node.getAttribute('data-id') || /(?:^|-)(?:flowchart|classId|state)-(.+?)-\d+$/.exec(node.id)?.[1] || null;
  }

  function focusNodes(nodes) {
    for (const box of document.querySelectorAll('.diagram-svg')) {
      box.classList.toggle('focusing', !!nodes?.length);
      for (const node of box.querySelectorAll('g.node, g[id*="flowchart-"]')) {
        node.classList.toggle('nfocus', !!nodes?.includes(nodeId(node)));
      }
    }
  }

  // --------------------------------------------------------------- traces

  function traceView(b) {
    return h(
      'section',
      { class: 'block trace' },
      h('div', { class: 'block-label' }, b.title ? `Trace · ${b.title}` : 'Trace'),
      h(
        'div',
        { class: 'trace-controls' },
        h('button', { class: 'secondary', disabled: b.current === 0, title: 'Previous hop', onclick: () => post({ kind: 'prevHop', block: b.index }) }, '‹'),
        h('span', { class: 'hop-count' }, `Hop ${b.current + 1} / ${b.hops.length}`),
        h('button', { disabled: b.current >= b.hops.length - 1, onclick: () => post({ kind: 'nextHop', block: b.index }) }, 'Next hop ›'),
        h('button', { class: 'secondary', title: 'Play every hop in one go', onclick: () => post({ kind: 'playTrace', block: b.index }) }, '▶ Play all'),
      ),
      h(
        'ol',
        { class: 'hops' },
        b.hops.map((hp, i) =>
          h(
            'li',
            { class: `hop seg ${i === b.current ? 'current' : ''}`, 'data-block': b.index, 'data-seg': i, 'data-hop': i, onclick: () => post({ kind: 'hop', block: b.index, hop: i }) },
            md(hp.html, 'md inline'),
            hp.label ? h('div', { class: 'hop-loc' }, hp.label) : null,
            hp.warning ? h('div', { class: 'warn' }, `⚠ ${hp.warning}`) : null,
            hp.error ? h('div', { class: 'error' }, `✖ ${hp.error}`) : null,
          ),
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- diffs

  function diffView(b) {
    const parts = [h('div', { class: 'block-label' }, `Diff · ${b.label ?? b.range}`)];
    if (b.noteHtml) parts.push(md(b.noteHtml));
    if (b.loading) parts.push(h('div', { class: 'muted small' }, 'Loading…'));
    if (b.error) parts.push(h('div', { class: 'error' }, `✖ ${b.error}`));
    if (b.focus?.length) {
      parts.push(
        h('ul', { class: 'diff-focus' }, b.focus.map((f, i) =>
          h('li', {},
            h('button', { class: 'link-btn', title: 'Show this part of the diff', onclick: () => post({ kind: 'diffFocus', block: b.index, focus: i }) }, `◎ ${f.label}`),
            f.noteHtml ? h('span', { class: 'muted small' }, ' — ', md(f.noteHtml, 'md inline')) : null,
            f.warning ? h('div', { class: 'warn' }, `⚠ ${f.warning}`) : null,
            f.error ? h('div', { class: 'error' }, `✖ ${f.error}`) : null,
          ))),
      );
    }
    if (b.commits.length) {
      parts.push(
        h('details', { class: 'commits', open: b.commits.length <= 3 }, h('summary', {}, `${b.commits.length} commit${b.commits.length > 1 ? 's' : ''}`),
          h('ul', {}, b.commits.map((c) => h('li', {}, h('code', {}, c.sha), ' ', c.subject, h('span', { class: 'muted small' }, ` · ${c.author}, ${c.when}`))))),
      );
    }
    for (const f of b.files) {
      parts.push(
        h(
          'details',
          { class: 'diff-file', open: b.files.length <= 2 },
          h(
            'summary',
            {},
            h('span', { class: 'change-path' }, `${f.status === 'added' ? '+ ' : f.status === 'deleted' ? '− ' : ''}${f.path}`),
            h('span', { class: 'change-stat' }, h('span', { class: 'plus' }, `+${f.added}`), ' ', h('span', { class: 'minus' }, `−${f.removed}`)),
            h('button', { class: 'link-btn open-diff', onclick: (e) => { e.preventDefault(); post({ kind: 'openRangeDiff', block: b.index, path: f.path }); } }, 'Open diff'),
          ),
          h('pre', { class: 'hunks' }, f.preview.map((l) => h('div', { class: `dl d-${l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '@' ? 'hunk' : 'ctx'}` }, l.t === '@' ? l.text : `${l.t}${l.text}`))),
        ),
      );
    }
    if (!b.loading && !b.error && !b.files.length) parts.push(h('div', { class: 'muted small' }, 'No changes in this range.'));
    return h('section', { class: 'block diff' }, parts);
  }

  // ------------------------------------------------------------- history

  function historyView(b) {
    const parts = [h('div', { class: 'block-label' }, b.title ? `History · ${b.title}` : `History · ${b.snippet}`)];
    if (b.title) parts.push(h('div', { class: 'hop-loc' }, b.snippet));
    if (b.loading) parts.push(h('div', { class: 'muted small' }, 'Reading the history…'));
    if (b.error) parts.push(h('div', { class: 'error' }, `✖ ${b.error}`));
    if (b.revisions.length > 1) {
      parts.push(
        h(
          'div',
          { class: 'trace-controls' },
          h('button', { class: 'secondary', disabled: b.current === 0, title: 'Previous revision', onclick: () => post({ kind: 'prevHop', block: b.index }) }, '‹'),
          h('span', { class: 'hop-count' }, `${b.current + 1} / ${b.revisions.length}`),
          h('button', { disabled: b.current >= b.revisions.length - 1, onclick: () => post({ kind: 'nextHop', block: b.index }) }, 'Next revision ›'),
          h('button', { class: 'secondary', title: 'Play every revision in one go', onclick: () => post({ kind: 'playTrace', block: b.index }) }, '▶ Play all'),
        ),
      );
    }
    if (b.revisions.length) {
      parts.push(
        h(
          'ol',
          { class: 'hops revisions' },
          b.revisions.map((r, i) =>
            h(
              'li',
              { class: `hop seg ${i === b.current ? 'current' : ''}`, 'data-block': b.index, 'data-seg': i, 'data-hop': i, onclick: () => post({ kind: 'hop', block: b.index, hop: i }) },
              r.today
                ? h('div', { class: 'rev-head' }, h('strong', {}, 'Today'))
                : h(
                    'div',
                    { class: 'rev-head' },
                    r.sha ? h('code', {}, r.sha) : null,
                    ' ',
                    h('span', { class: 'rev-subject' }, r.subject ?? ''),
                    r.added !== undefined ? h('span', { class: 'change-stat' }, ' ', h('span', { class: 'plus' }, `+${r.added}`), ' ', h('span', { class: 'minus' }, `−${r.removed}`)) : null,
                  ),
              r.author || r.when ? h('div', { class: 'muted small' }, [r.author, r.when].filter(Boolean).join(', ')) : null,
              r.html ? md(r.html, 'md inline') : null,
              r.warning ? h('div', { class: 'warn' }, `⚠ ${r.warning}`) : null,
              r.error ? h('div', { class: 'error' }, `✖ ${r.error}`) : null,
            ),
          ),
        ),
      );
    }
    return h('section', { class: 'block history' }, parts);
  }

  // ---------------------------------------------------------- decisions

  function decisionView(b) {
    const key = `decision:${b.id}`;
    const draft = drafts[key] ?? {};
    const chosen = b.answer?.choice;
    const body = [h('div', { class: 'block-label' }, 'Decision'), md(b.questionHtml)];
    const pick = (choice) => {
      const comment = drafts[key]?.comment;
      post({ kind: 'decide', decisionId: b.id, choice, comment });
    };
    body.push(
      h(
        'div',
        { class: 'options' },
        b.options.map((o) =>
          h(
            'button',
            {
              class: `choice ${chosen === o.label ? 'chosen' : ''}`,
              disabled: b.locked,
              onclick: () => pick(o.label),
            },
            h('span', { class: 'choice-label' }, o.label, o.recommended ? h('span', { class: 'rec' }, 'recommended') : null),
            o.detailHtml ? md(o.detailHtml, 'md choice-detail') : null,
          ),
        ),
      ),
    );
    if (b.allowOther && !b.locked) {
      const ta = h('textarea', {
        rows: 2,
        placeholder: 'Another option, or a note for your choice…',
        value: draft.comment ?? b.answer?.comment ?? '',
        oninput: (e) => { drafts[key] = { ...drafts[key], comment: e.target.value }; saveDrafts(); },
      });
      body.push(ta, h('button', { class: 'secondary', onclick: () => {
        const text = /** @type {HTMLTextAreaElement} */ (ta).value.trim();
        if (text) post({ kind: 'decide', decisionId: b.id, choice: chosen && !b.options.some((o) => o.label === text) ? chosen : text, comment: text });
      } }, chosen ? 'Update note' : 'Use this instead'));
    }
    if (chosen) body.push(h('div', { class: 'status ok' }, `✓ ${chosen}`));
    return h('section', { class: 'block decision' }, body);
  }

  // -------------------------------------------------------- guided tasks

  const AUTHORS = { agent: '🤖 agent writes', you: '✍ you write', pair: '🤝 pair' };
  const NEXT_AUTHOR = { agent: 'you', you: 'pair', pair: 'agent' };
  const STATUS = {
    planned: ['○', 'planned'],
    agent_working: ['◐', 'agent working'],
    awaiting_review: ['●', 'ready for review'],
    your_turn: ['✍', 'your turn'],
    agent_reviewing: ['◐', 'agent reviewing'],
    done: ['✓', 'done'],
  };

  function taskView(step, m) {
    const t = step.task;
    if (t.role === 'plan') return planView(m);
    if (t.role === 'wrapup') return wrapupView(step, m);
    return buildView(step, m);
  }

  function planView(m) {
    const task = m.task;
    const planning = task.phase === 'planning';
    const list = h(
      'ol',
      { class: 'plan-steps' },
      task.steps.map((st) =>
        h(
          'li',
          { class: `plan-step st-${st.status}` },
          h(
            'div',
            { class: 'row' },
            h('button', { class: 'link-btn plan-step-title', onclick: () => post({ kind: 'nav', target: st.id }) }, st.title),
            planning && st.status === 'planned'
              ? h('button', { class: `author-chip a-${st.author}`, title: 'Click to change who writes this step', onclick: () => post({ kind: 'setAuthor', stepId: st.id, author: NEXT_AUTHOR[st.author] }) }, AUTHORS[st.author])
              : h('span', { class: `author-chip a-${st.author} static` }, AUTHORS[st.author]),
          ),
          md(st.summaryHtml, 'md plan-summary'),
          !planning ? h('div', { class: 'muted small' }, `${STATUS[st.status]?.[0] ?? ''} ${STATUS[st.status]?.[1] ?? ''}`) : null,
        ),
      ),
    );
    const parts = [h('div', { class: 'block-label' }, `Plan · ${task.steps.length} steps`), list];
    if (!task.git) parts.push(h('div', { class: 'warn' }, '⚠ This workspace is not a git repository: step diffs and reverts are unavailable.'));
    if (planning) {
      const key = 'plan-comment';
      const ta = h('textarea', {
        rows: 2,
        placeholder: 'Comments on the plan (optional for approval, required to request changes)…',
        value: drafts[key] ?? '',
        oninput: (e) => { drafts[key] = e.target.value; saveDrafts(); },
      });
      const open = task.openDecisions.length;
      parts.push(
        ta,
        open ? h('div', { class: 'muted small' }, `Make ${open} decision${open > 1 ? 's' : ''} above first.`) : null,
        h(
          'div',
          { class: 'actions' },
          h('button', { disabled: open > 0, onclick: () => { post({ kind: 'approvePlan', comment: /** @type {any} */ (ta).value.trim() || undefined }); delete drafts[key]; saveDrafts(); } }, 'Approve plan & start'),
          h('button', { class: 'secondary', onclick: () => {
            const c = /** @type {any} */ (ta).value.trim();
            if (c) { post({ kind: 'requestPlanChanges', comment: c }); delete drafts[key]; saveDrafts(); }
          } }, 'Request changes'),
        ),
      );
    } else {
      parts.push(h('div', { class: 'status ok' }, task.phase === 'done' ? '✓ Task complete' : '✓ Plan approved'));
    }
    return h('section', { class: 'block task-plan' }, parts);
  }

  function changeList(step, files, title) {
    if (!files?.length) return null;
    return h(
      'div',
      { class: 'changes' },
      h('div', { class: 'block-label' }, title),
      files.map((f) =>
        h(
          'button',
          { class: `change-file ${f.status}`, title: 'Open diff', onclick: () => post({ kind: 'openDiff', stepId: step.id, path: f.path }) },
          h('span', { class: 'change-path' }, `${f.status === 'added' ? '+ ' : f.status === 'deleted' ? '− ' : ''}${f.path}`),
          h('span', { class: 'change-stat' }, h('span', { class: 'plus' }, `+${f.added}`), ' ', h('span', { class: 'minus' }, `−${f.removed}`)),
        ),
      ),
    );
  }

  function buildView(step, m) {
    const t = step.task;
    const linked = m.opencode?.state === 'connected' && m.opencode.link;
    const banner = {
      planned: m.task.phase === 'planning' ? 'Planned. Approve the plan to start.' : 'Planned. Your agent starts it after the current step.',
      agent_working: linked?.busy ? '🤖 Your agent is writing this step…' : '🤖 Waiting for your agent to write this step.',
      awaiting_review: '👀 Review this change, then approve it or ask for changes.',
      your_turn: t.author === 'pair' ? '✍ Your turn: complete the TODOs in the skeleton, then submit.' : '✍ Your turn: implement this step, then submit it for review.',
      agent_reviewing: '⏳ Your agent is reviewing your change…',
      done: '✓ Done',
    }[t.status];
    const parts = [h('div', { class: `task-banner st-${t.status}` }, h('span', { class: `author-chip a-${t.author} static` }, AUTHORS[t.author]), ' ', banner)];
    parts.push(changeList(step, t.change, t.live ? 'Your changes so far (on save)' : t.status === 'done' ? 'Change' : 'Changed files'));
    if (t.thread.length) {
      parts.push(h('div', { class: 'thread' }, t.thread.map((c) => h('div', { class: `comment from-${c.from}` }, h('strong', {}, c.from === 'you' ? 'You' : 'Agent'), md(c.html)))));
    }
    const key = `task:${step.id}`;
    const ta = (placeholder) => h('textarea', {
      rows: 2,
      placeholder,
      value: drafts[key] ?? '',
      oninput: (e) => { drafts[key] = e.target.value; saveDrafts(); },
    });
    const take = (el) => { const v = /** @type {any} */ (el).value.trim(); delete drafts[key]; saveDrafts(); return v; };
    if (t.status === 'awaiting_review') {
      const box = ta('What should change? (for "Request changes")');
      parts.push(
        box,
        h(
          'div',
          { class: 'actions' },
          h('button', { onclick: () => post({ kind: 'approveStep' }) }, 'Approve ✓'),
          h('button', { class: 'secondary', onclick: () => { const c = take(box); if (c) post({ kind: 'requestChanges', comment: c }); } }, 'Request changes'),
          h('button', { class: 'secondary danger', title: "Restore the step's files to how they were before it", onclick: () => post({ kind: 'revertStep', comment: take(box) || undefined }) }, 'Revert step'),
        ),
      );
    } else if (t.status === 'your_turn') {
      const box = ta('Optional note for your reviewer…');
      parts.push(
        t.files?.length ? h('div', { class: 'muted small' }, `Expected files: ${t.files.join(', ')}`) : null,
        box,
        h(
          'div',
          { class: 'actions' },
          h('button', { onclick: () => post({ kind: 'submitStep', note: take(box) || undefined }) }, 'Submit for review'),
          h('button', { class: 'secondary danger', title: "Restore the step's files to how they were before it", onclick: () => post({ kind: 'revertStep', comment: take(box) || undefined }) }, 'Revert step'),
        ),
      );
    }
    return h('section', { class: 'block task-step' }, parts);
  }

  function wrapupView(step, m) {
    return h(
      'section',
      { class: 'block task-step' },
      changeList(step, step.task.change, 'Everything this task changed'),
      m.task.prDescription
        ? h(
            'div',
            { class: 'pr' },
            h('div', { class: 'row' }, h('div', { class: 'block-label' }, 'PR description'), h('button', { class: 'secondary', onclick: () => post({ kind: 'copyPr' }) }, 'Copy')),
            h('pre', {}, m.task.prDescription),
          )
        : null,
    );
  }

  function quizView(b, step, m) {
    const p = b.progress;
    const draftKey = `quiz:${step.id}:${b.index}`;
    const answered = !!p;
    const body = [h('div', { class: 'block-label' }, b.kind === 'free' ? 'Question' : b.kind === 'multiple' ? 'Quiz · select all that apply' : 'Quiz'), md(b.questionHtml)];

    if (b.kind === 'free') {
      const ta = h('textarea', {
        rows: 4,
        placeholder: 'Your answer…',
        value: drafts[draftKey] ?? p?.text ?? '',
        oninput: (e) => { drafts[draftKey] = e.target.value; saveDrafts(); },
      });
      body.push(ta);
      if (p?.status === 'awaiting-grade') body.push(h('div', { class: 'status pending' }, waitingText(m, 'grade this answer')));
      body.push(
        h('button', {
          onclick: () => {
            const text = /** @type {HTMLTextAreaElement} */ (ta).value.trim();
            if (text) post({ kind: 'quiz', block: b.index, text });
          },
        }, answered ? 'Resubmit' : 'Submit answer'),
      );
    } else {
      const sel = new Set(drafts[draftKey] ?? p?.selected ?? []);
      const multiple = b.kind === 'multiple';
      body.push(
        h(
          'div',
          { class: 'options' },
          b.options.map((o, i) => {
            const chosen = (p?.selected ?? []).includes(i);
            const cls = answered ? (o.correct ? 'correct' : chosen ? 'wrong' : '') : '';
            return h(
              'label',
              { class: `option ${cls}` },
              h('input', {
                type: multiple ? 'checkbox' : 'radio',
                name: draftKey,
                checked: sel.has(i),
                onchange: (e) => {
                  if (!multiple) sel.clear();
                  e.target.checked ? sel.add(i) : sel.delete(i);
                  drafts[draftKey] = [...sel];
                  saveDrafts();
                },
              }),
              md(o.html, 'md inline'),
              answered && o.explainHtml && (chosen || o.correct) ? md(o.explainHtml, 'md explain') : null,
            );
          }),
        ),
      );
      body.push(h('button', { onclick: () => post({ kind: 'quiz', block: b.index, selected: [...sel] }) }, answered ? 'Try again' : 'Check answer'));
    }

    if (p && p.correct !== undefined && p.status !== 'awaiting-grade') {
      body.push(h('div', { class: `status ${p.correct ? 'ok' : 'bad'}` }, p.correct ? '✓ Correct' : '✗ Not quite'));
    }
    if (p?.feedbackHtml) body.push(md(p.feedbackHtml, 'md feedback'));
    if (b.answerHtml) body.push(h('details', {}, h('summary', {}, 'Reference answer'), md(b.answerHtml)));
    return h('section', { class: 'block quiz' }, body);
  }

  function exerciseView(b, step, m) {
    const p = b.progress;
    const noteKey = `ex:${step.id}:${b.index}`;
    const body = [
      h('div', { class: 'block-label' }, 'Exercise'),
      md(b.promptHtml),
      b.files.length
        ? h('div', { class: 'files' }, b.files.map((f) => h('button', { class: 'chip', onclick: () => post({ kind: 'link', href: f }) }, `📄 ${f}`)))
        : null,
    ];
    for (const hint of b.hintsHtml) body.push(h('div', { class: 'hint' }, h('strong', {}, '💡 Hint'), md(hint)));
    const statusText = {
      todo: null,
      submitted: waitingText(m, 'review it'),
      passed: '✓ Passed',
      failed: '✗ Needs another look',
      done: '✓ Marked as done',
    }[p.status];
    if (statusText) body.push(h('div', { class: `status ${p.status === 'passed' || p.status === 'done' ? 'ok' : p.status === 'failed' ? 'bad' : 'pending'}` }, statusText));
    if (p.feedbackHtml) body.push(md(p.feedbackHtml, 'md feedback'));
    if ((p.status === 'submitted') && !agentConnected(m)) {
      body.push(
        h('div', { class: 'muted small' }, 'Your agent is not listening right now. ',
          h('button', { class: 'link-btn', onclick: () => post({ kind: 'copyAgentPrompt', block: b.index }) }, 'Copy a prompt'),
          ' to paste into your agent.'),
      );
    }
    if (b.solutionHtml) body.push(h('details', { open: true }, h('summary', {}, 'Reference solution'), md(b.solutionHtml)));

    const note = h('textarea', {
      rows: 2,
      placeholder: b.grading === 'agent' ? 'Optional note for the reviewer…' : 'Optional note…',
      value: drafts[noteKey] ?? '',
      oninput: (e) => { drafts[noteKey] = e.target.value; saveDrafts(); },
    });
    const actions = h(
      'div',
      { class: 'actions' },
      h('button', {
        onclick: () => {
          post({ kind: 'submitExercise', block: b.index, note: /** @type {HTMLTextAreaElement} */ (note).value.trim() || undefined });
          delete drafts[noteKey];
          saveDrafts();
        },
      }, b.grading === 'agent' ? (p.attempts ? 'Resubmit for review' : 'Submit for review') : 'Mark as done'),
      b.hasMoreHints ? h('button', { class: 'secondary', onclick: () => post({ kind: 'hint', block: b.index }) }, 'Hint') : null,
      b.canRevealSolution ? h('button', { class: 'secondary', onclick: () => post({ kind: 'solution', block: b.index }) }, 'Show solution') : null,
    );
    if (p.status !== 'passed' && p.status !== 'done') body.push(note, actions);
    return h('section', { class: 'block exercise' }, body);
  }

  function questionsView(m) {
    const key = 'ask';
    const ta = h('textarea', {
      rows: 2,
      placeholder: agentConnected(m) ? 'Ask your agent about this step…' : 'Ask a question (your agent picks it up when it connects)…',
      value: drafts[key] ?? '',
      oninput: (e) => { drafts[key] = e.target.value; saveDrafts(); },
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(false);
      },
    });
    function send(detour) {
      const text = /** @type {HTMLTextAreaElement} */ (ta).value.trim();
      if (!text) return;
      post({ kind: 'ask', text, detour });
      delete drafts[key];
      saveDrafts();
    }
    return h(
      'section',
      { class: 'qa' },
      m.questions.map((q) =>
        h(
          'div',
          { class: 'qa-item' },
          h('div', { class: 'q' }, h('strong', {}, 'You: '), q.text),
          q.answerHtml ? md(q.answerHtml, 'md a') : null,
          q.detour
            ? h('button', { class: 'offer', onclick: () => post({ kind: 'takeDetour', detourId: q.detour.id }) }, `↪ Take the detour: ${q.detour.title ?? ''}`)
            : null,
          !q.answerHtml && !q.detour
            ? h('div', { class: 'muted small' }, q.wantsDetour ? '⏳ your agent is preparing a detour…' : '⏳ waiting for an answer…')
            : null,
        ),
      ),
      ta,
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => send(false), title: 'Quick answer under your question' }, 'Ask'),
        h('button', { class: 'secondary', onclick: () => send(true), title: 'Your agent builds a side trip of steps that explains it, then brings you back here' }, '↪ Ask for a detour'),
      ),
    );
  }

  // ------------------------------------------------------------- plumbing

  // Links inside Markdown: let the extension open files / URLs.
  document.addEventListener('click', (e) => {
    const a = /** @type {HTMLElement} */ (e.target).closest('a');
    if (a && a.getAttribute('href')) {
      e.preventDefault();
      post({ kind: 'link', href: a.getAttribute('href') });
    }
  });

  /** Sentence currently being narrated: { block, seg } or null. */
  let caption = null;
  function applyCaption() {
    for (const el of document.querySelectorAll('.seg.speaking')) el.classList.remove('speaking');
    const idle = document.querySelector('.caption-line');
    if (idle && !caption) idle.hidden = true;
    focusNodes(caption?.nodes);
    if (!caption) return;
    const el = document.querySelector(`.seg[data-block="${caption.block}"][data-seg="${caption.seg}"]`);
    if (el) {
      el.classList.add('speaking');
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    // Narration not displayed sentence by sentence (lists, code): show the sentence under the step.
    const line = document.querySelector('.caption-line');
    if (line) {
      line.hidden = !!el || !caption.html;
      line.innerHTML = el ? '' : caption.html || '';
    }
  }

  window.addEventListener('message', (e) => {
    if (e.data?.kind === 'model') {
      render(e.data.model);
      applyCaption();
    }
    if (e.data?.kind === 'caption') {
      caption = e.data.caption;
      applyCaption();
    }
    if (e.data?.kind === 'traceHop') {
      for (const el of document.querySelectorAll(`.hop[data-block="${e.data.block}"]`)) {
        el.classList.toggle('current', el.getAttribute('data-hop') === String(e.data.hop));
      }
    }
    if (e.data?.kind === 'clearDrafts') {
      for (const k of Object.keys(drafts)) delete drafts[k];
      saveDrafts();
    }
  });
  post({ kind: 'ready' });
})();
