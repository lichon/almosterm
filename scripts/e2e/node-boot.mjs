#!/usr/bin/env node
// e2e: the SDK boots a guest, runs programs, and powers off cleanly.
// The base shell (no distro image) is enough for this: no download, no browser.
import { createKernel } from 'unkernel';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const vm = await createKernel({ memoryMiB: 512 });
try {
  const uname = await vm.exec('uname', ['-a']);
  check('boots aarch64 Linux', /aarch64 Linux/.test(uname.stdout), uname.stdout.trim());

  const listing = await vm.exec('ls', ['/']);
  check('root has bin and init', /\bbin\b/.test(listing.stdout) && /\binit\b/.test(listing.stdout));

  const fail = await vm.exec('sh', ['-c', 'exit 7']);
  check('exit code reaches the host', fail.exitCode === 7, `exitCode=${fail.exitCode}`);

  const piped = await vm.exec('sha256sum', [], { input: 'hello' });
  check('stdin reaches the guest', piped.stdout.startsWith('2cf24dba'), piped.stdout.trim());
} finally {
  // poweroff is the clean shutdown; stop() parks the kernel at once.
  vm.write('poweroff\n');
  const exit = await vm.exited;
  check('powers off', exit.code === 0, `${exit.kind} ${exit.code}`);
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
