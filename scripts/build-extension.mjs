#!/usr/bin/env node
// Build the MV3 extension: the shared React app, the kernel worker, the
// manifest and the guest image, all under dist-extension/.
import { spawn } from 'node:child_process';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const image = join(root, 'public', 'distros', 'alpine.erofs');
const out = join(root, 'dist-extension');

try {
  await stat(image);
} catch {
  throw new Error('public/distros/alpine.erofs is missing: run `npm run fetch-distro` first');
}

await new Promise((resolve, reject) => {
  const build = spawn(
    process.execPath,
    [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.extension.config.ts'],
    { cwd: root, stdio: 'inherit' },
  );
  build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`vite build exited ${code}`))));
  build.on('error', reject);
});

await mkdir(join(out, 'distros'), { recursive: true });
await copyFile(image, join(out, 'distros', 'alpine.erofs'));
console.log('extension: dist-extension/ is ready to load unpacked');