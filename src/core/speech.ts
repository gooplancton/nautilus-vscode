/**
 * Turning narration Markdown into text that sounds right when spoken, and
 * splitting it into chunks for low-latency, pipelined synthesis.
 * Pure: shared by every TTS engine and unit-tested.
 */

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
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

/** Turn narration Markdown into something pleasant to listen to. */
export function toSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' (see the code block) ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, (_m, code: string) => speakIdentifier(code))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, '') // tables don't read well
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Split text into chunks at sentence boundaries. The first chunk is kept
 * short (one sentence) so playback starts quickly; later chunks group
 * sentences up to `max` characters.
 */
export function splitForSpeech(text: string, max = 320): string[] {
  const sentences = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…])\s+(?=["'“(]?[A-Z0-9])/)
    .flatMap((s) => (s.length > max ? hardSplit(s, max) : [s]))
    .filter((s) => s.trim().length > 0);
  const chunks: string[] = [];
  for (const s of sentences) {
    const last = chunks.length - 1;
    // Chunk 0 stays a single sentence; later chunks accumulate up to `max`.
    if (last >= 1 && chunks[last].length + s.length + 1 <= max) {
      chunks[last] += ` ${s}`;
    } else {
      chunks.push(s);
    }
  }
  return chunks;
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
