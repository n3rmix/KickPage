import tailwindcss from '@tailwindcss/vite';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip } from 'node:zlib';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

/** Writes .br and .gz files next to scripts and styles, so the server never compresses at run time. */
function precompress(): Plugin {
  let assets = '';
  return {
    name: 'precompress',
    apply: 'build',
    configResolved: (config) => {
      assets = join(config.root, config.build.outDir, config.build.assetsDir);
    },
    closeBundle: async () => {
      const names = (await readdir(assets)).filter((name) => /\.(js|css)$/.test(name));
      await Promise.all(
        names.map(async (name) => {
          const path = join(assets, name);
          const data = await readFile(path);
          await Promise.all([
            promisify(brotliCompress)(data).then((packed) => writeFile(`${path}.br`, packed)),
            promisify(gzip)(data, { level: 9 }).then((packed) => writeFile(`${path}.gz`, packed)),
          ]);
        }),
      );
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [tailwindcss(), precompress()],
  // Never inline assets: the CSP does not allow data: fonts.
  build: { outDir: '../dist/web', emptyOutDir: true, assetsInlineLimit: 0 },
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
});
