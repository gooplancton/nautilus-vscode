/**
 * Turning narration Markdown into text that sounds right when spoken, and
 * splitting it into chunks for low-latency, pipelined synthesis.
 * Pure: shared by every TTS engine and unit-tested.
 */

/**
 * Acronyms people pronounce as words. Every other all-caps run of 2+ letters
 * is spelled out with hyphens ("API" → "A-P-I"): with Kokoro's G2P (misaki),
 * hyphenated capitals are split into single letters and read as letter names,
 * while unknown all-caps words may be read as a word and spaced letters risk
 * a lone "A" being read as the article.
 */
export const SAY_AS_WORD = new Set([
  'AJAX', 'ASCII', 'CAPTCHA', 'CORS', 'CRUD', 'GIF', 'JPEG', 'JSON', 'NASA', 'REST', 'SCSS', 'SOAP', 'TOML', 'WASM', 'YAML',
]);

/** "API" → "A-P-I", leaving pronounceable acronyms alone. */
export function spellAcronyms(text: string): string {
  return text.replace(/\b[A-Z]{2,6}\b/g, (w) => (SAY_AS_WORD.has(w) ? w : w.split('').join('-')));
}

/** Say a code identifier or path the way a person would. */
export function speakIdentifier(code: string): string {
  let s = code.trim();
  // A path: keep the file name ("src/api/checkout.ts" → "checkout.ts").
  if (/^[\w.@-]+(\/[\w.@-]+)+\/?$/.test(s)) {
    s = s.replace(/\/$/, '').split('/').pop()!;
  }
  s = s
    .replace(/\(\s*\)/g, '') // submit() → submit
    .replace(/\(([^)]*)\)/g, ' $1 ') // keep simple args
    .replace(/=>/g, ' arrow ')
    .replace(/[{}[\];<>]/g, ' ')
    .replace(/::|\.|->/g, ' dot ')
    .replace(/[_-]+/g, ' ')
    // camelCase / PascalCase / acronyms: useCart → use Cart, HTTPServer → HTTP Server
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])(\d)/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return spellAcronyms(s);
}

/** Turn narration Markdown into something pleasant to listen to. */
export function toSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' (see the code block) ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, (_m, code: string) => speakIdentifier(code))
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, '') // tables don't read well
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Max characters per sentence segment / synthesis chunk. */
export const MAX_CHUNK = 320;

/** Split text into sentences (overlong ones are cut at commas/spaces). */
export function splitSentences(text: string, max = MAX_CHUNK): string[] {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…])\s+(?=["'“(`*_]?[A-Z0-9`])/)
    .flatMap((s) => (s.length > max ? hardSplit(s, max) : [s]))
    .filter((s) => s.trim().length > 0);
}

export interface Chunk {
  text: string;
  /** Indices of the sentences in this chunk. */
  sentences: number[];
}

/**
 * Group sentences into synthesis chunks. Chunk 0 is a single sentence so
 * playback starts quickly; later chunks accumulate up to `max` characters.
 */
export function groupChunks(sentences: string[], max = MAX_CHUNK): Chunk[] {
  const chunks: Chunk[] = [];
  sentences.forEach((s, i) => {
    const last = chunks[chunks.length - 1];
    if (chunks.length >= 2 && last.text.length + s.length + 1 <= max) {
      last.text += ` ${s}`;
      last.sentences.push(i);
    } else {
      chunks.push({ text: s, sentences: [i] });
    }
  });
  return chunks;
}

/** Chunk texts for `text` (sentence split + grouping). */
export function splitForSpeech(text: string, max = MAX_CHUNK): string[] {
  return groupChunks(splitSentences(text, max), max).map((c) => c.text);
}

/**
 * One subtitle line and what is actually said for it. Captions keep inline
 * Markdown (e.g. `code`) for display; speech is the speakable version.
 */
export interface Segment {
  caption: string;
  speech: string;
  /** First sentence of a paragraph. */
  paragraph: boolean;
  /** Diagram nodes to emphasize while it's spoken. */
  nodes?: string[];
  /** Code to highlight inside the spotlight while it's spoken. */
  focus?: { path?: string; symbol?: string; match?: string; endMatch?: string; lines?: [number, number]; side?: 'old' | 'new' };
}

export interface NarrationPlan {
  segments: Segment[];
  /**
   * The captions reconstruct the displayed text (prose only), so the panel can
   * render it sentence by sentence and highlight the one being spoken.
   */
  inline: boolean;
}

/** Markdown that doesn't survive being cut into sentences. */
const BLOCK_SYNTAX = /```|^\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>|\|)|!\[/m;

/**
 * Split a narration block into synchronized caption/speech segments.
 * With a `speech` override, the captions are the override's sentences.
 */
export function narrationSegments(text: string, speech?: string): NarrationPlan {
  if (speech?.trim()) {
    return {
      inline: false,
      segments: paragraphs(speech).flatMap((p) => splitSentences(p).map((s, i) => ({ caption: s, speech: s, paragraph: i === 0 }))),
    };
  }
  const inline = !BLOCK_SYNTAX.test(text);
  const captionSource = inline
    ? text
    : text
        .replace(/```[\s\S]*?```/g, '\n\n(see the code block)\n\n')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^[ \t]*\|.*\|[ \t]*$/gm, '')
        .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*)$/gm, '\n$1\n') // a heading is its own caption
        .replace(/^[ \t]*([-*+]|\d+\.)[ \t]+/gm, '\n') // so is each list item
        .replace(/^[ \t]*>[ \t]?/gm, '');
  const segments = paragraphs(captionSource).flatMap((p) =>
    splitSentences(p).map((caption, i) => ({ caption, speech: toSpeech(caption), paragraph: i === 0 })),
  );
  return { inline, segments: segments.filter((s) => s.speech.trim()) };
}

/** A narrate block, in either form. */
export interface NarrateLike {
  text?: string;
  speech?: string;
  lines?: { say: string; show?: string; paragraph?: boolean; nodes?: string[]; at?: Segment['focus'] }[];
}

/**
 * Segments for a narrate block. With `lines`, each line is one segment: the
 * author wrote `say` for the voice and `show` for the eyes, so they are used
 * as given (only Markdown symbols are stripped from `say`).
 */
export function narrationPlan(b: NarrateLike): NarrationPlan {
  if (b.lines?.length) {
    return {
      inline: true,
      segments: b.lines
        .filter((l) => l.say.trim())
        .map((l, i) => ({
          caption: (l.show ?? l.say).trim(),
          speech: plainSpeech(l.say),
          paragraph: i === 0 || !!l.paragraph,
          ...(l.nodes?.length ? { nodes: l.nodes } : {}),
          ...(l.at ? { focus: l.at } : {}),
        })),
    };
  }
  return narrationSegments(b.text ?? '', b.speech);
}

/**
 * Identifiers worth looking for in the code while a subtitle is shown: one
 * group per inline code span of the caption, most specific first
 * ("`OrderService.submit()`" → ["OrderService.submit", "submit"]).
 */
export function captionIdentifiers(caption: string): string[][] {
  const groups: string[][] = [];
  for (const m of caption.matchAll(/`([^`]+)`/g)) {
    const code = m[1].trim().replace(/\(.*\)$/, '').replace(/[;,]$/, '').trim();
    if (code.length < 2 || code.length > 60) {
      continue;
    }
    const group = [code];
    const last = code.split(/\.|::|->/).pop()?.trim();
    if (last && last !== code && last.length > 2) {
      group.push(last);
    }
    groups.push(group);
  }
  return groups;
}

/** A trace block's hops as narration: one segment per hop (spoken while it is spotlighted). */
export function traceSegments(hops: { at: { path: string; symbol?: string }; say?: string; show?: string }[]): Segment[] {
  return hops.map((h, i) => {
    const label = h.at.symbol ? `\`${h.at.symbol}\`` : `\`${h.at.path.split('/').pop()}\``;
    const caption = (h.show ?? h.say ?? label).trim();
    return { caption, speech: h.say ? plainSpeech(h.say) : toSpeech(caption), paragraph: i === 0 };
  });
}

/** History revisions: authored say/show, else the commit's own caption and speech. */
export function historySegments(revs: { say?: string; show?: string; caption: string; speech: string }[]): Segment[] {
  return revs.map((r, i) => {
    const caption = (r.show ?? r.say ?? r.caption).trim();
    return { caption, speech: r.say ? plainSpeech(r.say) : r.show ? toSpeech(r.show) : r.speech, paragraph: i === 0 };
  });
}

/** Authored speech: drop Markdown syntax but don't rewrite words. */
function plainSpeech(say: string): string {
  return say
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|~~)(.+?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function hardSplit(s: string, max: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    const cut = Math.max(rest.lastIndexOf(', ', max), rest.lastIndexOf('; ', max), rest.lastIndexOf(' ', max));
    const at = cut > max / 3 ? cut + 1 : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at);
  }
  if (rest.trim()) {
    out.push(rest.trim());
  }
  return out;
}
