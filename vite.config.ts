import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cloudflare } from '@cloudflare/vite-plugin';

// Several guest CPUs need a shared memory, which a page only gets when it is
// cross-origin isolated. The Worker sets these too; these cover plain Vite.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [
    react(),
    cloudflare({
      configPath: './wrangler.jsonc',
    }),
  ],
  server: { port: 5173, headers: isolation },
  preview: { headers: isolation },
  build: { outDir: 'dist' },
});
