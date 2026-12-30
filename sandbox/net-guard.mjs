import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '']);
const allowedPortsRaw = String(process.env.ATOMS_ALLOWED_OUTBOUND_PORTS || '');
const ALLOWED_PORTS = new Set(
  allowedPortsRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535)
);

function assertOutboundAllowed(host, port) {
  const normHost = String(host || '127.0.0.1')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const numPort = Number(port);

  if (!ALLOWED_LOOPBACK_HOSTS.has(normHost)) {
    const err = new Error(
      `ERR_SANDBOX_NET_BLOCKED: Outbound network access to "${normHost}" is blocked inside sandbox`
    );
    err.code = 'ERR_SANDBOX_NET_BLOCKED';
    throw err;
  }

  if (ALLOWED_PORTS.size === 0 || !ALLOWED_PORTS.has(numPort)) {
    const err = new Error(
      `ERR_SANDBOX_NET_BLOCKED: Outbound loopback connection to port ${numPort} is not allowlisted`
    );
    err.code = 'ERR_SANDBOX_NET_BLOCKED';
    throw err;
  }
}

function extractUrlTarget(input) {
  if (input instanceof URL) {
    return {
      host: input.hostname,
      port: Number(input.port || (input.protocol === 'https:' ? 443 : 80)),
    };
  }
  if (typeof input === 'string') {
    const parsed = new URL(input);
    return {
      host: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
    };
  }
  if (input && typeof input === 'object') {
    if (typeof input.url === 'string') {
      return extractUrlTarget(input.url);
    }
    const host = input.hostname || input.host || '127.0.0.1';
    const port = Number(input.port || (input.protocol === 'https:' ? 443 : 80));
    return { host: String(host).split(':')[0], port };
  }
  return { host: 'unknown', port: 0 };
}

// 1. Guard low-level TCP socket connections
const origSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let host = '127.0.0.1';
  let port = 0;
  const first = args[0];

  if (typeof first === 'object' && first !== null) {
    if (Array.isArray(first)) {
      const inner = first[0];
      if (typeof inner === 'object' && inner !== null) {
        host = inner.host || inner.hostname || '127.0.0.1';
        port = Number(inner.port || 0);
      } else {
        port = Number(inner || 0);
        host = typeof first[1] === 'string' ? first[1] : '127.0.0.1';
      }
    } else if (first.path) {
      const err = new Error('ERR_SANDBOX_NET_BLOCKED: Unix socket access is blocked inside sandbox');
      err.code = 'ERR_SANDBOX_NET_BLOCKED';
      throw err;
    } else {
      host = first.host || first.hostname || '127.0.0.1';
      port = Number(first.port || 0);
    }
  } else {
    port = Number(first || 0);
    host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
  }

  assertOutboundAllowed(host, port);
  return origSocketConnect.apply(this, args);
};

// 2. Guard http.request / https.request
const origHttpRequest = http.request;
http.request = function guardedHttpRequest(urlOrOpts, ...rest) {
  const target = extractUrlTarget(urlOrOpts);
  assertOutboundAllowed(target.host, target.port);
  return origHttpRequest.call(this, urlOrOpts, ...rest);
};

const origHttpsRequest = https.request;
https.request = function guardedHttpsRequest(urlOrOpts, ...rest) {
  const target = extractUrlTarget(urlOrOpts);
  assertOutboundAllowed(target.host, target.port);
  return origHttpsRequest.call(this, urlOrOpts, ...rest);
};

// 3. Guard globalThis.fetch
if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch.bind(globalThis);
  const guardedFetch = async function guardedFetch(input, init) {
    const target = extractUrlTarget(input);
    assertOutboundAllowed(target.host, target.port);
    return origFetch(input, init);
  };
  Object.defineProperty(globalThis, 'fetch', {
    value: guardedFetch,
    writable: false,
    configurable: false,
  });
}
