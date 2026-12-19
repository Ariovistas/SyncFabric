// Bundles the React console (and the SDK it imports) into web/dist: app.js, app.css, index.html, favicon.svg.
import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'web/dist');
const watch = process.argv.includes('--watch');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await Promise.all(['index.html', 'favicon.svg'].map((f) => copyFile(path.join(root, 'web', f), path.join(out, f))));
const options = {
  entryPoints: [path.join(root, 'web/src/main.tsx')],
  outfile: path.join(out, 'app.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  jsx: 'automatic',
  minify: !watch,
  sourcemap: true,
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  logLevel: 'info',
};
if (watch) {
  const { context } = await import('esbuild');
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
