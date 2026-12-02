/** Subtitle bar markup (vscode-free so it can be rendered outside VS Code). */
export function subtitlesHtml(nonce: string, size: number): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  html, body { height: 100%; margin: 0; }
  body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 6px 24px; box-sizing: border-box; text-align: center;
    font-family: var(--vscode-font-family); color: var(--vscode-foreground);
  }
  #context { font-size: 0.8em; color: var(--vscode-descriptionForeground); margin-bottom: 6px; min-height: 1.2em; }
  #caption { font-size: ${size}px; line-height: 1.4; max-width: 62em; transition: opacity 120ms ease-in; }
  #caption.idle { color: var(--vscode-descriptionForeground); font-size: 0.95em; font-style: italic; }
  code {
    font-family: var(--vscode-editor-font-family); font-size: 0.92em;
    background: var(--vscode-textCodeBlock-background); padding: 0 5px; border-radius: 3px;
  }
</style></head>
<body><div id="context"></div><div id="caption" class="idle">Subtitles appear here while a walkthrough is narrated.</div>
<script nonce="${nonce}">
  const cap = document.getElementById('caption'), ctx = document.getElementById('context');
  window.addEventListener('message', (e) => {
    const c = e.data;
    if (c && c.html) {
      cap.className = ''; cap.style.opacity = '0.35'; cap.innerHTML = c.html;
      requestAnimationFrame(() => (cap.style.opacity = '1'));
      ctx.textContent = c.context || '';
    } else {
      cap.className = 'idle'; cap.textContent = 'Subtitles appear here while a walkthrough is narrated.'; ctx.textContent = '';
    }
  });
</script></body></html>`;
}
