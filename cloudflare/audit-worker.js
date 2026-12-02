const MAX_BYTES = 32 * 1024;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_PER_IP = 30;
const RATE_LIMIT_GLOBAL = 120;
const RATE_BUCKET_CAP = 4096;

// Per-isolate sliding-window buckets: client IP and a global bucket.
const buckets = (globalThis.__auditRateBuckets ||= new Map());

function deny(status = 404) {
  return new Response("Not found", { status });
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function rateLimited(key, limit) {
  const now = Date.now();
  const windowStart = now - RATE_WINDOW_MS;
  let times = buckets.get(key);
  if (!times) {
    if (buckets.size >= RATE_BUCKET_CAP) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [bucketKey, bucketTimes] of buckets) {
        if (bucketTimes.length && bucketTimes[0] < oldestTime) {
          oldestTime = bucketTimes[0];
          oldestKey = bucketKey;
        }
      }
      if (oldestKey !== null) buckets.delete(oldestKey);
    }
    times = [];
    buckets.set(key, times);
  }
  while (times.length && times[0] <= windowStart) times.shift();
  if (times.length >= limit) return true;
  times.push(now);
  return false;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return deny();
    }
    const clientIp = request.headers.get("cf-connecting-ip") || "";
    if (rateLimited("*", RATE_LIMIT_GLOBAL) || (clientIp && rateLimited(clientIp, RATE_LIMIT_PER_IP))) {
      return new Response("too many requests", { status: 429 });
    }
    // Compare SHA-256 digests in constant time so the token is never compared
    // byte-by-byte over the network.
    const expected = typeof env.LOG_TOKEN === "string" ? env.LOG_TOKEN : "";
    const auth = request.headers.get("Authorization") || "";
    const expectedHash = expected.length >= 32 ? await sha256Hex(`Bearer ${expected}`) : "";
    const authHash = auth ? await sha256Hex(auth) : "";
    if (!expectedHash || !constantTimeEqual(authHash, expectedHash)) {
      return deny();
    }
    const rawLength = request.headers.get("Content-Length") || "";
    if (rawLength && (!/^\d{1,5}$/.test(rawLength) || Number(rawLength) > MAX_BYTES)) {
      return new Response("too large", { status: 413 });
    }
    const body = await request.text();
    if (body.length > MAX_BYTES) {
      return new Response("too large", { status: 413 });
    }
    try {
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return new Response("invalid", { status: 400 });
      }
    } catch {
      return new Response("invalid", { status: 400 });
    }
    if (env.LOGS) {
      const day = new Date().toISOString().slice(0, 10);
      await env.LOGS.put(`${day}/${crypto.randomUUID()}.json`, body, {
        expirationTtl: 60 * 60 * 24 * 30,
      });
    }
    return new Response(null, { status: 204 });
  },
};
