interface Env {
  ASSETS: { fetch(input: string | Request): Promise<Response> };
}

/**
 * Several guest CPUs run on threads of a shared memory, which a page only gets
 * when it is cross-origin isolated.
 */
const ISOLATION_HEADERS: Record<string, string> = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
};

/** The guest image and its validator, kept per isolate so a Range request is a slice, not a download. */
interface CachedImage {
  bytes: ArrayBuffer;
  /** The image is immutable, so its content is its version. */
  etag: string;
}

let image: Promise<CachedImage> | undefined;

async function readImage(env: Env, url: URL): Promise<CachedImage> {
  const response = await env.ASSETS.fetch(url.toString());
  if (!response.ok) throw new Error(`guest image: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest, 0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { bytes, etag: `"${bytes.byteLength}-${hex}"` };
}

function loadImage(env: Env, url: URL): Promise<CachedImage> {
  image ??= readImage(env, url).catch((error: unknown) => {
    image = undefined;
    throw error;
  });
  return image;
}

/**
 * Serve the guest image with Range support. Cloudflare's asset server ignores
 * `Range` and answers 200 with the whole body, which unkernel's lazy reader
 * rejects, so the kernel worker reads it through here.
 *
 * unkernel opens the image with `cache: 'no-cache'` to notice a replaced image,
 * so every boot revalidates: without an `ETag` the browser has nothing to send
 * back, refetches the whole image, and each reload costs megabytes.
 */
async function serveImage(request: Request, env: Env, url: URL): Promise<Response> {
  let cached: CachedImage;
  try {
    cached = await loadImage(env, url);
  } catch (error) {
    return new Response(`${(error as Error).message} (${url.pathname})`, { status: 502 });
  }

  const { bytes, etag } = cached;
  const headers = {
    'accept-ranges': 'bytes',
    'content-type': 'application/octet-stream',
    'cache-control': 'public, max-age=31536000, immutable',
    etag,
  };

  // `If-None-Match` is checked before `Range` (RFC 9110 §13.2.2), so a
  // revalidation answers 304 even when the request asked for a slice.
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }

  const size = bytes.byteLength;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
  if (!range) {
    return new Response(bytes, { headers: { ...headers, 'content-length': String(size) } });
  }

  const start = range[1] ? Number(range[1]) : 0;
  const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  }
  return new Response(bytes.slice(start, end + 1), {
    status: 206,
    headers: {
      ...headers,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(end - start + 1),
    },
  });
}

/** The asset server's headers are immutable, so every response is rebuilt. */
function isolated(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const response = url.pathname.startsWith('/distros/')
      ? await serveImage(request, env, url)
      : await env.ASSETS.fetch(new Request(url, request));
    return isolated(response);
  },
} satisfies ExportedHandler<Env>;
