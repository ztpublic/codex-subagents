import { build, transform } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = name => new URL(name, import.meta.url);
const template = await readFile(source('index.html'), 'utf8');
const css = await transform(await readFile(source('styles.css'), 'utf8'),
  { loader: 'css', minify: true, charset: 'utf8' });

// Share every view, but bundle only the transport for the installed host.
for (const host of process.argv.includes('--both') ? ['antigravity', 'codex'] : ['antigravity']) {
  const js = await build({
    entryPoints: [fileURLToPath(source(host + '.ts'))],
    bundle: true, format: 'iife', platform: 'browser', target: 'es2022',
    minify: true, charset: 'utf8', write: false,
  });
  const html = template
    .replace('/* STYLES */', () => css.code)
    .replace('/* SCRIPT */', () => js.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  const bytes = Buffer.byteLength(html);
  if (bytes >= 500_000) throw new Error(`Dashboard exceeds size budget (${bytes} bytes)`);
  if (/<script\b[^>]*\bsrc\s*=|<link\b|@import\b|url\s*\(\s*['"]?(?:https?:)?\/\//i.test(html)) {
    throw new Error('Expected a self-contained dashboard');
  }
  const dir = source(host === 'codex' ? '../../codex/ui/' : '../ui/');
  await mkdir(dir, { recursive: true });
  await writeFile(new URL('board.html', dir), html);
  console.log(`${host}/ui/board.html · ${bytes.toLocaleString('en-US')} bytes`);
}
