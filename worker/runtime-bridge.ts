import type { VirtualFiles, WorkspaceConnector } from '../src/types.ts';
import { sanitizeHtmlAttributes } from './verifier.ts';

export interface AssembleOptions {
  projectId: string;
  cloudScopeId?: string;
  projectTitle: string;
  versionNum: number;
  mode: 'studio' | 'published';
  apiOrigin?: string;
  workspaceId?: string;
  connectors?: WorkspaceConnector[];
}

export function assembleRunnableHtml(files: VirtualFiles, opts: AssembleOptions): string {
  const rawHtml = files['index.html'] || '<div id="app">Empty project</div>';
  const rawCss = files['styles.css'] || '';
  const rawJs = files['app.js'] || '';
  const origin = opts.apiOrigin || '';
  const activeMap = new Map<string, Record<string, string>>();
  for (const c of opts.connectors || []) {
    if (c.enabled) activeMap.set(c.providerId, c.config || {});
  }

  const gscCfg = activeMap.get('gsc');
  const ga4Cfg = activeMap.get('ga4');
  const adsCfg = activeMap.get('google_ads');
  const stripeCfg = activeMap.get('stripe');
  const supaCfg = activeMap.get('supabase');
  const webhookCfg = activeMap.get('webhook');

  const connectorHeadTags: string[] = [
    `<meta property="og:title" content="${escapeHtml(opts.projectTitle)}" />`,
    `<meta property="og:type" content="website" />`,
  ];
  if (gscCfg?.verificationCode) {
    connectorHeadTags.push(
      `<meta name="google-site-verification" content="${escapeHtml(gscCfg.verificationCode)}" />`
    );
  }
  if (ga4Cfg?.measurementId) {
    const mid = escapeHtml(ga4Cfg.measurementId.trim());
    connectorHeadTags.push(
      `<script async src="https://www.googletagmanager.com/gtag/js?id=${mid}"></script>`,
      `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config',${JSON.stringify(mid)});</script>`
    );
  }

  const connectorsRuntimeScript = `
<script>
(function() {
  const PROJECT_ID = ${JSON.stringify(opts.projectId)};
  const PROJECT_TITLE = ${JSON.stringify(opts.projectTitle)};
  const WORKSPACE_ID = ${JSON.stringify(opts.workspaceId || '')};
  const API_ORIGIN = ${JSON.stringify(origin)};
  const ACTIVE_CONNECTORS = ${JSON.stringify(Array.from(activeMap.keys()))};
  const STRIPE_CFG = ${JSON.stringify(stripeCfg || null)};
  const ADS_CFG = ${JSON.stringify(adsCfg || null)};
  const GA4_CFG = ${JSON.stringify(ga4Cfg || null)};
  const SUPA_CFG = ${JSON.stringify(supaCfg || null)};
  const HAS_WEBHOOK = ${JSON.stringify(Boolean(webhookCfg?.webhookUrl))};

  function reportClientConnectorLog(providerId, event, summary, target, payload) {
    fetch(API_ORIGIN + '/api/connector-logs/client-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        projectTitle: PROJECT_TITLE,
        providerId: providerId,
        event: event,
        summary: summary,
        target: target,
        requestPayload: payload
      })
    }).then(function() {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'ATOMS_CONNECTOR_EVENT', provider: providerId, event: event }, '*');
      }
    }).catch(function() {});
  }

  function showConnectorToast(text, accent) {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:2147483647;background:#0F141C;color:#F3F1EC;border:1px solid ' + (accent || '#10B981') + ';padding:8px 14px;border-radius:999px;font:600 12px/1.3 system-ui,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,0.35);';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  window.AtomsConnectors = { active: ACTIVE_CONNECTORS };

  window.AtomsAnalytics = {
    track(eventName, params) {
      if (typeof window.gtag === 'function') {
        window.gtag('event', eventName, params || {});
      }
      const mid = (GA4_CFG && GA4_CFG.measurementId) || 'G-SANDBOX';
      reportClientConnectorLog('ga4', 'gtag.event.' + (eventName || 'custom'), 'GA4 埋点上报: ' + (eventName || 'event'), mid, params || {});
    }
  };

  window.AtomsAds = {
    trackConversion(action, value) {
      const cid = ADS_CFG && ADS_CFG.conversionId ? ADS_CFG.conversionId : 'AW-SANDBOX';
      const sendTo = ADS_CFG && ADS_CFG.conversionLabel ? (cid + '/' + ADS_CFG.conversionLabel) : cid;
      if (typeof window.gtag === 'function') {
        window.gtag('event', 'conversion', { send_to: sendTo, value: value || 1, transaction_id: 'conv_' + Date.now() });
      }
      showConnectorToast('✓ Google Ads 转化回传已触发 (' + sendTo + ' · ' + (action || 'conversion') + ')', '#34A853');
      reportClientConnectorLog('google_ads', 'ads.conversion.' + (action || 'conversion'), 'Google Ads 转化回传 (' + sendTo + ') · 价值 ' + (value ?? 1), sendTo, { send_to: sendTo, action: action || 'conversion', value: value ?? 1 });
    }
  };

  window.AtomsStripe = {
    checkout(opts) {
      const info = opts || {};
      const itemName = info.name || info.itemName || '订单支付';
      const amount = info.amount ?? 39;
      if (STRIPE_CFG && STRIPE_CFG.paymentLink && /^https:\\/\\//i.test(STRIPE_CFG.paymentLink)) {
        window.open(STRIPE_CFG.paymentLink, '_blank', 'noopener,noreferrer');
        return Promise.resolve({ paid: true, mode: 'payment_link' });
      }
      return new Promise((resolve) => {
        const mask = document.createElement('div');
        mask.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(9,11,15,0.65);backdrop-filter:blur(4px);display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;';
        const merchant = (STRIPE_CFG && STRIPE_CFG.merchantName) || ${JSON.stringify(opts.projectTitle)};
        mask.innerHTML = '<div style="width:360px;max-width:92vw;background:#fff;color:#111827;border-radius:16px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,0.4);">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">' +
            '<span style="font-weight:800;color:#635BFF;font-size:13px;">STRIPE SANDBOX CHECKOUT</span>' +
            '<button id="__st_close__" style="border:0;background:none;font-size:18px;cursor:pointer;color:#6B7280;">×</button>' +
          '</div>' +
          '<div style="font-size:13px;color:#6B7280;">收款方：' + merchant + '</div>' +
          '<div style="font-size:18px;font-weight:800;margin:6px 0 14px;">' + itemName + ' · ¥' + amount + '</div>' +
          '<div style="background:#F3F4F6;border-radius:8px;padding:10px 12px;font-size:12px;color:#374151;margin-bottom:14px;">测试卡号：•••• •••• •••• 4242 (无需真实扣款)</div>' +
          '<button id="__st_pay__" style="width:100%;padding:11px;border:0;border-radius:10px;background:#635BFF;color:#fff;font-weight:700;font-size:14px;cursor:pointer;">确认测试支付 ¥' + amount + '</button>' +
        '</div>';
        document.body.appendChild(mask);
        mask.querySelector('#__st_close__').onclick = function() { mask.remove(); resolve({ paid: false }); };
        mask.querySelector('#__st_pay__').onclick = function() {
          mask.remove();
          const txId = 'pi_test_' + Date.now().toString().slice(-6);
          showConnectorToast('✓ Stripe 支付完成 (' + txId + ')', '#635BFF');
          reportClientConnectorLog('stripe', 'stripe.checkout.paid', 'Stripe 收银台支付成功：' + itemName + ' · ¥' + amount, merchant + ' (Sandbox)', { txId: txId, item: itemName, amount: amount, currency: 'CNY' });
          resolve({ paid: true, txId: txId });
        };
      });
    }
  };

  window.AtomsSupabase = SUPA_CFG && SUPA_CFG.projectUrl && SUPA_CFG.anonKey ? {
    url: SUPA_CFG.projectUrl,
    async select(table) {
      const r = await fetch(SUPA_CFG.projectUrl.replace(/\\/+$/, '') + '/rest/v1/' + encodeURIComponent(table) + '?select=*', {
        headers: { apikey: SUPA_CFG.anonKey, Authorization: 'Bearer ' + SUPA_CFG.anonKey }
      });
      return r.json();
    },
    async insert(table, row) {
      const r = await fetch(SUPA_CFG.projectUrl.replace(/\\/+$/, '') + '/rest/v1/' + encodeURIComponent(table), {
        method: 'POST',
        headers: {
          apikey: SUPA_CFG.anonKey,
          Authorization: 'Bearer ' + SUPA_CFG.anonKey,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(row)
      });
      return r.json();
    }
  } : null;

  window.AtomsWebhook = {
    async notify(message, payload) {
      if (!HAS_WEBHOOK) return false;
      let normMsg = '';
      let normPayload = payload;
      if (typeof message === 'string') {
        normMsg = message;
      } else if (message && typeof message === 'object') {
        normPayload = payload !== undefined ? payload : message;
        const m = message;
        const head = m.message || m.text || m.summary || m.title || m.event || '';
        const pairs = Object.entries(m)
          .filter(([k, v]) => !['message', 'text', 'summary', 'title', 'event'].includes(k) && v !== undefined && v !== null)
          .map(([k, v]) => '**' + k + '**：' + (typeof v === 'object' ? JSON.stringify(v) : String(v)));
        normMsg = [head, ...pairs].filter(Boolean).join('\\n') || JSON.stringify(m);
      } else {
        normMsg = String(message || '收到新业务事件');
      }
      if (normPayload && typeof normPayload === 'object' && !normMsg.includes('\\n')) {
        const extra = Object.entries(normPayload)
          .filter(([, v]) => v !== undefined && v !== null && typeof v !== 'function')
          .slice(0, 5)
          .map(([k, v]) => '**' + k + '**：' + (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? (x.name || x.title || JSON.stringify(x)) : String(x))).join('、') : typeof v === 'object' ? JSON.stringify(v) : String(v)));
        if (extra.length > 0) normMsg = normMsg + '\\n' + extra.join('\\n');
      }
      try {
        const res = await fetch(API_ORIGIN + '/api/projects/' + encodeURIComponent(PROJECT_ID) + '/webhook-relay?workspaceId=' + encodeURIComponent(${JSON.stringify(opts.workspaceId || '')}), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: normMsg, payload: normPayload })
        });
        const data = await res.json().catch(() => ({ ok: res.ok }));
        if (data && data.ok) {
          showConnectorToast('✓ 已推送飞书 / Webhook 通知卡片', '#00D6B9');
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'ATOMS_CONNECTOR_EVENT', provider: 'webhook', message: normMsg }, '*');
          }
          return true;
        }
        return false;
      } catch (_) {
        return false;
      }
    }
  };
})();
</script>`;

  const sandboxStorageShim = `
<script>
(function() {
  function createMemoryStorage() {
    var store = Object.create(null);
    return {
      getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function(k, v) { store[String(k)] = String(v); },
      removeItem: function(k) { delete store[k]; },
      clear: function() { store = Object.create(null); },
      key: function(i) { return Object.keys(store)[i] || null; },
      get length() { return Object.keys(store).length; }
    };
  }
  try {
    var testKey = '__atoms_sbx_probe__';
    window.localStorage.setItem(testKey, '1');
    window.localStorage.removeItem(testKey);
  } catch (_) {
    try { Object.defineProperty(window, 'localStorage', { value: createMemoryStorage(), configurable: true }); } catch (_) {}
    try { Object.defineProperty(window, 'sessionStorage', { value: createMemoryStorage(), configurable: true }); } catch (_) {}
  }
})();
</script>`;

  const cloudSdkScript = `
<script>
(function() {
  const PROJECT_ID = ${JSON.stringify(opts.projectId)};
  const CLOUD_ID = ${JSON.stringify(opts.cloudScopeId || opts.projectId)};
  const API_ORIGIN = ${JSON.stringify(origin)};
  const LS_PREFIX = 'atoms_cloud_' + CLOUD_ID + '_';

  function readLocal(collection) {
    try {
      const raw = localStorage.getItem(LS_PREFIX + collection);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function writeLocal(collection, map) {
    try {
      localStorage.setItem(LS_PREFIX + collection, JSON.stringify(map));
    } catch (_) {}
  }

  window.AtomsCloud = {
    projectId: PROJECT_ID,
    async list(collection) {
      const col = String(collection || 'default');
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col));
        if (res.ok) {
          const data = await res.json();
          const items = Array.isArray(data.items) ? data.items : [];
          const map = {};
          for (const item of items) map[item.key] = item.value;
          writeLocal(col, map);
          return items;
        }
      } catch (_) {}
      const fallback = readLocal(col);
      return Object.keys(fallback).map((k) => ({ key: k, value: fallback[k] }));
    },
    async get(collection, key) {
      const col = String(collection || 'default');
      const k = String(key);
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k));
        if (res.ok) {
          const data = await res.json();
          return data.value ?? null;
        }
      } catch (_) {}
      const fallback = readLocal(col);
      return Object.prototype.hasOwnProperty.call(fallback, k) ? fallback[k] : null;
    },
    async set(collection, key, value) {
      const col = String(collection || 'default');
      const k = String(key || ('item_' + Date.now()));
      const map = readLocal(col);
      map[k] = value;
      writeLocal(col, map);
      try {
        await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value })
        });
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'ATOMS_CLOUD_MUTATED', projectId: PROJECT_ID, collection: col, key: k }, '*');
        }
      } catch (_) {}
      return value;
    },
    async remove(collection, key) {
      const col = String(collection || 'default');
      const k = String(key);
      const map = readLocal(col);
      delete map[k];
      writeLocal(col, map);
      try {
        await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k), {
          method: 'DELETE'
        });
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'ATOMS_CLOUD_MUTATED', projectId: PROJECT_ID, collection: col, key: k }, '*');
        }
      } catch (_) {}
      return true;
    }
  };
})();
</script>`;

  const studioBridgeScript =
    opts.mode === 'studio'
      ? `
<script>
(function() {
  var bootErrors = [];
  function post(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, '*');
    }
  }

  window.addEventListener('error', function(ev) {
    var msg = ev.message || 'Runtime script error';
    bootErrors.push(msg);
    post({
      type: 'ATOMS_RUNTIME_ERROR',
      message: msg,
      line: ev.lineno || 0,
      col: ev.colno || 0
    });
  });

  window.addEventListener('unhandledrejection', function(ev) {
    const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason || 'Unhandled promise rejection');
    bootErrors.push(reason);
    post({ type: 'ATOMS_RUNTIME_ERROR', message: reason, line: 0, col: 0 });
  });

  function runSmokeProbe() {
    try {
      var allEls = document.body ? document.body.querySelectorAll('*').length : 0;
      var controls = document.body
        ? document.body.querySelectorAll('button, input, select, textarea, a[href], [role="button"]').length
        : 0;
      var textLen = document.body ? (document.body.innerText || '').trim().length : 0;
      var ok = bootErrors.length === 0 && allEls > 0 && (textLen > 0 || controls > 0);
      post({
        type: 'ATOMS_SMOKE_REPORT',
        ok: ok,
        elementCount: allEls,
        interactiveCount: controls,
        textLength: textLen,
        bootErrors: bootErrors.slice(0, 3)
      });
    } catch (_) {}
  }

  window.addEventListener('DOMContentLoaded', function() {
    setTimeout(runSmokeProbe, 380);
  });
  window.addEventListener('load', function() {
    setTimeout(runSmokeProbe, 420);
  });

  const origError = console.error;
  console.error = function() {
    origError.apply(console, arguments);
    try {
      const text = Array.from(arguments).map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
      post({ type: 'ATOMS_CONSOLE', level: 'error', text: text.slice(0, 500) });
    } catch (_) {}
  };

  let inspectEnabled = false;
  let hoverBox = null;
  let hoverTag = null;

  function ensureOverlay() {
    if (hoverBox) return;
    hoverBox = document.createElement('div');
    hoverBox.id = '__atoms_inspect_box__';
    hoverBox.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #F59E0B;background:rgba(245,158,11,0.10);border-radius:4px;display:none;transition:all 60ms ease-out;';
    hoverTag = document.createElement('div');
    hoverTag.style.cssText = 'position:absolute;top:-24px;left:-2px;background:#F59E0B;color:#0B0D10;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:3px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.35);';
    hoverBox.appendChild(hoverTag);
    document.body.appendChild(hoverBox);
  }

  function buildSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return 'body';
    if (el.id && !el.id.startsWith('__atoms')) return '#' + el.id;
    const tag = el.tagName.toLowerCase();
    const cls = Array.from(el.classList || []).filter((c) => !c.startsWith('__atoms')).slice(0, 2);
    if (cls.length > 0) return tag + '.' + cls.join('.');
    const parent = el.parentElement;
    if (!parent) return tag;
    const siblings = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
    if (siblings.length > 1) {
      return buildSelector(parent) + ' > ' + tag + ':nth-of-type(' + (siblings.indexOf(el) + 1) + ')';
    }
    return buildSelector(parent) + ' > ' + tag;
  }

  document.addEventListener('mousemove', function(e) {
    if (!inspectEnabled) return;
    ensureOverlay();
    const target = e.target;
    if (!target || !(target instanceof HTMLElement) || target.id === '__atoms_inspect_box__') return;
    const rect = target.getBoundingClientRect();
    hoverBox.style.display = 'block';
    hoverBox.style.left = rect.left + 'px';
    hoverBox.style.top = rect.top + 'px';
    hoverBox.style.width = Math.max(rect.width, 12) + 'px';
    hoverBox.style.height = Math.max(rect.height, 12) + 'px';
    hoverTag.textContent = buildSelector(target);
  }, true);

  document.addEventListener('click', function(e) {
    if (!inspectEnabled) return;
    const target = e.target;
    if (!target || !(target instanceof HTMLElement)) return;
    e.preventDefault();
    e.stopPropagation();
    const selector = buildSelector(target);
    const textSnippet = (target.innerText || target.getAttribute('placeholder') || target.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    const outerHTMLSnippet = target.outerHTML.slice(0, 360);
    post({
      type: 'ATOMS_ELEMENT_SELECTED',
      element: {
        selector: selector,
        tagName: target.tagName.toLowerCase(),
        textSnippet: textSnippet,
        outerHTMLSnippet: outerHTMLSnippet
      }
    });
  }, true);

  window.addEventListener('message', function(ev) {
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'ATOMS_INSPECT_TOGGLE') {
      inspectEnabled = Boolean(data.enabled);
      document.documentElement.style.cursor = inspectEnabled ? 'crosshair' : '';
      if (!inspectEnabled && hoverBox) hoverBox.style.display = 'none';
    }
  });
})();
</script>`
      : `
<div id="__atoms_badge__" style="position:fixed;right:14px;bottom:14px;z-index:2147483640;display:flex;align-items:center;gap:8px;padding:6px 11px;border-radius:999px;background:rgba(11,13,16,0.88);border:1px solid rgba(245,158,11,0.38);color:#F3F1EC;font:500 12px/1 system-ui,-apple-system,sans-serif;backdrop-filter:blur(10px);box-shadow:0 6px 20px rgba(0,0,0,0.32);">
  <span style="width:7px;height:7px;border-radius:50%;background:#F59E0B;display:inline-block;"></span>
  <a href="/" target="_blank" rel="noreferrer" style="color:#F3F1EC;text-decoration:none;">Built with Atoms Studio · v${opts.versionNum}</a>
  <button onclick="this.parentElement.remove()" aria-label="Close badge" style="background:none;border:0;color:#9CA3AF;cursor:pointer;padding:0 2px;font-size:13px;">×</button>
</div>`;

  // Strip external ./styles.css and ./app.js references, make Google Fonts non-render-blocking for mainland networks & heal quote-drop typos
  let cleanedHtml = sanitizeHtmlAttributes(
    rawHtml
      .replace(/<link[^>]+href=["']\.?\/?styles\.css["'][^>]*>/gi, '')
      .replace(/<script[^>]+src=["']\.?\/?app\.js["'][^>]*><\/script>/gi, '')
      .replace(
        /<link\b([^>]*href=["']https?:\/\/fonts\.googleapis\.com[^"']*["'][^>]*)>/gi,
        (full, attrs) =>
          /media=/i.test(attrs)
            ? full
            : `<link ${attrs.replace(/\/$/, '')} media="print" onload="this.media='all'">`
      )
  );

  const safeCss = rawCss.replace(
    /@import\s+url\([^)]*fonts\.googleapis\.com[^)]*\)\s*;?/gi,
    ''
  );
  const styleBlock = `<style id="__atoms_styles__">\n${safeCss}\n</style>`;
  const appScriptBlock = `<script id="__atoms_app_js__">\n${rawJs}\n</script>`;

  const headExtras = `${connectorHeadTags.join('\n  ')}\n${styleBlock}\n${sandboxStorageShim}\n${cloudSdkScript}\n${connectorsRuntimeScript}\n${opts.mode === 'studio' ? studioBridgeScript : ''}`;

  if (!/<html[\s>]/i.test(cleanedHtml)) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(opts.projectTitle)}</title>
  ${headExtras}
</head>
<body>
  ${cleanedHtml}
  ${opts.mode === 'published' ? studioBridgeScript : ''}
  ${appScriptBlock}
</body>
</html>`;
  }

  if (/<\/head>/i.test(cleanedHtml)) {
    cleanedHtml = cleanedHtml.replace(/<\/head>/i, () => `${headExtras}\n</head>`);
  } else {
    cleanedHtml = `${headExtras}\n${cleanedHtml}`;
  }

  if (/<\/body>/i.test(cleanedHtml)) {
    cleanedHtml = cleanedHtml.replace(
      /<\/body>/i,
      () => `${opts.mode === 'published' ? studioBridgeScript : ''}\n${appScriptBlock}\n</body>`
    );
  } else {
    cleanedHtml = `${cleanedHtml}\n${appScriptBlock}`;
  }

  return cleanedHtml;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
