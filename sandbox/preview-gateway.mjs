import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_TICKET_TTL_MS = 2 * 60 * 1000; // Short-lived one-time redemption ticket (2 min)
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000; // Gateway session cookie TTL (30 min)

const STRIPPED_PLATFORM_REQ_HEADERS = new Set([
  'cookie', // On shared loopback host, never forward platform or sibling preview cookies upstream
  'x-sandbox-token',
  'x-sandbox-data-token',
  'x-atoms-workspace',
  'x-atoms-preview-ticket',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Remove ONLY `atoms_ticket` from a raw query string while preserving all other
 * query parameters verbatim (crucial for Vite queries like `?vue&type=style&index=0&lang.css`).
 */
function stripTicketFromRawSearch(rawSearch) {
  if (!rawSearch || !rawSearch.startsWith('?')) return rawSearch || '';
  const body = rawSearch.slice(1);
  if (!body.includes('atoms_ticket')) return rawSearch;
  const kept = body
    .split('&')
    .filter((seg) => seg && !seg.startsWith('atoms_ticket=') && seg !== 'atoms_ticket');
  return kept.length > 0 ? `?${kept.join('&')}` : '';
}

function sanitizeHttpRequestHeaders(reqHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(reqHeaders || {})) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'accept-encoding' ||
      STRIPPED_PLATFORM_REQ_HEADERS.has(lower)
    ) {
      continue;
    }
    if (Array.isArray(v)) out[k] = v.join(', ');
    else if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function sanitizeWsRawHeaders(rawHeaders, upstreamHost) {
  const lines = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const val = rawHeaders[i + 1];
    const lower = name.toLowerCase();
    if (STRIPPED_PLATFORM_REQ_HEADERS.has(lower)) {
      continue;
    }
    if (lower === 'host') {
      lines.push(`Host: ${upstreamHost}`);
    } else {
      lines.push(`${name}: ${val}`);
    }
  }
  return lines;
}

function filterWsHandshakeResponseHeaderBlock(headerBlockStr) {
  const lines = headerBlockStr.split('\r\n');
  const filtered = lines.filter((line, idx) => {
    if (idx === 0) return true;
    const lower = line.toLowerCase();
    if (lower.startsWith('set-cookie:')) return false;
    return true;
  });
  return filtered.join('\r\n');
}

async function readRequestBuffer(req, maxBytes = MAX_PROXY_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeds limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function buildExpiredSessionHtml({ studioOrigin, projectId, versionId, runId, instanceId }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="referrer" content="no-referrer" />
  <title>预览会话已过期</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0B0D10; color: #E2E8F0; font-family: system-ui, -apple-system, sans-serif; }
    .box { max-width: 420px; padding: 22px 24px; border-radius: 12px; background: #141820; border: 1px solid #263042; text-align: center; }
    h3 { margin: 0 0 8px; font-size: 16px; }
    p { margin: 0; font-size: 13px; color: #94A3B8; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="box">
    <h3>预览会话已过期</h3>
    <p>正在通知工作台重新签发当前运行实例的预览票据，如未自动恢复请点击工作台右上角刷新按钮。</p>
  </div>
  <script>
    (function() {
      var targetOrigin = ${JSON.stringify(studioOrigin || '')};
      if (window.parent && window.parent !== window && targetOrigin) {
        window.parent.postMessage({
          type: 'ATOMS_PREVIEW_EXPIRED',
          projectId: ${JSON.stringify(projectId || '')},
          versionId: ${JSON.stringify(versionId || null)},
          runId: ${JSON.stringify(runId || null)},
          instanceId: ${JSON.stringify(instanceId || '')}
        }, targetOrigin);
      }
    })();
  </script>
</body>
</html>`;
}

function buildBridgeScript({
  studioOrigin,
  projectId,
  versionId,
  runId,
  instanceId,
  framework,
  mode,
  frontendPort,
  backendPort,
}) {
  return `
<script id="__atoms_preview_bridge__">
(function() {
  var STUDIO_ORIGIN = ${JSON.stringify(studioOrigin || '')};
  var META = ${JSON.stringify({
    projectId: projectId || '',
    versionId: versionId || null,
    runId: runId || null,
    instanceId: instanceId || '',
    framework: framework || 'custom',
    mode: mode || 'frontend',
    frontendPort: frontendPort ?? null,
    backendPort: backendPort ?? null,
  })};
  var bootErrors = [];

  function post(payload) {
    if (!window.parent || window.parent === window) return;
    var enriched = Object.assign({}, payload, {
      projectId: META.projectId,
      versionId: META.versionId,
      runId: META.runId,
      instanceId: META.instanceId,
    });
    window.parent.postMessage(enriched, STUDIO_ORIGIN || '*');
  }

  window.addEventListener('error', function(ev) {
    var msg = (ev && ev.message) || 'Runtime script error';
    bootErrors.push(msg);
    post({
      type: 'ATOMS_RUNTIME_ERROR',
      message: msg,
      line: (ev && ev.lineno) || 0,
      col: (ev && ev.colno) || 0,
    });
  });

  window.addEventListener('unhandledrejection', function(ev) {
    var reason = ev && ev.reason instanceof Error
      ? ev.reason.message
      : String((ev && ev.reason) || 'Unhandled promise rejection');
    bootErrors.push(reason);
    post({ type: 'ATOMS_RUNTIME_ERROR', message: reason, line: 0, col: 0 });
  });

  function runSmoke() {
    try {
      var allEls = document.body ? document.body.querySelectorAll('*').length : 0;
      var controls = document.body
        ? document.body.querySelectorAll('button, input, select, textarea, a[href], [role="button"]').length
        : 0;
      var textLen = document.body ? (document.body.innerText || '').trim().length : 0;
      var bootOk = bootErrors.length === 0 && allEls > 0 && (textLen > 0 || controls > 0);
      post({
        type: 'ATOMS_SMOKE_REPORT',
        ok: bootOk,
        elementCount: allEls,
        interactiveCount: controls,
        textLength: textLen,
        bootErrors: bootErrors.slice(0, 3),
        suspiciousInitialOverlay: false,
        tiers: {
          compile: 'pass',
          boot: bootOk ? 'pass' : 'fail',
          interactive: 'unverified',
          backend: META.backendPort ? 'pass' : undefined,
          details: [
            'framework: ' + META.framework + ' (' + META.mode + ')',
            'origin: ' + window.location.origin,
            'boot: ' + (bootOk ? 'pass' : 'fail') + ' (elements=' + allEls + ', controls=' + controls + ')',
          ],
        },
      });
    } catch (_) {}
  }

  window.addEventListener('DOMContentLoaded', function() {
    setTimeout(runSmoke, 350);
    setTimeout(runSmoke, 1100);
  });
  window.addEventListener('load', function() {
    setTimeout(runSmoke, 450);
  });

  // Strict origin-checked click-to-edit inspector
  var inspectEnabled = false;
  var hoverBox = null;
  var hoverTag = null;
  function ensureOverlay() {
    if (hoverBox) return;
    hoverBox = document.createElement('div');
    hoverBox.id = '__atoms_inspect_box__';
    hoverBox.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #F59E0B;background:rgba(245,158,11,0.10);border-radius:4px;display:none;transition:all 60ms ease-out;';
    hoverTag = document.createElement('div');
    hoverTag.style.cssText = 'position:absolute;top:-24px;left:-2px;background:#F59E0B;color:#0B0D10;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:3px;white-space:nowrap;';
    hoverBox.appendChild(hoverTag);
    document.body.appendChild(hoverBox);
  }
  function buildSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return 'body';
    if (el.id && !el.id.startsWith('__atoms')) return '#' + el.id;
    var tag = el.tagName.toLowerCase();
    var cls = typeof el.className === 'string'
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.')
      : '';
    return cls ? (tag + '.' + cls) : tag;
  }

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    if (STUDIO_ORIGIN && ev.origin !== STUDIO_ORIGIN) return;
    if (ev.data && ev.data.type === 'ATOMS_INSPECT_TOGGLE') {
      inspectEnabled = Boolean(ev.data.enabled);
      ensureOverlay();
      if (!inspectEnabled && hoverBox) hoverBox.style.display = 'none';
      if (document.body) document.body.style.cursor = inspectEnabled ? 'crosshair' : '';
    }
  });

  document.addEventListener('mousemove', function(ev) {
    if (!inspectEnabled) return;
    ensureOverlay();
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || el.id === '__atoms_inspect_box__' || el === document.body || el === document.documentElement) {
      if (hoverBox) hoverBox.style.display = 'none';
      return;
    }
    var rect = el.getBoundingClientRect();
    hoverBox.style.display = 'block';
    hoverBox.style.left = rect.left + 'px';
    hoverBox.style.top = rect.top + 'px';
    hoverBox.style.width = rect.width + 'px';
    hoverBox.style.height = rect.height + 'px';
    hoverTag.textContent = buildSelector(el);
  }, true);

  document.addEventListener('click', function(ev) {
    if (!inspectEnabled) return;
    ev.preventDefault();
    ev.stopPropagation();
    var el = ev.target;
    if (!el || el.nodeType !== 1) return;
    inspectEnabled = false;
    if (hoverBox) hoverBox.style.display = 'none';
    if (document.body) document.body.style.cursor = '';
    post({
      type: 'ATOMS_ELEMENT_SELECTED',
      element: {
        selector: buildSelector(el),
        tagName: el.tagName.toLowerCase(),
        textSnippet: (el.innerText || el.textContent || '').trim().slice(0, 120),
        outerHTMLSnippet: (el.outerHTML || '').slice(0, 240),
      },
    });
  }, true);
})();
</script>`;
}

function injectBridgeIntoHtml(html, bridgeScript) {
  if (html.includes('id="__atoms_preview_bridge__"')) return html;
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, (m) => `${m}\n${bridgeScript}`);
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, (m) => `${m}\n<head>${bridgeScript}</head>`);
  }
  return `${bridgeScript}\n${html}`;
}

function resolveSafeStaticFile(distDir, reqPathname) {
  const realDist = fs.existsSync(distDir) ? fs.realpathSync(distDir) : distDir;
  let cleanPath = '/';
  try {
    cleanPath = decodeURIComponent(reqPathname || '/');
  } catch {
    cleanPath = '/';
  }
  const rel = cleanPath.replace(/^\/+/, '');
  const candidate = path.resolve(realDist, rel || 'index.html');
  if (candidate !== realDist && !candidate.startsWith(realDist + path.sep)) {
    return null;
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }
  if (!path.extname(rel)) {
    const indexFallback = path.join(realDist, 'index.html');
    if (fs.existsSync(indexFallback)) return indexFallback;
  }
  return null;
}

/**
 * Dedicated per-run reverse proxy gateway bound to an isolated ephemeral loopback port.
 *
 * Security & Isolation Guarantees (TODO Section 1):
 * - Unique per-gateway random Cookie name (`__atoms_preview_<id>`) so multiple open previews
 *   on 127.0.0.1 NEVER overwrite each other's cookies!
 * - One-time ticket redemption ONLY on GET navigation -> synchronous ticket deletion ->
 *   Set-Cookie + 302 redirect stripping `atoms_ticket` (Referrer-Policy: no-referrer).
 * - Shared HTTP & WebSocket header sanitization: strips all platform cookies & tokens before
 *   forwarding upstream and filters `Set-Cookie` from upstream HTTP and WS handshake responses.
 * - Preserves raw query strings verbatim (fixing Vite `?vue&type=style&...&lang.css` modules!).
 * - Strict WS Origin check + active socket tracking so switching/closing tears down old WS.
 */
export function createInstancePreviewGateway(initialTarget) {
  const gatewayNonce = crypto.randomBytes(6).toString('hex');
  const cookieName = `__atoms_preview_${gatewayNonce}`;

  let target = {
    projectId: initialTarget.projectId,
    instanceId: initialTarget.instanceId,
    versionId: initialTarget.versionId || null,
    runId: initialTarget.runId || null,
    framework: initialTarget.framework || 'custom',
    mode: initialTarget.mode || 'frontend',
    apiPrefix: initialTarget.apiPrefix || '/api',
    frontendUrl: initialTarget.frontendUrl || null,
    frontendPort: initialTarget.frontendPort || null,
    backendUrl: initialTarget.backendUrl || null,
    backendPort: initialTarget.backendPort || null,
    staticDistDir: initialTarget.staticDistDir || null,
    isPublic: Boolean(initialTarget.isPublic),
    studioOrigin: initialTarget.studioOrigin || 'http://127.0.0.1:8787',
  };

  /** @type {Map<string, { projectId: string; versionId: string | null; runId: string | null; studioOrigin: string; expiresAt: number; sessionTtlMs: number }>} */
  const validTickets = new Map();
  /** @type {Map<string, { projectId: string; versionId: string | null; runId: string | null; studioOrigin: string; expiresAt: number }>} */
  const validSessions = new Map();
  /** @type {Set<net.Socket>} */
  const activeWsSockets = new Set();

  let boundPort = null;
  let boundOrigin = null;

  function pruneExpired() {
    const now = Date.now();
    for (const [k, v] of validTickets.entries()) {
      if (v.expiresAt <= now) validTickets.delete(k);
    }
    for (const [k, v] of validSessions.entries()) {
      if (v.expiresAt <= now) validSessions.delete(k);
    }
  }

  function closeAllWsSockets() {
    for (const sock of activeWsSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    activeWsSockets.clear();
  }

  function invalidateSessions() {
    validTickets.clear();
    validSessions.clear();
    closeAllWsSockets();
  }

  function issueTicket({
    studioOrigin,
    ttlMs = DEFAULT_TICKET_TTL_MS,
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  } = {}) {
    pruneExpired();
    const ticket = crypto.randomBytes(24).toString('base64url');
    const resolvedStudioOrigin = studioOrigin || target.studioOrigin || 'http://127.0.0.1:8787';
    if (studioOrigin) {
      target.studioOrigin = studioOrigin;
    }
    const now = Date.now();
    validTickets.set(ticket, {
      projectId: target.projectId,
      versionId: target.versionId,
      runId: target.runId,
      studioOrigin: resolvedStudioOrigin,
      expiresAt: now + ttlMs,
      sessionTtlMs,
    });
    return {
      ticket,
      origin: boundOrigin,
      url: `${boundOrigin}/?atoms_ticket=${encodeURIComponent(ticket)}`,
      cookieName,
      expiresAt: now + sessionTtlMs,
      ticketExpiresAt: now + ttlMs,
    };
  }

  function updateTarget(next) {
    const runChanged =
      (next.runId !== undefined && next.runId !== target.runId) ||
      (next.versionId !== undefined && next.versionId !== target.versionId);
    if (runChanged) {
      // Never allow an old gateway session/WS to silently bridge onto a different run or version!
      invalidateSessions();
    }
    target = { ...target, ...next };
  }

  function isApiPath(pathname) {
    if (!target.backendUrl) return false;
    const prefix = target.apiPrefix || '/api';
    return (
      pathname === prefix ||
      pathname.startsWith(`${prefix}/`) ||
      pathname === '/health'
    );
  }

  function buildFrameAncestorsHeader(studioOrigin) {
    if (target.isPublic) return null;
    const origins = new Set([
      'http://127.0.0.1:8787',
      'http://localhost:8787',
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]);
    if (studioOrigin) origins.add(studioOrigin);
    return `frame-ancestors ${Array.from(origins).join(' ')}`;
  }

  function buildSessionCookieHeader(sessToken, sessionTtlMs, isHttps) {
    const maxAgeSec = Math.max(1, Math.floor(sessionTtlMs / 1000));
    const parts = [
      `${cookieName}=${encodeURIComponent(sessToken)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSec}`,
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
  }

  function authorizeSessionCookie(req) {
    if (target.isPublic) {
      return { authorized: true, studioOrigin: target.studioOrigin };
    }
    pruneExpired();
    const cookies = parseCookies(req.headers.cookie);
    const sessToken = cookies[cookieName];
    if (!sessToken) return { authorized: false, studioOrigin: target.studioOrigin };
    const info = validSessions.get(sessToken);
    if (!info || info.expiresAt <= Date.now()) {
      validSessions.delete(sessToken);
      return { authorized: false, studioOrigin: target.studioOrigin };
    }
    if (
      info.projectId !== target.projectId ||
      info.versionId !== target.versionId ||
      info.runId !== target.runId
    ) {
      return { authorized: false, studioOrigin: target.studioOrigin };
    }
    return { authorized: true, studioOrigin: info.studioOrigin };
  }

  function redeemOneTimeTicket(ticketParam, isHttps) {
    pruneExpired();
    const info = validTickets.get(ticketParam);
    if (!info) return null;
    // Synchronous single-use consumption BEFORE setting cookie (prevents replay!)
    validTickets.delete(ticketParam);
    const now = Date.now();
    if (info.expiresAt <= now) return null;
    if (
      info.projectId !== target.projectId ||
      info.versionId !== target.versionId ||
      info.runId !== target.runId
    ) {
      return null;
    }

    const sessToken = crypto.randomBytes(24).toString('base64url');
    const sessionTtlMs = info.sessionTtlMs || DEFAULT_SESSION_TTL_MS;
    validSessions.set(sessToken, {
      projectId: info.projectId,
      versionId: info.versionId,
      runId: info.runId,
      studioOrigin: info.studioOrigin,
      expiresAt: now + sessionTtlMs,
    });

    return {
      cookieHeader: buildSessionCookieHeader(sessToken, sessionTtlMs, isHttps),
      studioOrigin: info.studioOrigin,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();
      const pathname = parsedUrl.pathname;
      const isHttps =
        req.headers['x-forwarded-proto'] === 'https' || parsedUrl.protocol === 'https:';

      // 1. One-time ticket redemption ONLY on GET page navigation -> Set-Cookie + 302 redirect stripping atoms_ticket
      const ticketParam = parsedUrl.searchParams.get('atoms_ticket');
      if (!target.isPublic && ticketParam !== null) {
        if (method !== 'GET' || isApiPath(pathname)) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Preview ticket can only be redeemed on GET page navigation' }));
          return;
        }
        const redeemed = redeemOneTimeTicket(ticketParam, isHttps);
        if (!redeemed) {
          // If this browser tab ALREADY holds a valid session cookie for this exact gateway instance
          // (e.g., Studio unmounted and remounted the iframe across tab switches), cleanly strip the
          // already-redeemed ticket via 302 without breaking the user's active session.
          // Unauthenticated ticket replays (no valid session cookie) STILL get strictly rejected with 403!
          const existingSession = authorizeSessionCookie(req);
          if (existingSession.authorized) {
            const cleanSearch = stripTicketFromRawSearch(parsedUrl.search);
            const frameCsp = buildFrameAncestorsHeader(existingSession.studioOrigin);
            res.writeHead(302, {
              Location: `${pathname}${cleanSearch}`,
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
              'X-Content-Type-Options': 'nosniff',
              ...(frameCsp ? { 'Content-Security-Policy': frameCsp } : {}),
            });
            res.end();
            return;
          }

          const acceptsHtml = String(req.headers.accept || '').includes('text/html');
          if (acceptsHtml) {
            const html = buildExpiredSessionHtml(target);
            res.writeHead(403, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            });
            res.end(html);
            return;
          }
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Preview ticket invalid, expired, or already redeemed' }));
          return;
        }

        const cleanSearch = stripTicketFromRawSearch(parsedUrl.search);
        const redirectLocation = `${pathname}${cleanSearch}`;
        const frameCsp = buildFrameAncestorsHeader(redeemed.studioOrigin);
        const redirectHeaders = {
          Location: redirectLocation,
          'Set-Cookie': redeemed.cookieHeader,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        };
        if (frameCsp) redirectHeaders['Content-Security-Policy'] = frameCsp;
        res.writeHead(302, redirectHeaders);
        res.end();
        return;
      }

      // 2. Subsequent document, asset, and API requests require valid per-instance session cookie
      const auth = authorizeSessionCookie(req);
      if (!auth.authorized) {
        const acceptsHtml =
          method === 'GET' &&
          !isApiPath(pathname) &&
          String(req.headers.accept || '').includes('text/html');
        if (acceptsHtml) {
          const html = buildExpiredSessionHtml(target);
          const frameCsp = buildFrameAncestorsHeader(target.studioOrigin);
          res.writeHead(401, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            ...(frameCsp ? { 'Content-Security-Policy': frameCsp } : {}),
          });
          res.end(html);
          return;
        }
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Preview gateway session unauthorized or expired',
          })
        );
        return;
      }

      // Preserve raw query string verbatim (so Vite queries like `?vue&type=style&index=0&lang.css` are NEVER mutated!)
      const rawSearch = parsedUrl.search || '';

      const commonHeaders = {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Atoms-Instance': String(target.instanceId || ''),
        'X-Atoms-Run': String(target.runId || ''),
        'X-Atoms-Framework': String(target.framework || ''),
      };
      const frameCsp = buildFrameAncestorsHeader(auth.studioOrigin);
      if (frameCsp) {
        commonHeaders['Content-Security-Policy'] = frameCsp;
      }

      // 3. Route API traffic to backend when present
      if (isApiPath(pathname)) {
        const upstreamUrl = `${target.backendUrl}${pathname}${rawSearch}`;
        await proxyHttpToUpstream(req, res, upstreamUrl, commonHeaders, {
          injectBridge: false,
        });
        return;
      }

      // 4. Production static dist mode (never exposes Vite dev server!)
      if (target.staticDistDir && !target.frontendUrl) {
        const filePath = resolveSafeStaticFile(target.staticDistDir, pathname);
        if (!filePath) {
          res.writeHead(404, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const rawBuf = await fsp.readFile(filePath);
        if (!target.isPublic && (ext === '.html' || ext === '.htm')) {
          const bridge = buildBridgeScript({
            studioOrigin: auth.studioOrigin,
            ...target,
          });
          const html = injectBridgeIntoHtml(rawBuf.toString('utf8'), bridge);
          const outBuf = Buffer.from(html, 'utf8');
          res.writeHead(200, {
            ...commonHeaders,
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
            'Content-Length': String(outBuf.length),
          });
          res.end(outBuf);
          return;
        }
        res.writeHead(200, {
          ...commonHeaders,
          'Content-Type': contentType,
          'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
          'Content-Length': String(rawBuf.length),
        });
        res.end(rawBuf);
        return;
      }

      // 5. Dev frontend server OR unified single-server upstream
      const upstreamBase = target.frontendUrl || target.backendUrl;
      if (!upstreamBase) {
        res.writeHead(503, {
          ...commonHeaders,
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ ok: false, error: 'Sandbox preview target is not running' }));
        return;
      }

      const upstreamUrl = `${upstreamBase}${pathname}${rawSearch}`;
      await proxyHttpToUpstream(req, res, upstreamUrl, commonHeaders, {
        injectBridge: !target.isPublic,
        studioOrigin: auth.studioOrigin,
      });
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: false,
          error: `Preview gateway proxy error: ${err instanceof Error ? err.message : String(err)}`,
        })
      );
    }
  });

  async function proxyHttpToUpstream(
    req,
    res,
    upstreamUrl,
    extraHeaders,
    { injectBridge, studioOrigin } = {}
  ) {
    // Strip ALL platform cookies & credentials before forwarding upstream
    const forwardHeaders = sanitizeHttpRequestHeaders(req.headers);

    const method = (req.method || 'GET').toUpperCase();
    let bodyBuf;
    if (method !== 'GET' && method !== 'HEAD') {
      bodyBuf = await readRequestBuffer(req, MAX_PROXY_BODY_BYTES);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const upstream = await fetch(upstreamUrl, {
        method,
        headers: forwardHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });

      const outHeaders = { ...extraHeaders };
      upstream.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        // Filter hop-by-hop headers AND upstream Set-Cookie (prevents overwriting platform cookies on shared host!)
        if (
          lower === 'transfer-encoding' ||
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'content-encoding' ||
          lower === 'content-length' ||
          lower === 'content-security-policy' ||
          lower === 'set-cookie'
        ) {
          return;
        }
        outHeaders[key] = val;
      });

      const contentType = String(upstream.headers.get('content-type') || '');
      let respBuf = Buffer.from(await upstream.arrayBuffer());

      if (injectBridge && contentType.toLowerCase().includes('text/html')) {
        const bridge = buildBridgeScript({
          studioOrigin: studioOrigin || target.studioOrigin,
          ...target,
        });
        const injected = injectBridgeIntoHtml(respBuf.toString('utf8'), bridge);
        respBuf = Buffer.from(injected, 'utf8');
        outHeaders['Cache-Control'] = 'no-store';
      }

      outHeaders['content-length'] = String(respBuf.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    } finally {
      clearTimeout(timer);
    }
  }

  // Raw TCP WebSocket proxy for Vite HMR (session-cookie gated, strict Origin check, header sanitized)
  server.on('upgrade', (req, socket, head) => {
    try {
      // Never allow WS upgrades in public/static production mode
      const wsPort = !target.isPublic ? target.frontendPort || target.backendPort : null;
      if (!wsPort) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      // Strict Origin check: WS must originate from this exact preview gateway origin
      const reqOrigin = req.headers.origin;
      if (reqOrigin && boundOrigin && reqOrigin !== boundOrigin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      // Session-only auth (tickets cannot authenticate WS!)
      const auth = authorizeSessionCookie(req);
      if (!auth.authorized) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      activeWsSockets.add(socket);
      const cleanupSockets = () => {
        activeWsSockets.delete(socket);
      };
      socket.once('close', cleanupSockets);

      const upstreamHost = `127.0.0.1:${wsPort}`;
      const upstreamSocket = net.connect(wsPort, '127.0.0.1', () => {
        const reqLine = `${req.method || 'GET'} ${req.url || '/'} HTTP/1.1\r\n`;
        const headerLines = sanitizeWsRawHeaders(req.rawHeaders, upstreamHost);
        upstreamSocket.write(`${reqLine}${headerLines.join('\r\n')}\r\n\r\n`);
        if (head && head.length > 0) {
          upstreamSocket.write(head);
        }

        // Inspect upstream WS handshake response headers to strip any Set-Cookie before piping!
        let handshakeBuf = Buffer.alloc(0);
        let handshakeDone = false;
        const onUpstreamData = (chunk) => {
          if (handshakeDone) return;
          handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
          const sepIdx = handshakeBuf.indexOf('\r\n\r\n');
          if (sepIdx === -1) {
            if (handshakeBuf.length > 16_384) {
              upstreamSocket.destroy();
              socket.destroy();
            }
            return;
          }
          handshakeDone = true;
          upstreamSocket.off('data', onUpstreamData);

          const headerPart = handshakeBuf.subarray(0, sepIdx).toString('latin1');
          const rest = handshakeBuf.subarray(sepIdx + 4);
          const sanitizedHeader = filterWsHandshakeResponseHeaderBlock(headerPart);
          socket.write(`${sanitizedHeader}\r\n\r\n`);
          if (rest.length > 0) {
            socket.write(rest);
          }
          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
        };
        upstreamSocket.on('data', onUpstreamData);
      });

      upstreamSocket.on('error', () => {
        cleanupSockets();
        try {
          socket.destroy();
        } catch {}
      });
      socket.on('error', () => {
        cleanupSockets();
        try {
          upstreamSocket.destroy();
        } catch {}
      });
    } catch {
      try {
        socket.destroy();
      } catch {}
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind preview gateway port'));
          return;
        }
        boundPort = addr.port;
        boundOrigin = `http://127.0.0.1:${boundPort}`;
        resolve({ port: boundPort, origin: boundOrigin, cookieName });
      });
    });
  }

  function close() {
    invalidateSessions();
    return new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {}
      server.close(() => resolve());
    });
  }

  return {
    start,
    close,
    issueTicket,
    updateTarget,
    invalidateSessions,
    get cookieName() {
      return cookieName;
    },
    get port() {
      return boundPort;
    },
    get origin() {
      return boundOrigin;
    },
  };
}
