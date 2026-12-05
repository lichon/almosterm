#!/usr/bin/env node
// e2e: a reload revalidates the guest image instead of downloading it again.
// unkernel opens the image with `cache: 'no-cache'`, so the Worker has to answer
// the browser's `If-None-Match` with a 304 or every boot costs the whole image.
import { check, launchApp, report, sleep } from './harness.mjs';

const IMAGE_BUDGET = 200_000;
const QUIET_MS = 700;
const SETTLE_BUDGET_MS = 6000;

/** The image streams in one request, so wait until its traffic stops growing. */
async function settle(app) {
  const deadline = Date.now() + SETTLE_BUDGET_MS;
  let seen = -1;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const { bytes } = app.imageTraffic();
    if (bytes !== seen) {
      seen = bytes;
      quietSince = Date.now();
    } else if (Date.now() - quietSince > QUIET_MS) {
      break;
    }
    await sleep(100);
  }
  return app.imageTraffic();
}

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

try {
  await app.waitForState('ready');
  const first = await settle(app);
  check(
    'boot downloads the guest image',
    first.bytes > 1_000_000,
    `${first.bytes} bytes in ${first.requests.length} requests`,
  );

  app.resetImageTraffic();
  await app.reload();
  await app.waitForState('ready');
  const second = await settle(app);

  check(
    'reload revalidates the image instead of downloading it',
    second.bytes < IMAGE_BUDGET,
    `${second.bytes} bytes (first load: ${first.bytes}): ${second.requests
      .map((entry) => `${entry.status} ${entry.range} ${entry.bytes}`)
      .join(', ')}`,
  );
  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
