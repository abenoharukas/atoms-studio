import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

const DEFAULT_UPSTREAM_REGISTRY = (
  process.env.SANDBOX_REGISTRY_UPSTREAM || 'https://registry.npmjs.org'
).replace(/\/+$/, '');

function isPrivateOrLoopbackIp(ip) {
  if (!ip) return true;
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

async function assertSafeUpstreamUrl(targetUrl, allowedOrigin, allowLocalUpstream) {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed protocol: ${parsed.protocol}`);
  }
  if (parsed.origin !== allowedOrigin) {
    throw new Error(`Upstream origin mismatch: ${parsed.origin} !== ${allowedOrigin}`);
  }
  if (allowLocalUpstream) return parsed;
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1') {
    throw new Error(`Disallowed loopback registry target: ${parsed.hostname}`);
  }
  if (net.isIP(parsed.hostname)) {
    if (isPrivateOrLoopbackIp(parsed.hostname)) {
      throw new Error(`Disallowed private IP target: ${parsed.hostname}`);
    }
    return parsed;
  }
  const records = await dns.lookup(parsed.hostname, { all: true }).catch(() => []);
  for (const rec of records) {
    if (isPrivateOrLoopbackIp(rec.address)) {
      throw new Error(`Registry hostname resolved to private/loopback IP: ${rec.address}`);
    }
  }
  return parsed;
}

function rewriteTarballUrls(metaObj, upstreamOrigin, proxyBasePrefix) {
  if (!metaObj || typeof metaObj !== 'object') return metaObj;
  const versions = metaObj.versions;
  if (versions && typeof versions === 'object') {
    for (const verData of Object.values(versions)) {
      if (verData && typeof verData === 'object' && verData.dist && typeof verData.dist.tarball === 'string') {
        const rawTb = verData.dist.tarball;
        try {
          const parsedTb = new URL(rawTb);
          if (parsedTb.origin === upstreamOrigin) {
            verData.dist.tarball = `${proxyBasePrefix}${parsedTb.pathname}${parsedTb.search}`;
          }
        } catch {}
      }
    }
  }
  return metaObj;
}

/**
 * Controlled Local Package Registry Proxy (TODO Section 4)
 *
 * - Runs on 127.0.0.1:<ephemeralPort> managed by the sandbox daemon.
 * - Issues per-install one-time path tokens revoked immediately after install finishes.
 * - Only forwards GET/HEAD metadata & tarballs to the platform-approved upstream registry.
 * - Rewrites tarball URLs to route through this local proxy so install subprocesses under
 *   macOS Seatbelt NEVER need blanket outbound internet (:80/:443/:53) or host proxy env vars!
 */
export function createControlledRegistryProxy(opts = {}) {
  const upstreamBase = (opts.upstreamRegistry || DEFAULT_UPSTREAM_REGISTRY).replace(/\/+$/, '');
  const upstreamParsed = new URL(upstreamBase);
  const upstreamOrigin = upstreamParsed.origin;
  const allowLocalUpstream =
    Boolean(opts.allowLocalUpstream) ||
    upstreamParsed.hostname === '127.0.0.1' ||
    upstreamParsed.hostname === 'localhost';

  /** @type {Map<string, { sandboxId: string; expiresAt: number }>} */
  const activeTokens = new Map();
  let boundPort = null;
  let boundOrigin = null;

  function grantInstallToken(sandboxId, ttlMs = 3 * 60 * 1000) {
    const token = crypto.randomBytes(18).toString('base64url');
    activeTokens.set(token, {
      sandboxId: String(sandboxId || ''),
      expiresAt: Date.now() + ttlMs,
    });
    return {
      token,
      port: boundPort,
      registryUrl: `${boundOrigin}/r/${token}`,
    };
  }

  function revokeInstallToken(token) {
    if (token) activeTokens.delete(token);
  }

  async function fetchUpstreamStrict(urlStr, method, acceptHeader) {
    let currentUrl = urlStr;
    for (let hops = 0; hops < 4; hops += 1) {
      await assertSafeUpstreamUrl(currentUrl, upstreamOrigin, allowLocalUpstream);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      let resp;
      try {
        resp = await fetch(currentUrl, {
          method,
          headers: acceptHeader ? { accept: acceptHeader } : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) return resp;
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      return resp;
    }
    throw new Error('Too many redirects from upstream registry');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Only read-only package downloads are permitted' }));
        return;
      }

      const parsedUrl = new URL(req.url || '/', boundOrigin || 'http://127.0.0.1');
      const match = parsedUrl.pathname.match(/^\/r\/([^/]+)(\/.*)?$/);
      if (!match) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Missing controlled registry install token' }));
        return;
      }

      const token = match[1];
      const subPath = match[2] || '/';
      const info = activeTokens.get(token);
      if (!info || info.expiresAt <= Date.now()) {
        activeTokens.delete(token);
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Controlled registry install token expired or revoked' }));
        return;
      }

      // Reject path traversal or arbitrary absolute URL smuggling
      if (subPath.includes('..') || subPath.startsWith('//')) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid package path' }));
        return;
      }

      const targetUpstream = `${upstreamBase}${subPath}${parsedUrl.search || ''}`;
      const upstreamRes = await fetchUpstreamStrict(targetUpstream, method, req.headers.accept);
      const contentType = String(upstreamRes.headers.get('content-type') || 'application/octet-stream');
      const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());

      // Rewrite tarball URLs inside npm metadata JSON to stay strictly inside this controlled proxy!
      if (
        upstreamRes.ok &&
        method === 'GET' &&
        (contentType.includes('json') || contentType.includes('vnd.npm.install-v1')) &&
        !subPath.endsWith('.tgz')
      ) {
        try {
          const parsedMeta = JSON.parse(rawBuf.toString('utf8'));
          const proxyBasePrefix = `${boundOrigin}/r/${token}`;
          rewriteTarballUrls(parsedMeta, upstreamOrigin, proxyBasePrefix);
          const rewrittenBuf = Buffer.from(JSON.stringify(parsedMeta), 'utf8');
          res.writeHead(upstreamRes.status, {
            'Content-Type': contentType,
            'Content-Length': String(rewrittenBuf.length),
            'Cache-Control': 'no-store',
          });
          res.end(rewrittenBuf);
          return;
        } catch {
          // Fall through to raw bytes if not JSON
        }
      }

      res.writeHead(upstreamRes.status, {
        'Content-Type': contentType,
        'Content-Length': String(rawBuf.length),
        'Cache-Control': 'no-store',
      });
      res.end(rawBuf);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: `Controlled registry proxy blocked or failed: ${err instanceof Error ? err.message : String(err)}`,
        })
      );
    }
  });

  // Explicitly block HTTP CONNECT tunneling
  server.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind controlled registry proxy'));
          return;
        }
        boundPort = addr.port;
        boundOrigin = `http://127.0.0.1:${boundPort}`;
        resolve({ port: boundPort, origin: boundOrigin, upstreamOrigin });
      });
    });
  }

  function close() {
    activeTokens.clear();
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
    grantInstallToken,
    revokeInstallToken,
    get port() {
      return boundPort;
    },
    get origin() {
      return boundOrigin;
    },
    get upstreamOrigin() {
      return upstreamOrigin;
    },
  };
}
