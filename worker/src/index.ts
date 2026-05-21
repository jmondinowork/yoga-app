interface Env {
  TOKEN_SECRET: string;
  ALLOWED_ORIGIN: string;
}

interface TokenPayload {
  url: string; // presigned R2 URL
  uid: string;
  exp: number;
}

async function verifyToken(token: string, secret: string): Promise<TokenPayload | null> {
  const dotIndex = token.indexOf(".");
  if (dotIndex === -1) return null;

  const payloadB64 = token.slice(0, dotIndex);
  const sigB64 = token.slice(dotIndex + 1);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  let sigBytes: Uint8Array;
  try {
    sigBytes = Uint8Array.from(atob(sigB64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }

  const valid = await crypto.subtle.verify(
    "HMAC",
    cryptoKey,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!valid) return null;

  try {
    return JSON.parse(atob(payloadB64)) as TokenPayload;
  } catch {
    return null;
  }
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.ALLOWED_ORIGIN;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(origin), "Access-Control-Max-Age": "86400" },
      });
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const token = url.searchParams.get("token");

    if (!token) {
      return new Response("Unauthorized", { status: 401, headers: corsHeaders(origin) });
    }

    const payload = await verifyToken(token, env.TOKEN_SECRET);
    if (!payload) {
      return new Response("Invalid token", { status: 401, headers: corsHeaders(origin) });
    }
    if (Date.now() > payload.exp) {
      return new Response("Token expired", { status: 401, headers: corsHeaders(origin) });
    }

    // Forward range header for video seeking support
    const rangeHeader = request.headers.get("Range");
    const fetchHeaders: Record<string, string> = {};
    if (rangeHeader) fetchHeaders["Range"] = rangeHeader;

    const r2Response = await fetch(payload.url, { headers: fetchHeaders });

    if (!r2Response.ok && r2Response.status !== 206) {
      return new Response("Not Found", { status: 404, headers: corsHeaders(origin) });
    }

    const responseHeaders = new Headers(corsHeaders(origin));
    // Forward relevant headers from R2
    for (const key of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"]) {
      const val = r2Response.headers.get(key);
      if (val) responseHeaders.set(key, val);
    }
    responseHeaders.set("Accept-Ranges", "bytes");
    responseHeaders.set("Cache-Control", "private, max-age=14400");
    responseHeaders.set("Content-Disposition", "inline");

    return new Response(r2Response.body, {
      status: r2Response.status,
      headers: responseHeaders,
    });
  },
};
