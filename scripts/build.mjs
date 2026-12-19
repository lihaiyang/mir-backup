import { build } from 'vite';
import vue from '@vitejs/plugin-vue';
import esbuild from 'esbuild';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, renameSync, rmSync } from 'node:fs';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
const root = resolve(__dirname, '..');

async function buildRenderer() {
  console.log('[build] Building renderer entry -> main.js + mir.css ...');
  await build({
    root,
    configFile: false,
    plugins: [vue()],
    build: {
      outDir: root,
      emptyOutDir: false,
      lib: {
        entry: resolve(root, 'src/renderer/index.js'),
        formats: ['es'],
        fileName: () => 'main.js'
      },
      rollupOptions: {
        external: ['vue', 'pinia', 'electron']
      },
      cssCodeSplit: false,
      target: 'esnext',
      minify: false,
      sourcemap: true
    }
  });

  // Vite lib mode names the stylesheet after the package; normalize it to mir.css
  const candidates = ['mir-backup.css', 'style.css', 'main.css'];
  const targetCss = join(root, 'mir.css');
  for (const name of candidates) {
    const candidate = join(root, name);
    if (existsSync(candidate)) {
      if (existsSync(targetCss) && candidate !== targetCss) rmSync(targetCss);
      renameSync(candidate, targetCss);
      console.log(`[build] Renamed ${name} -> mir.css`);
      break;
    }
  }
}

async function buildMainAndMcp() {
  console.log('[build] Building main-main.js & mcp-server.js with esbuild ...');
  const sharedExternal = ['electron', '@modelcontextprotocol/sdk', 'zod'];

  await esbuild.build({
    entryPoints: [resolve(root, 'src/main/index.js')],
    outfile: resolve(root, 'main-main.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    external: sharedExternal
  });

  await esbuild.build({
    entryPoints: [resolve(root, 'src/mcp/server.js')],
    outfile: resolve(root, 'mcp-server.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    banner: { js: '#!/usr/bin/env node' },
    external: sharedExternal
  });
}

await buildRenderer();
await buildMainAndMcp();
console.log('[build] Done.');
