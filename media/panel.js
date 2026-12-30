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
    if (stepKey !== lastStepKey) commenting = undefined;
    // Rendering replaces every element: keep the learner typing where they were.
    const typing = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null;
    const caret = typing?.dataset.key && { key: typing.dataset.key, start: typing.selectionStart, end: typing.selectionEnd };
    app.replaceChildren(m.elsewhere ? elsewhereView() : m.loaded ? walkthroughView(m) : emptyView(m));
    if (stepKey !== lastStepKey) {
      window.scrollTo(0, 0);
      lastStepKey = stepKey;
    } else {
      window.scrollTo(0, scroll);
    }
    const again = caret && /** @type {HTMLTextAreaElement | null} */ (document.querySelector(`textarea[data-key="${caret.key}"]`));
    if (again) {
      again.focus({ preventScroll: true });
      again.setSelectionRange(caret.start, caret.end);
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
        h('span', { class: 'wt-title', title: m.file ?? '' }, m.task ? h('span', { class: 'task-tag' }, 'Task') : m.replay ? h('span', { class: 'task-tag', title: m.replay.label ?? '' }, 'Replay') : null, m.title),
        dockButton(),
        h('button', { class: 'icon', title: 'Close walkthrough', onclick: () => post({ kind: 'close' }) }, '✕'),
      ),
      h(
        'div',
        { class: 'progress', title: `Step ${m.mainIndex + 1} of ${m.count}` },
        m.steps.map((s) =>
          h('button', {
            disabled: s.hidden,
            class: `pip ${s.hidden ? 'hidden' : ''} ${s.partStart ? 'part-start' : ''} ${s.index === m.index ? 'current' : ''} ${s.complete ? 'done' : ''} ${s.detour ? 'detour' : ''} ${s.ephemeral ? 'live' : ''} ${s.status ? `st-${s.status}` : ''}`,
            title: s.hidden ? 'Not reached yet' : s.title,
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

    const backLabel = d?.returnTitle ? `↩ Back to “${d.returnTitle}”` : '↩ Back to the main path';
    const pl = m.play;
    const nav = h(
      'nav',
      {},
      h('button', { class: 'secondary', disabled: !d && m.isFirst && pl.beat === 0, title: 'Previous beat (or step)', onclick: () => post({ kind: 'nav', target: 'prev' }) }, '‹ Back'),
      pl.empty
        ? null
        : h(
            'button',
            {
              class: 'secondary',
              title: pl.playing ? 'Stop' : pl.done ? 'Play this step again from the start' : 'Play on',
              onclick: () => post({ kind: pl.playing ? 'stopSpeaking' : 'play' }),
            },
            pl.playing ? '■ Stop' : pl.done ? '↺ Replay step' : '▶ Play',
          ),
      m.hasSpotlight
        ? h(
            'button',
            {
              class: `secondary toggle ${m.spotlightOff ? 'off' : 'on'}`,
              title: m.spotlightOff ? 'Spotlight is off: turn it back on (Ctrl/Cmd+Alt+L)' : 'Turn the spotlight off to look around the surrounding code (Ctrl/Cmd+Alt+L)',
              'aria-pressed': m.spotlightOff ? 'false' : 'true',
              onclick: () => post({ kind: 'toggleSpotlight' }),
            },
            m.spotlightOff ? '◯' : '◉',
          )
        : null,
      m.replay
        ? h('button', { class: 'secondary', title: 'Stop and comment on the block you just saw', onclick: () => startComment(lastWritten(m)) }, '💬')
        : null,
      h(
        'button',
        {
          class: 'next',
          onclick: () => post({ kind: 'nav', target: 'next' }),
          title: pl.done ? (d && d.position === d.count ? backLabel : m.stepComplete ? '' : 'You have unfinished quizzes/exercises on this step') : '',
        },
        pl.next,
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
      m.mainIndex === 0 && !d && m.replay?.inferred
        ? h('div', { class: 'replay-inferred small' }, 'ⓘ The narrator didn’t write this code: the reasons are inferred from the code and its history.')
        : null,
      transcriptView(step, m),
      step.task ? taskView(step, m) : null,
      d && !d.kept && d.position === d.count ? keepView(d) : null,
      nav,
      m.ttsStatus ? h('div', { class: 'muted small tts-status' }, `🔊 ${m.ttsStatus}`) : null,
      m.replay ? reviewView(m) : null,
      offersView(m),
      discussionView(step, m),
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

  // ---------------------------------------------------------- transcript

  /** What has played so far: subtitles, code chips (click to replay from there), and the interactive parts. */
  function transcriptView(step, m) {
    const pl = m.play;
    const rows = [];
    let para = null; // consecutive says flow as one paragraph
    const flush = () => {
      if (para) rows.push(para);
      para = null;
    };
    for (const it of step.transcript) {
      if (it.type === 'say') {
        para ??= h('p', { class: 'say-para' });
        para.append(
          h('span', {
            class: `say ${pl.speakingAt === it.i ? 'speaking' : ''} ${it.i >= pl.position && pl.speakingAt !== it.i ? 'ahead' : ''}`,
            'data-i': it.i,
            title: 'Replay from here',
            html: it.html,
            onclick: (e) => {
              if (!/** @type {HTMLElement} */ (e.target).closest('a')) post({ kind: 'seek', i: it.i });
            },
          }),
          ' ',
        );
        continue;
      }
      flush();
      rows.push(itemView(it, step, m));
    }
    flush();
    const problems = (step.problems ?? []).map((p) => h('div', { class: 'error small' }, `✖ ${p}`));
    if (!rows.length && !problems.length) {
      return pl.empty ? null : h('p', { class: 'muted small transcript-empty' }, pl.playing ? '' : 'Press ▶ Play to start.');
    }
    return h('section', { class: 'transcript' }, rows, problems);
  }

  function itemView(it, step, m) {
    switch (it.type) {
      case 'open': {
        const meta = it.meta;
        return h(
          'div',
          { class: `t-open ${meta ? `group-${meta.group}` : ''}` },
          meta?.title && meta.index === 0 ? h('div', { class: 'block-label' }, meta.title) : null,
          h(
            'button',
            { class: 'chip', title: 'Show this again', onclick: () => post({ kind: 'seek', i: it.i }) },
            meta ? h('span', { class: 'count' }, `${meta.index + 1}/${meta.count}`) : null,
            `${it.diff ? '± ' : '📄 '}${meta?.label ?? it.label}`,
          ),
          meta?.detail ? h('span', { class: 'muted small' }, ` ${meta.detail}`) : null,
          it.noteHtml && !meta ? h('span', { class: 'note', html: it.noteHtml }) : null,
          meta?.warning ? h('div', { class: 'warn small' }, `⚠ ${meta.warning}`) : null,
          meta?.error ? h('div', { class: 'error small' }, `✖ ${meta.error}`) : null,
        );
      }
      case 'highlight':
        return h(
          'div',
          { class: 't-mark' },
          h(
            'button',
            { class: `chip mark c-${it.color}`, title: 'Show this again', onclick: () => post({ kind: 'seek', i: it.i }) },
            h('span', { class: 'dot' }),
            it.label,
          ),
          it.noteHtml ? h('span', { class: 'note', html: it.noteHtml }) : null,
        );
      case 'write':
        return writeView(it);
      case 'pause':
        return h('hr', { class: 't-pause' });
      case 'markdown':
        return h('section', { class: 'block' }, md(it.html));
      case 'diagram':
        return diagramView(it);
      case 'run':
        return h(
          'section',
          { class: 'block command' },
          h('button', { class: 'secondary', title: it.command, onclick: () => post({ kind: 'runCommand', block: it.index }) }, `▶ ${it.label}`),
          h('code', {}, it.command),
        );
      case 'quiz':
        return quizView(it, step, m);
      case 'exercise':
        return exerciseView(it, step, m);
      case 'decision':
        return decisionView(it);
      default:
        return null;
    }
  }

  // ------------------------------------------------------------- replays

  /** Transcript row being commented on ('step': the whole step). */
  let commenting = /** @type {number | 'step' | undefined} */ (undefined);

  function startComment(at) {
    commenting = at;
    post({ kind: 'stopToComment' });
    rerender();
    const box = /** @type {HTMLTextAreaElement | null} */ (document.querySelector('textarea[data-key="comment"]'));
    box?.scrollIntoView({ block: 'nearest' });
    box?.focus({ preventScroll: true });
  }

  const lastWritten = (m) => m.step.transcript.filter((it) => it.type === 'write' && !it.error && it.i < m.play.position).at(-1)?.i ?? 'step';

  /** A block that was typed: where, how much, and a way to comment on it. */
  function writeView(it) {
    return h(
      'div',
      { class: 't-write' },
      h(
        'button',
        { class: 'chip', title: 'Watch this again', onclick: () => post({ kind: 'seek', i: it.i }) },
        `✎ ${it.label} `,
        it.added ? h('span', { class: 'plus' }, `+${it.added}`) : null,
        it.added && it.removed ? ' ' : null,
        it.removed ? h('span', { class: 'minus' }, `−${it.removed}`) : null,
      ),
      it.error ? h('div', { class: 'error small' }, `✖ ${it.error}`) : h('button', { class: 'icon', title: 'Comment on this block', onclick: () => startComment(it.i) }, '💬'),
      it.noteHtml ? h('span', { class: 'note', html: it.noteHtml }) : null,
      commenting === it.i ? commentBox(it.label) : null,
    );
  }

  function commentBox(where) {
    const ta = h('textarea', {
      rows: 3,
      'data-key': 'comment',
      placeholder: `Comment on ${where}… (your agent gets all comments when you send the review)`,
      value: drafts.comment ?? '',
      oninput: (e) => { drafts.comment = e.target.value; saveDrafts(); },
      onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) add(); },
    });
    function add() {
      const text = /** @type {HTMLTextAreaElement} */ (ta).value.trim();
      if (!text) return;
      post({ kind: 'comment', text, ...(typeof commenting === 'number' && { i: commenting }) });
      close();
    }
    function close() {
      commenting = undefined;
      delete drafts.comment;
      saveDrafts();
      rerender();
    }
    return h('div', { class: 'comment-box' }, ta, h('div', { class: 'actions' }, h('button', { onclick: add }, 'Add comment'), h('button', { class: 'secondary', onclick: close }, 'Cancel')));
  }

  /** The learner's comments, sent together; and what the replay left out. */
  function reviewView(m) {
    const { comments, notShown, atEnd } = m.replay;
    const open = comments.filter((c) => !c.sent);
    const sent = comments.length - open.length;
    const parts = [];
    if (commenting === 'step') parts.push(commentBox('this step'));
    if (notShown.length) {
      parts.push(
        h('div', { class: 'block-label' }, 'Not shown in this replay'),
        notShown.map((f) =>
          h(
            'button',
            { class: `change-file ${f.status}`, title: 'Open diff', onclick: () => post({ kind: 'openReplayDiff', path: f.path }) },
            h('span', { class: 'change-path' }, `${f.status === 'added' ? '+ ' : f.status === 'deleted' ? '− ' : ''}${f.path}`),
            h('span', { class: 'change-stat' }, f.binary ? 'binary' : [h('span', { class: 'plus' }, `+${f.added}`), ' ', h('span', { class: 'minus' }, `−${f.removed}`)]),
          ),
        ),
      );
    }
    if (comments.length) {
      parts.push(
        h('div', { class: 'block-label' }, 'Your review'),
        comments.map((c) =>
          h(
            'div',
            { class: `comment from-you ${c.sent ? 'sent' : ''}` },
            h('div', { class: 'row' }, h('button', { class: 'link-btn small', title: 'Show this code', onclick: () => post({ kind: 'showComment', id: c.id }) }, c.where), c.sent ? h('span', { class: 'muted small' }, 'sent') : h('button', { class: 'icon', title: 'Delete comment', onclick: () => post({ kind: 'removeComment', id: c.id }) }, '✕')),
            h('div', { class: 'comment-text' }, c.text),
          ),
        ),
      );
    }
    if (open.length) {
      const note = h('textarea', {
        rows: 2,
        'data-key': 'review-note',
        placeholder: 'Overall note (optional)…',
        value: drafts['review-note'] ?? '',
        oninput: (e) => { drafts['review-note'] = e.target.value; saveDrafts(); },
      });
      parts.push(
        atEnd ? note : null,
        h(
          'div',
          { class: 'actions' },
          h('button', { class: atEnd ? '' : 'secondary', onclick: () => {
            const text = /** @type {HTMLTextAreaElement} */ (note).value.trim();
            delete drafts['review-note'];
            saveDrafts();
            post({ kind: 'sendReview', note: text || undefined });
          } }, `Send review (${open.length})`),
          atEnd ? null : h('span', { class: 'muted small' }, 'or keep watching and send them at the end'),
        ),
      );
    } else if (sent && !agentConnected(m)) {
      parts.push(
        h('div', { class: 'muted small' }, 'Your agent is not listening right now. ', h('button', { class: 'link-btn', onclick: () => post({ kind: 'copyReviewPrompt' }) }, 'Copy a prompt'), ' to paste into your agent.'),
      );
    }
    return parts.length ? h('section', { class: 'review' }, parts) : null;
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
            p.steps.map((st) => {
              const hidden = m.steps.find((x) => x.index === st.index)?.hidden;
              return h(
                'li',
                { class: `outline-step ${st.current ? 'current' : ''} ${st.complete ? 'done' : ''} ${hidden ? 'hidden' : ''}` },
                hidden
                  ? h('span', { class: 'muted', title: 'Not reached yet' }, '· · ·')
                  : h('button', { class: 'link-btn', onclick: () => { outlineOpen = false; post({ kind: 'nav', target: st.index }); } }, st.title),
              );
            }),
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
      focusNodes(lastModel?.play?.nodes);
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

  /** The step's discussion: the learner's questions and the agent's answers (asides can be replayed). */
  function discussionView(step, m) {
    const key = 'ask';
    const ta = h('textarea', {
      rows: 2,
      'data-key': 'ask',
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
    const entries = step.discussion ?? [];
    return h(
      'section',
      { class: 'qa discussion' },
      entries.length ? h('div', { class: 'block-label' }, 'Discussion') : null,
      entries.map((d) =>
        h(
          'div',
          { class: `qa-item from-${d.from}` },
          d.from === 'you' ? h('div', { class: 'q' }, h('strong', {}, 'You: '), d.text) : md(d.html ?? '', 'md a'),
          d.canShow ? h('button', { class: 'link-btn small', title: 'Run what your agent showed again', onclick: () => post({ kind: 'showAside', entry: d.n }) }, '▶ Show') : null,
          d.detour ? h('button', { class: 'offer', onclick: () => post({ kind: 'takeDetour', detourId: d.detour.id }) }, `↪ Take the detour: ${d.detour.title ?? ''}`) : null,
          d.waiting ? h('div', { class: 'muted small' }, d.waiting === 'detour' ? '⏳ your agent is preparing a detour…' : '⏳ waiting for an answer…') : null,
        ),
      ),
      m.play?.aside ? h('div', { class: 'muted small' }, '▶ Showing your agent’s answer… (Next goes back to the step)') : null,
      ta,
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => send(false), title: 'Quick answer in the discussion' }, 'Ask'),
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

  /** Keep the sentence being spoken in view, and emphasize its diagram nodes. */
  function afterRender(m) {
    focusNodes(m?.play?.nodes);
    const el = document.querySelector('.say.speaking');
    if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  window.addEventListener('message', (e) => {
    if (e.data?.kind === 'model') {
      render(e.data.model);
      afterRender(e.data.model);
    }
    if (e.data?.kind === 'clearDrafts') {
      for (const k of Object.keys(drafts)) delete drafts[k];
      saveDrafts();
    }
  });
  post({ kind: 'ready' });
})();
