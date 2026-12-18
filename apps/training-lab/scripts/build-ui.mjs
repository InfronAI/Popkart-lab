// Keep the browser's public entry URLs stable while splitting the source by feature.
import { build } from 'esbuild';
import { readFile, rename, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const root = fileURLToPath(new URL('..', import.meta.url));
const UI_CACHE_TAG = '20261218en';
const result = await build({
  absWorkingDir: root,
  entryPoints: { app: 'ui/dashboard/page.js', drive: 'ui/drive/page.js', 'telemetry-scene': 'ui/replay/scene.js' },
  outdir: 'public', bundle: true, format: 'esm', target: 'es2022', write: false,
  banner: { js: '// Generated from ui/ by npm run build:ui.' },
  plugins: [{
    name: 'existing-public-modules',
    setup(builder) {
      builder.onResolve({ filter: /^\.\.\/\.\.\/public\// }, ({ path: source }) => {
        const rel = './' + source.slice('../../public/'.length);
        const bust = rel.endsWith('.js') ? `${rel}?v=${UI_CACHE_TAG}` : rel;
        return { path: bust, external: true };
      });
    },
  }],
});
for (const file of result.outputFiles) {
  const previous = await readFile(file.path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous?.equals(file.contents)) continue;
  const temporary = path.join(path.dirname(file.path), '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, file.contents);
    await rename(temporary, file.path);
  } finally {
    await rm(temporary, { force: true });
  }
}
