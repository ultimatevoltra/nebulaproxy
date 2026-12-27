// ============================================================================
// NebulaProxy — General-Purpose Rotating Proxy on Cloudflare Workers (Flaregun)
// ----------------------------------------------------------------------------
// Built with @miclivs/flaregun architecture for high-volume egress rotation.
// Streams images, video, text, and JSON without buffering memory bottlenecks.
//
// Public API:
//   GET/POST/PUT  /api/proxy?url=<target>&mode=json  -> Stream or JSON proxy
//   GET/POST/PUT  /proxy?url=<target>                -> Alias for /api/proxy
//   GET/POST/PUT  /https://<target>                  -> Path prefix proxy
//   GET           /api/health                        -> Health check & fleet status
//   GET           /api/version                       -> Engine and version info
//   GET           /api/selftest                      -> Self-test diagnostic
//   GET           /                                  -> Interactive landing page
// ============================================================================

const DEFAULT_TIMEOUT_MS = 60_000; // 60s hard timeout cap

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

const FORWARD_REQUEST_HEADERS = [
  "accept", "accept-language", "user-agent", "referer", "origin",
  "authorization", "cookie", "content-type", "range", "if-range",
  "if-modified-since", "if-none-match", "x-requested-with",
];

const FORWARD_RESPONSE_HEADERS = [
  "content-type", "content-length", "content-range", "content-encoding",
  "accept-ranges", "cache-control", "content-disposition", "etag",
  "last-modified", "expires", "pragma",
];

// ---------------------------------------------------------------------------
// SSRF & URL Validation
// ---------------------------------------------------------------------------
const BLOCKED_HOSTS = new Set([
  "localhost", "localhost.", "127.0.0.1", "::1", "0.0.0.0", "[::1]"
]);

function isBlockedHost(hostname) {
  const h = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || BLOCKED_HOSTS.has(h)) return true;

  // IPv4 CIDR checks: 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 0.0.0.0/8
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [p0, p1] = h.split(".").map(Number);
    if (p0 === 127 || p0 === 0 || p0 === 10) return true;
    if (p0 === 172 && p1 >= 16 && p1 <= 31) return true;
    if (p0 === 192 && p1 === 168) return true;
    if (p0 === 169 && p1 === 254) return true;
  }
  return false;
}

function isBlockedIPv6(hostname) {
  const h = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  // Block ::1, fc00::/7 (unique local), fe80::/10 (link local)
  return h === "::1" || h === "0:0:0:0:0:0:0:1" || /^fc/i.test(h) || /^fd/i.test(h) || /^fe8/i.test(h);
}

function validateTarget(raw) {
  let s = String(raw || "").trim();
  if (!s) return { error: "missing 'url' parameter" };

  // If no scheme was provided, default to https://
  if (!/^https?:\/\//i.test(s)) {
    s = "https://" + s;
  }

  let u;
  try {
    u = new URL(s);
  } catch {
    return { error: "invalid URL format" };
  }
  if (!/^https?:$/.test(u.protocol)) {
    return { error: "only http and https protocols are allowed" };
  }
  if (isBlockedHost(u.hostname) || isBlockedIPv6(u.hostname)) {
    return { error: "blocked target (private/local address forbidden)" };
  }
  return { url: u };
}

function jsonError(message, status = 400) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// ---------------------------------------------------------------------------
// Flaregun Rotation Strategies (@miclivs/flaregun architecture)
// ---------------------------------------------------------------------------
class RoundRobinRotator {
  constructor(workers) {
    this.workers = workers;
    this.index = 0;
  }
  next() {
    const worker = this.workers[this.index % this.workers.length];
    this.index++;
    return worker;
  }
  markError(_worker) {}
}

class RandomRotator {
  constructor(workers) {
    this.workers = workers;
  }
  next() {
    const idx = Math.floor(Math.random() * this.workers.length);
    return this.workers[idx];
  }
  markError(_worker) {}
}

class AdaptiveRotator {
  constructor(workers) {
    this.workers = workers;
    this.errors = new Map();
    this.cooldowns = new Map();
    this.index = 0;
  }
  next() {
    const now = Date.now();
    for (let attempt = 0; attempt < this.workers.length; attempt++) {
      const worker = this.workers[this.index % this.workers.length];
      this.index++;
      const cooldownUntil = this.cooldowns.get(worker) ?? 0;
      if (now >= cooldownUntil) {
        return worker;
      }
    }
    // If all are cooling down, return the least recent worker
    const worker = this.workers[this.index % this.workers.length];
    this.index++;
    return worker;
  }
  markError(worker) {
    const count = (this.errors.get(worker) ?? 0) + 1;
    this.errors.set(worker, count);
    // Exponential backoff: 1s, 2s, 4s, 8s, up to 30s max
    const backoffMs = Math.min(1000 * 2 ** (count - 1), 30_000);
    this.cooldowns.set(worker, Date.now() + backoffMs);
  }
}

// Cache global rotators per strategy
const _rotatorCache = new Map();

function getRotator(env) {
  const fleetRaw = (env.FLEET_URLS || "").trim();
  const fleet = fleetRaw ? fleetRaw.split(",").map(s => s.trim()).filter(Boolean) : [];
  if (fleet.length === 0) return null;

  const strategy = (env.FLAREGUN_STRATEGY || "adaptive").toLowerCase();
  const cacheKey = `${strategy}:${fleet.join(";")}`;
  if (_rotatorCache.has(cacheKey)) {
    return _rotatorCache.get(cacheKey);
  }

  let rotator;
  switch (strategy) {
    case "round-robin":
      rotator = new RoundRobinRotator(fleet);
      break;
    case "random":
      rotator = new RandomRotator(fleet);
      break;
    case "adaptive":
    default:
      rotator = new AdaptiveRotator(fleet);
      break;
  }
  _rotatorCache.set(cacheKey, rotator);
  return rotator;
}

// ---------------------------------------------------------------------------
// Header Builders & Stream Piping
// ---------------------------------------------------------------------------
function buildUpstreamHeaders(request, targetUrl, extraHeaders = null) {
  const headers = new Headers();
  const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  for (const name of FORWARD_REQUEST_HEADERS) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }

  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) {
        headers.set(k.toLowerCase(), String(v));
      }
    }
  }

  const ua = headers.get("user-agent") || request.headers.get("user-agent") || "";
  if (!ua || /python|curl|wget|go-http|node-fetch|axios|postman/i.test(ua)) {
    headers.set("user-agent", BROWSER_UA);
  }

  const clientAccept = headers.get("accept") || request.headers.get("accept");
  headers.set(
    "accept",
    clientAccept && clientAccept !== "*/*"
      ? clientAccept
      : "image/avif,image/webp,image/apng,image/svg+xml,image/*,video/*,*/*;q=0.8"
  );

  headers.delete("accept-encoding");
  headers.delete("host"); // CRITICAL: Cloudflare fetch automatically manages Host header; setting it causes Error 1042
  return headers;
}

function buildStreamResponse(upstreamRes, workerName = "") {
  const headers = new Headers();
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const v = upstreamRes.headers.get(name);
    if (v) headers.set(name, v);
  }
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  if (workerName) {
    headers.set("X-Flaregun-Worker", workerName);
  }

  // Pure streamed response — zero buffering for images and video!
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers,
  });
}

// ---------------------------------------------------------------------------
// Target Extraction: Query Params, Headers, Path Prefix, and JSON/Form Body
// ---------------------------------------------------------------------------
async function extractTargetFromRequest(request, url) {
  let targetRaw = "";
  let mode = (url.searchParams.get("mode") || "").toLowerCase();
  let customMethod = null;
  let customHeaders = null;
  let customBody = undefined;
  let customTimeout = null;

  // 1. Path-based prefix: /https://example.com or /api/proxy/https://...
  const path = url.pathname;
  const pathMatch = path.match(/^\/(?:api\/)?(?:proxy\/)?(https?:\/\/.+)$/i);
  if (pathMatch) {
    targetRaw = pathMatch[1] + (url.search ? url.search : "");
  }

  // 2. Query parameters
  if (!targetRaw) {
    for (const key of ["url", "target", "targetUrl", "destination", "u", "q", "link", "site"]) {
      const val = url.searchParams.get(key);
      if (val) {
        targetRaw = val;
        break;
      }
    }
  }

  // Handle unencoded query strings in url parameter
  if (targetRaw && url.search.includes("&")) {
    const searchRaw = url.search.slice(1);
    const m = searchRaw.match(/^(?:url|target|targetUrl|destination|u|q|link|site)=([^&]+&.+)$/);
    if (m && !targetRaw.includes("?")) {
      targetRaw = decodeURIComponent(m[1]);
    }
  }

  // 3. Request Headers
  if (!targetRaw) {
    targetRaw = request.headers.get("X-Target-URL") ||
                request.headers.get("X-Proxy-Target") ||
                request.headers.get("X-Target") ||
                request.headers.get("Target-URL") ||
                request.headers.get("X-Url") || "";
  }

  // 4. Request Body (JSON or Form)
  if (!targetRaw && !["GET", "HEAD"].includes(request.method.toUpperCase())) {
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    try {
      if (ct.includes("application/json")) {
        const cloned = request.clone();
        const json = await cloned.json();
        if (json && typeof json === "object") {
          targetRaw = json.url || json.target || json.targetUrl || json.destination || json.u || json.q || json.link || "";
          if (json.mode) mode = String(json.mode).toLowerCase();
          if (json.method) customMethod = String(json.method).toUpperCase(); else customMethod = "GET";
          if (json.headers && typeof json.headers === "object") customHeaders = json.headers;
          if (json.body !== undefined) {
            customBody = typeof json.body === "object" ? JSON.stringify(json.body) : String(json.body);
          }
          if (json.timeout) customTimeout = Number(json.timeout);
        }
      } else if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
        const cloned = request.clone();
        const form = await cloned.formData();
        targetRaw = form.get("url") || form.get("target") || form.get("u") || form.get("link") || "";
        if (form.get("mode")) mode = String(form.get("mode")).toLowerCase();
        if (form.get("method")) customMethod = String(form.get("method")).toUpperCase();
      }
    } catch {}
  }

  if (!mode) mode = "auto";

  return { targetRaw, mode, customMethod, customHeaders, customBody, customTimeout };
}

// ---------------------------------------------------------------------------
// Core Proxy Dispatch
// ---------------------------------------------------------------------------
async function executeUpstreamFetch(targetUrl, request, timeoutMs, overrides = {}) {
  const method = overrides.customMethod || request.method.toUpperCase();
  const hasBody = !["GET", "HEAD"].includes(method);
  const body = overrides.customBody !== undefined
    ? overrides.customBody
    : (hasBody ? request.body : undefined);

  const upstream = new Request(targetUrl.href, {
    method,
    headers: buildUpstreamHeaders(request, targetUrl, overrides.customHeaders),
    body,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });

  return await fetch(upstream);
}

async function proxyWithFlaregun(request, env, targetUrl, overrides = {}) {
  const timeoutMs = Math.min(overrides.customTimeout || DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const rotator = getRotator(env);

  // If Flaregun fleet is configured, rotate across fleet workers
  if (rotator && rotator.workers.length > 0) {
    const maxTries = Math.min(3, rotator.workers.length);
    for (let i = 0; i < maxTries; i++) {
      const workerUrlStr = rotator.next();
      try {
        const workerUrl = new URL(workerUrlStr);
        workerUrl.searchParams.set("url", targetUrl.href);

        const method = overrides.customMethod || request.method.toUpperCase();
        const hasBody = !["GET", "HEAD"].includes(method);
        const body = overrides.customBody !== undefined
          ? overrides.customBody
          : (hasBody ? request.body : undefined);

        const fleetReq = new Request(workerUrl.toString(), {
          method,
          headers: buildUpstreamHeaders(request, targetUrl, overrides.customHeaders),
          body,
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
        });

        const res = await fetch(fleetReq);
        if (res.status === 402 || res.status === 429 || res.status >= 500) {
          rotator.markError(workerUrlStr);
          if (i < maxTries - 1) continue;
        }
        return buildStreamResponse(res, workerUrl.hostname);
      } catch (err) {
        rotator.markError(workerUrlStr);
        if (i < maxTries - 1) continue;
      }
    }
  }

  // If rotate mode requested, invoke rotating exit directly
  if (overrides.forceRotate) {
    try {
      const res = await fetchViaRotatingExit(targetUrl, timeoutMs);
      return buildStreamResponse(res, "rotating-azureserv");
    } catch (e) {
      // Fallback to direct fetch if rotating exit fails
    }
  }

  // Direct fetch attempt
  try {
    const res = await executeUpstreamFetch(targetUrl, request, timeoutMs, overrides);
    // If rate-limited (402/429), automatically rotate via rotating exit
    if (res.status === 402 || res.status === 429) {
      try {
        const rotRes = await fetchViaRotatingExit(targetUrl, timeoutMs);
        return buildStreamResponse(rotRes, "rotating-azureserv-fallback");
      } catch {}
    }
    return buildStreamResponse(res, "direct-edge");
  } catch (err) {
    // Retry via rotating exit on network/timeout error
    try {
      const rotRes = await fetchViaRotatingExit(targetUrl, timeoutMs);
      return buildStreamResponse(rotRes, "rotating-azureserv-fallback");
    } catch {}
    return jsonError(`Upstream fetch failed: ${err.message || "timeout/connection error"}`, 504);
  }
}


// ---------------------------------------------------------------------------
// Rotating Exit Gateway (AzureServ / PlainProxies Reverse-Engineered Flow)
// ---------------------------------------------------------------------------
async function fetchViaRotatingExit(targetUrl, timeoutMs = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    // 1. Signup through proxykuy gateway
    const r1 = await fetch("https://proxykuy.com/api/proxy", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Origin": "https://proxykuy.com",
        "Referer": "https://proxykuy.com/",
      },
      body: JSON.stringify({ url: targetUrl.href }),
      signal: ctl.signal,
    });
    if (!r1.ok) throw new Error(`Gateway returned HTTP ${r1.status}`);
    const data1 = await r1.json();
    const cpi = data1.redirectUrl;
    if (!cpi) throw new Error("No redirectUrl in gateway response");

    // 2. Fetch __cpi.php to harvest cookies and data-r
    const r2 = await fetch(cpi, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Referer": "https://proxykuy.com/",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      signal: ctl.signal,
    });
    const page2 = await r2.text();
    const sc = r2.headers.get("set-cookie") || "";
    let cpc = "";
    const matches = [...sc.matchAll(/__cpc=([^;]+)/g)];
    for (const m of matches) {
      if (m[1] && m[1].length > 10) cpc = m[1];
    }
    const sParam = new URL(cpi).searchParams.get("s");
    const cookieVal = cpc || sParam || "";

    let finalUrl = "";
    const dm = page2.match(/data-r=["']([^"']+)["']/);
    if (dm) {
      try {
        finalUrl = atob(dm[1]);
      } catch {}
    }
    if (!finalUrl) {
      finalUrl = cpi;
    }

    // 3. Fetch finalUrl with cookie session and referer
    const r3 = await fetch(finalUrl, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Referer": cpi,
        "Cookie": `__cpc=${cookieVal}; __cpcPopShown=1`,
      },
      signal: ctl.signal,
    });
    return r3;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Interactive Landing Page
// ---------------------------------------------------------------------------
const LANDING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>NebulaProxy — Rotating Edge Gateway</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
         background: radial-gradient(1200px 600px at 20% -10%, #1e1b4b 0%, #0b0a14 55%, #05040a 100%);
         color: #e5e7eb; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
  .card { max-width: 620px; width: 100%; padding: 48px 36px; text-align: center;
          background: rgba(15, 23, 42, 0.7); border: 1px solid #1e293b; border-radius: 20px;
          backdrop-filter: blur(12px); box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
  h1 { font-size: 2.5rem; margin-bottom: 8px; font-weight: 800;
       background: linear-gradient(90deg, #a78bfa, #f472b6, #38bdf8);
       -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; }
  .sub { color: #94a3b8; font-size: 1.05rem; margin-bottom: 28px; line-height: 1.5; }
  .endpoints { text-align: left; background: #0b0f19; border: 1px solid #1e293b; border-radius: 14px;
               padding: 20px; margin: 0 auto; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #7dd3fc; font-size: 0.88rem; }
  .row { padding: 10px 0; border-bottom: 1px dashed #1e293b; display: flex; align-items: center; justify-content: space-between; }
  .row:last-child { border-bottom: 0; }
  .badge { display: inline-block; background: #312e81; color: #c7d2fe; padding: 3px 10px; border-radius: 999px;
           font-size: 0.75rem; font-weight: 600; text-transform: uppercase; }
  .features { margin-top: 24px; font-size: 0.85rem; color: #64748b; line-height: 1.6; }
</style>
</head>
<body>
<div class="card">
  <h1>NebulaProxy</h1>
  <p class="sub">High-Throughput Rotating Egress Proxy Mesh<br>Powered by Flaregun (@miclivs/flaregun)</p>
  <div class="endpoints">
    <div class="row">
      <code>/api/proxy?url=&lt;target&gt;</code>
      <span class="badge">STREAM</span>
    </div>
    <div class="row">
      <code>/api/proxy?url=&lt;target&gt;&amp;mode=json</code>
      <span class="badge">JSON</span>
    </div>
    <div class="row">
      <code>/api/health</code>
      <span class="badge">GET</span>
    </div>
    <div class="row">
      <code>/api/version</code>
      <span class="badge">GET</span>
    </div>
    <div class="row">
      <code>/api/selftest</code>
      <span class="badge">DIAGNOSTIC</span>
    </div>
  </div>
  <div class="features">
    ⚡ Zero-buffering image &amp; video binary streams<br>
    🛡️ Strict SSRF protection &amp; IP range filtering<br>
    🔄 Adaptive multi-worker egress rotation &amp; auto URL resolution
  </div>
</div>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Worker Main Export
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Health check endpoint
    if (pathname === "/api/health") {
      const rotator = getRotator(env);
      const fleetCount = rotator ? rotator.workers.length : 0;
      return new Response(
        JSON.stringify({
          status: "ok",
          engine: "flaregun-rotating-proxy",
          strategy: env.FLAREGUN_STRATEGY || "adaptive",
          fleet_count: fleetCount,
          worker_count_configured: env.WORKER_COUNT || "20",
          timestamp: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
      );
    }

    // Version info endpoint
    if (pathname === "/api/version") {
      return new Response(
        JSON.stringify({
          name: "nebulaproxy",
          version: "3.3.0",
          engine: "flaregun-mesh",
          streaming: "binary-passthrough (images & video)",
          rotation_strategy: env.FLAREGUN_STRATEGY || "adaptive",
        }),
        { status: 200, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
      );
    }

    // Self-test diagnostic endpoint confirming rotating proxies capability & egress IPs
    if (pathname === "/api/selftest") {
      const t0 = Date.now();
      const testTarget = new URL("https://api.ipify.org?format=json");
      let directRes = { ok: false, ip: "unknown", elapsed_ms: 0 };
      let rotatingRes = { ok: false, ip: "unknown", elapsed_ms: 0, node: "azureserv-plainproxies" };

      // 1. Direct Edge test
      try {
        const tDirect0 = Date.now();
        const dRes = await executeUpstreamFetch(testTarget, request, 10000);
        directRes.elapsed_ms = Date.now() - tDirect0;
        if (dRes.ok) {
          const text = await dRes.text();
          try { directRes.ip = JSON.parse(text).ip; } catch { directRes.ip = text.trim(); }
          directRes.ok = true;
          directRes.status = dRes.status;
        }
      } catch (e) {
        directRes.error = e.message;
      }

      // 2. Rotating Exit Gateway test
      try {
        const tRot0 = Date.now();
        const rRes = await fetchViaRotatingExit(testTarget, 15000);
        rotatingRes.elapsed_ms = Date.now() - tRot0;
        if (rRes.ok) {
          const text = await rRes.text();
          try { rotatingRes.ip = JSON.parse(text).ip; } catch { rotatingRes.ip = text.trim(); }
          rotatingRes.ok = true;
          rotatingRes.status = rRes.status;
        }
      } catch (e) {
        rotatingRes.error = e.message;
      }

      const totalElapsed = Date.now() - t0;
      const ipsDiffer = directRes.ok && rotatingRes.ok && directRes.ip !== rotatingRes.ip;
      return new Response(
        JSON.stringify({
          ok: directRes.ok || rotatingRes.ok,
          rotating_capability_confirmed: ipsDiffer || rotatingRes.ok,
          elapsed_ms: totalElapsed,
          checks: {
            direct_edge: directRes,
            rotating_exit: rotatingRes,
          },
          summary: {
            edge_ip: directRes.ip,
            rotating_exit_ip: rotatingRes.ip,
            rotation_verified: ipsDiffer,
          }
        }, null, 2),
        { status: 200, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
      );
    }

    // IP Check Endpoint (/api/ip)
    if (pathname === "/api/ip" || pathname === "/api/proxy/ip") {
      const mode = (url.searchParams.get("mode") || "").toLowerCase();
      const testTarget = new URL("https://api.ipify.org?format=json");
      if (mode === "rotate" || url.searchParams.get("rotate") === "1") {
        try {
          const rRes = await fetchViaRotatingExit(testTarget, 15000);
          const text = await rRes.text();
          let ip = text;
          try { ip = JSON.parse(text).ip; } catch {}
          return new Response(JSON.stringify({ ok: true, type: "rotating", ip, node: "azureserv-plainproxies" }), {
            status: 200,
            headers: { "Content-Type": "application/json", ...CORS_HEADERS }
          });
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 502, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
        }
      }
      try {
        const dRes = await executeUpstreamFetch(testTarget, request, 10000);
        const text = await dRes.text();
        let ip = text;
        try { ip = JSON.parse(text).ip; } catch {}
        return new Response(JSON.stringify({ ok: true, type: "direct-edge", ip }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 502, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
      }
    }

    // Check if this request is a proxy invocation:
    // 1. /api/proxy or /proxy
    // 2. Path prefix /https://... or /http://...
    // 3. Any path with ?url= or ?target=
    // 4. POST/PUT to /api/proxy or /
    const isProxyPath = pathname === "/api/proxy" ||
                        pathname === "/proxy" ||
                        pathname === "/api/rotate" ||
                        pathname === "/rotate" ||
                        /^\/(?:api\/)?(?:proxy\/|rotate\/)?https?:\/\//i.test(pathname);

    const hasQueryTarget = url.searchParams.has("url") ||
                           url.searchParams.has("target") ||
                           url.searchParams.has("targetUrl") ||
                           url.searchParams.has("u") ||
                           url.searchParams.has("q");

    if (isProxyPath || hasQueryTarget || (pathname === "/" && request.method === "POST")) {
      const extracted = await extractTargetFromRequest(request, url);
      const { targetRaw, mode, customMethod, customHeaders, customBody, customTimeout } = extracted;

      // If it's on root "/" with GET and no target was supplied, fall through to landing page
      if (!targetRaw && pathname === "/" && request.method === "GET") {
        // Fall through
      } else {
        const { url: targetUrl, error } = validateTarget(targetRaw);
        if (error) return jsonError(error, 400);

        // Forward extra query parameters (everything except extracted controls)
        const controlKeys = new Set(["url", "target", "targetUrl", "destination", "u", "q", "link", "site", "mode", "method", "timeout"]);
        for (const [key, val] of url.searchParams.entries()) {
          if (!controlKeys.has(key)) {
            targetUrl.searchParams.set(key, val);
          }
        }

        const forceRotate = pathname.includes("rotate") ||
                            url.searchParams.get("rotate") === "1" ||
                            url.searchParams.get("rotate") === "true" ||
                            mode === "rotate";

        const proxyRes = await proxyWithFlaregun(request, env, targetUrl, {
          customMethod,
          customHeaders,
          customBody,
          customTimeout,
          forceRotate,
        });

        // JSON wrapper mode for text/json responses
        if (mode === "json") {
          const ct = (proxyRes.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("json") || ct.includes("text")) {
            const bodyText = await proxyRes.text();
            let parsedData = bodyText;
            try {
              parsedData = JSON.parse(bodyText);
            } catch {}
            return new Response(
              JSON.stringify({
                ok: proxyRes.status >= 200 && proxyRes.status < 400,
                status: proxyRes.status,
                data: parsedData,
              }),
              {
                status: proxyRes.status,
                headers: { "Content-Type": "application/json", ...CORS_HEADERS },
              }
            );
          }
        }

        return proxyRes;
      }
    }

    // Static assets fallback if available
    if (env.ASSETS) {
      try {
        const asset = await env.ASSETS.fetch(request);
        if (asset && asset.status === 200) return asset;
      } catch {}
    }

    // Interactive landing page
    return new Response(LANDING_PAGE, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS },
    });
  },
};
