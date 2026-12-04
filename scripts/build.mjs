import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  // vscode is provided by the host; ws' native add-ons are optional.
  external: ['vscode', 'bufferutil', 'utf-8-validate', 'playwright'],
  sourcemap: true,
  logLevel: tests ? 'warning' : 'info',
};

const options = tests
  ? {
      ...common,
      entryPoints: readdirSync('src/test')
        .filter((f) => f.endsWith('.test.ts'))
        .map((f) => `src/test/${f}`),
      outdir: 'out/test',
    }
  : {
      ...common,
      entryPoints: { extension: 'src/extension.ts', core: 'src/core/schema.ts' },
      outdir: 'dist',
      minify: !watch,
    };

if (!tests) {
  // Mermaid for diagram blocks (loaded lazily by the panel webview).
  mkdirSync('media/vendor', { recursive: true });
  copyFileSync('node_modules/mermaid/dist/mermaid.min.js', 'media/vendor/mermaid.min.js');
}

const ctx = await esbuild.context(options);
if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
