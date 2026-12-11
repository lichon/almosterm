import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// A standalone build: extension pages cannot use the Worker that the web app
// deploys, and MV3 forbids anything the web build takes for granted (blob
// workers in the CSP, inline scripts). Only the React app is shared.
export default defineConfig({
  root: resolve(root, 'extension'),
  // Use the repository's .env, as the web build does.
  envDir: root,
  base: '/',
  publicDir: resolve(root, 'extension/public'),
  plugins: [react()],
  resolve: {
    alias: [
      // App's transport: the kernel runs in our worker, not unkernel's.
      { find: /^\.\/vm\/session$/, replacement: resolve(root, 'extension/src/extension-guest.ts') },
    ],
  },
  build: {
    outDir: resolve(root, 'dist-extension'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        sidepanel: resolve(root, 'extension/sidepanel.html'),
        offscreen: resolve(root, 'extension/offscreen.html'),
        // The manifest names the worker, so its file name cannot be hashed.
        sw: resolve(root, 'extension/src/sw.ts'),
      },
      output: {
        entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
});