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

/** The guest image, kept per isolate so a Range request is a slice, not a download. */
let image: Promise<ArrayBuffer> | undefined;

function loadImage(env: Env, url: URL): Promise<ArrayBuffer> {
  image ??= env.ASSETS.fetch(url.toString())
    .then(async (response) => {
      if (!response.ok) throw new Error(`guest image: HTTP ${response.status}`);
      return response.arrayBuffer();
    })
    .catch((error: unknown) => {
      image = undefined;
      throw error;
    });
  return image;
}

/**
 * Serve the guest image with Range support. Cloudflare's asset server ignores
 * `Range` and answers 200 with the whole body, which unkernel's lazy reader
 * rejects, so the kernel worker reads it through here.
 */
async function serveImage(request: Request, env: Env, url: URL): Promise<Response> {
  let bytes: ArrayBuffer;
  try {
    bytes = await loadImage(env, url);
  } catch (error) {
    return new Response(`${(error as Error).message} (${url.pathname})`, { status: 502 });
  }

  const headers = {
    'accept-ranges': 'bytes',
    'content-type': 'application/octet-stream',
    'cache-control': 'public, max-age=31536000, immutable',
  };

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
