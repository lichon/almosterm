#!/usr/bin/env node
// Fetch the Alpine image unkernel boots, next to the app, so the guest is
// served from our own origin (GitHub release assets send no CORS headers).
// The image version follows the installed unkernel package: same kernel, same ABI.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = process.argv[2] ?? 'alpine';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outFile = join(root, 'public', 'distros', `${NAME}.erofs`);

const pkg = JSON.parse(await readFile(join(root, 'node_modules', 'unkernel', 'package.json'), 'utf8'));
const release = `https://github.com/pithings/unkernel/releases/download/v${pkg.version}`;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

let entry;
try {
  const index = await (await fetch(`${release}/distros.json`)).json();
  entry = index.distros.find((distro) => distro.name === NAME);
  if (!entry) throw new Error(`no distro named ${NAME}`);
} catch (error) {
  // Offline build: the image downloaded earlier is still the right one.
  const existing = await readFile(outFile).catch(() => null);
  if (!existing) throw error;
  console.warn(`${NAME}.erofs: cannot reach the release (${error.message}), using the existing image`);
  process.exit(0);
}

try {
  const existing = await readFile(outFile).catch(() => null);
  if (existing) {
    if (existing.length === entry.size && sha256(existing) === entry.sha256) {
      console.log(`${NAME}.erofs: up to date (${entry.size} bytes)`);
      process.exit(0);
    }
    console.warn(`${NAME}.erofs: stale or corrupt, downloading again`);
  }

  console.log(`${NAME}.erofs: downloading ${entry.size} bytes from ${pkg.version}`);
  const res = await fetch(`${release}/${entry.file}`);
  if (!res.ok) throw new Error(`${entry.file}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
    throw new Error(`${entry.file}: checksum mismatch`);
  }

  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, bytes);
  console.log(`${NAME}.erofs: wrote ${outFile}`);
} catch (error) {
  console.error(`fetch-distro: ${error.message}`);
  console.error('The guest image is required: `npm run fetch-distro` with network access.');
  process.exit(1);
}
