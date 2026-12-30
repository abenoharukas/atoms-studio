import type { VirtualFiles, WorkspaceConnector } from '../src/types.ts';
import { compileVirtualProject } from './compiler.ts';
import { stripBackendFiles } from './sandbox-client.ts';
import { sanitizeHtmlAttributes } from './verifier.ts';

export interface AssembleOptions {
  projectId: string;
  cloudScopeId?: string;
  projectTitle: string;
  versionNum: number;
  mode: 'studio' | 'published' | 'export';
  apiOrigin?: string;
  workspaceId?: string;
  connectors?: WorkspaceConnector[];
  sandboxProxyBase?: string;
  sandboxPid?: number | null;
  sandboxPort?: number | null;
  sandboxScope?: string;
}

export function assembleRunnableHtml(files: VirtualFiles, opts: AssembleOptions): string {
  // Strip backend server/* source files so preview HTML & exports never contain server source code
  const frontendFiles = stripBackendFiles(files);
  const compiled = compileVirtualProject(frontendFiles);
  const defaultBody = compiled.usesReact ? '<div id="root"></div>' : '<div id="app">Empty project</div>';
  const rawHtml = frontendFiles['index.html'] || defaultBody;
  const rawCss = compiled.combinedCss || frontendFiles['styles.css'] || '';
  const rawJs = compiled.bundledScript || frontendFiles['app.js'] || '';
  const isExportMode = opts.mode === 'export';
  const rawOrigin = opts.apiOrigin || '';
  const origin = isExportMode ? '' : rawOrigin;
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
  const RUN_MODE = ${JSON.stringify(opts.mode)};
  const ACTIVE_CONNECTORS = ${JSON.stringify(Array.from(activeMap.keys()))};
  const STRIPE_CFG = ${JSON.stringify(stripeCfg || null)};
  const ADS_CFG = ${JSON.stringify(adsCfg || null)};
  const GA4_CFG = ${JSON.stringify(ga4Cfg || null)};
  const SUPA_CFG = ${JSON.stringify(supaCfg || null)};
  const HAS_WEBHOOK = ${JSON.stringify(Boolean(webhookCfg?.webhookUrl))};

  function reportClientConnectorLog(providerId, event, summary, target, payload) {
    if (RUN_MODE === 'export') return;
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
      if (!HAS_WEBHOOK || RUN_MODE === 'export') return false;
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
  const WORKSPACE_ID = ${JSON.stringify(opts.workspaceId || '')};
  const API_ORIGIN = ${JSON.stringify(origin)};
  const RUN_MODE = ${JSON.stringify(opts.mode)};
  const USE_CLOUD_API = RUN_MODE !== 'export';
  const LS_PREFIX = 'atoms_cloud_' + CLOUD_ID + '_';

  function cloudHeaders(extra) {
    var h = Object.assign({}, extra || {});
    if (WORKSPACE_ID && RUN_MODE === 'studio') {
      h['X-Atoms-Workspace'] = WORKSPACE_ID;
    }
    return h;
  }

  let lastSyncStatus = 'idle';
  let lastError = null;
  let hasSyncedOnce = false;
  const collectionState = Object.create(null);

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

  function updateCollectionStatus(col, status, errMsg) {
    const prev = collectionState[col] || { status: 'idle', lastError: null, hasSyncedOnce: false };
    const nextErr = errMsg ? String(errMsg) : null;
    const synced = prev.hasSyncedOnce || status === 'cloud';
    collectionState[col] = {
      status: status,
      lastError: nextErr,
      hasSyncedOnce: synced
    };
    lastSyncStatus = status;
    lastError = nextErr;
    if (status === 'cloud') hasSyncedOnce = true;
  }

  function postCloudStatus(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(Object.assign({
        type: 'ATOMS_CLOUD_STATUS',
        projectId: PROJECT_ID,
        scopeId: CLOUD_ID
      }, payload), '*');
    }
  }

  async function extractHttpError(res) {
    let detail = 'HTTP ' + res.status + (res.statusText ? (' ' + res.statusText) : '');
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string' && body.error) {
        detail += ': ' + body.error;
      }
    } catch (_) {}
    return detail;
  }

  window.AtomsCloud = {
    projectId: PROJECT_ID,
    scopeId: CLOUD_ID,
    getStatus(collection) {
      if (collection) {
        const col = String(collection);
        const state = collectionState[col] || { status: 'idle', lastError: null, hasSyncedOnce: false };
        return {
          status: state.status,
          lastError: state.lastError,
          hasSyncedOnce: state.hasSyncedOnce,
          scopeId: CLOUD_ID,
          mode: RUN_MODE
        };
      }
      return {
        status: lastSyncStatus,
        lastError: lastError,
        hasSyncedOnce: hasSyncedOnce,
        scopeId: CLOUD_ID,
        mode: RUN_MODE,
        collections: Object.assign({}, collectionState)
      };
    },
    isHealthy() {
      return lastSyncStatus !== 'error' && lastError === null;
    },
    async list(collection) {
      const col = String(collection || 'default');
      if (!USE_CLOUD_API) {
        const local = readLocal(col);
        updateCollectionStatus(col, 'local_pending', null);
        return Object.keys(local).map(function(k) { return { key: k, value: local[k] }; });
      }
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col), {
          headers: cloudHeaders()
        });
        if (!res.ok) {
          throw new Error(await extractHttpError(res));
        }
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        const map = {};
        for (const item of items) map[item.key] = item.value;
        writeLocal(col, map);
        updateCollectionStatus(col, 'cloud', null);
        postCloudStatus({ status: 'cloud', op: 'list', collection: col, error: null });
        return items;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || 'Network error');
        updateCollectionStatus(col, 'error', errMsg);
        postCloudStatus({ status: 'error', op: 'list', collection: col, error: errMsg });
        const fallback = readLocal(col);
        const keys = Object.keys(fallback);
        if (keys.length > 0) {
          const cachedItems = keys.map(function(k) { return { key: k, value: fallback[k] }; });
          try {
            Object.defineProperty(cachedItems, '__atomsCloudError', {
              value: errMsg,
              enumerable: false,
              configurable: true
            });
            Object.defineProperty(cachedItems, '__atomsFromCache', {
              value: true,
              enumerable: false,
              configurable: true
            });
          } catch (_) {}
          return cachedItems;
        }
        throw new Error('AtomsCloud list failed: ' + errMsg);
      }
    },
    async get(collection, key) {
      const col = String(collection || 'default');
      const k = String(key);
      if (!USE_CLOUD_API) {
        const local = readLocal(col);
        updateCollectionStatus(col, 'local_pending', null);
        return Object.prototype.hasOwnProperty.call(local, k) ? local[k] : null;
      }
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k), {
          headers: cloudHeaders()
        });
        if (res.status === 404) {
          updateCollectionStatus(col, 'cloud', null);
          return null;
        }
        if (!res.ok) {
          throw new Error(await extractHttpError(res));
        }
        const data = await res.json();
        updateCollectionStatus(col, 'cloud', null);
        return data.value ?? null;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || 'Network error');
        updateCollectionStatus(col, 'error', errMsg);
        postCloudStatus({ status: 'error', op: 'get', collection: col, key: k, error: errMsg });
        const fallback = readLocal(col);
        if (Object.prototype.hasOwnProperty.call(fallback, k)) {
          return fallback[k];
        }
        throw new Error('AtomsCloud get failed: ' + errMsg);
      }
    },
    async set(collection, key, value) {
      const col = String(collection || 'default');
      const k = String(key || ('item_' + Date.now()));
      const map = readLocal(col);
      map[k] = value;
      writeLocal(col, map);
      if (!USE_CLOUD_API) {
        updateCollectionStatus(col, 'local_pending', null);
        return value;
      }
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k), {
          method: 'PUT',
          headers: cloudHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ value: value })
        });
        if (!res.ok) {
          throw new Error(await extractHttpError(res));
        }
        updateCollectionStatus(col, 'cloud', null);
        postCloudStatus({ status: 'cloud', op: 'set', collection: col, key: k, error: null });
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'ATOMS_CLOUD_MUTATED', projectId: PROJECT_ID, scopeId: CLOUD_ID, collection: col, key: k }, '*');
        }
        return value;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || 'Network error');
        updateCollectionStatus(col, 'local_pending', errMsg);
        postCloudStatus({
          status: 'error',
          syncStatus: 'local_pending',
          op: 'set',
          collection: col,
          key: k,
          error: errMsg
        });
        throw new Error('AtomsCloud set failed: ' + errMsg);
      }
    },
    async remove(collection, key) {
      const col = String(collection || 'default');
      const k = String(key);
      const map = readLocal(col);
      delete map[k];
      writeLocal(col, map);
      if (!USE_CLOUD_API) {
        updateCollectionStatus(col, 'local_pending', null);
        return true;
      }
      try {
        const res = await fetch(API_ORIGIN + '/api/cloud/' + encodeURIComponent(CLOUD_ID) + '/' + encodeURIComponent(col) + '/' + encodeURIComponent(k), {
          method: 'DELETE',
          headers: cloudHeaders()
        });
        if (!res.ok) {
          throw new Error(await extractHttpError(res));
        }
        updateCollectionStatus(col, 'cloud', null);
        postCloudStatus({ status: 'cloud', op: 'remove', collection: col, key: k, error: null });
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'ATOMS_CLOUD_MUTATED', projectId: PROJECT_ID, scopeId: CLOUD_ID, collection: col, key: k }, '*');
        }
        return true;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || 'Network error');
        updateCollectionStatus(col, 'local_pending', errMsg);
        postCloudStatus({
          status: 'error',
          syncStatus: 'local_pending',
          op: 'remove',
          collection: col,
          key: k,
          error: errMsg
        });
        throw new Error('AtomsCloud remove failed: ' + errMsg);
      }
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

  function isElementVisible(el) {
    if (!el || !window.getComputedStyle) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute && cur.hasAttribute('hidden')) return false;
      var st = window.getComputedStyle(cur);
      if (
        st.display === 'none' ||
        st.visibility === 'hidden' ||
        parseFloat(st.opacity || '1') <= 0.05
      ) {
        return false;
      }
      cur = cur.parentElement;
    }
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return Boolean(el.offsetHeight > 0 || (rect && rect.height > 0 && rect.width > 0));
  }

  function detectSuspiciousInitialOverlay() {
    try {
      if (!document.body) return false;
      var overlayPattern = /(?:游戏结束|game\\s*over)/i;
      var allNodes = document.body.querySelectorAll('*');
      for (var i = 0; i < allNodes.length; i++) {
        var el = allNodes[i];
        if (!el || el.id === '__atoms_inspect_box__' || el.id === '__atoms_badge__') continue;
        var text = (el.innerText || el.textContent || '').trim();
        if (!text || text.length > 260 || !overlayPattern.test(text)) continue;
        var st = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (!st || st.display === 'none' || el.offsetHeight <= 0) continue;
        if (!isElementVisible(el)) continue;
        var clsAndId = String(el.className || '') + ' ' + String(el.id || '');
        var isOverlayLike =
          st.position === 'fixed' ||
          st.position === 'absolute' ||
          el.getAttribute('role') === 'dialog' ||
          el.getAttribute('aria-modal') === 'true' ||
          /(?:modal|overlay|game[-_]?over|dialog|gameover)/i.test(clsAndId) ||
          el.children.length <= 4;
        if (isOverlayLike) return true;
      }
    } catch (_) {}
    return false;
  }

  function runSmokeProbe() {
    try {
      var allEls = document.body ? document.body.querySelectorAll('*').length : 0;
      var controls = document.body
        ? document.body.querySelectorAll('button, input, select, textarea, a[href], [role="button"]').length
        : 0;
      var textLen = document.body ? (document.body.innerText || '').trim().length : 0;
      var bootOk = bootErrors.length === 0 && allEls > 0 && (textLen > 0 || controls > 0);
      var suspiciousInitialOverlay = detectSuspiciousInitialOverlay();
      var ok = bootOk && !suspiciousInitialOverlay;
      var tiers = {
        compile: 'pass',
        boot: bootOk ? 'pass' : 'fail',
        interactive: 'unverified',
        ${opts.sandboxProxyBase ? "backend: 'pass'," : ''}
        details: [
          'compile: pass (compiled on server)',
          ${opts.sandboxProxyBase ? "'backend: pass (isolated Node sandbox proxy active)'," : ''}
          'boot: ' + (bootOk ? 'pass' : 'fail') + ' (elements=' + allEls + ', controls=' + controls + ', errors=' + bootErrors.length + ')',
          'interactive: unverified (DOM smoke probe does not validate interaction logic)'
        ].concat(
          suspiciousInitialOverlay
            ? ['warning: visible Game Over / 游戏结束 overlay detected immediately on initial boot']
            : []
        )
      };
      post({
        type: 'ATOMS_SMOKE_REPORT',
        ok: ok,
        elementCount: allEls,
        interactiveCount: controls,
        textLength: textLen,
        bootErrors: bootErrors.slice(0, 3),
        suspiciousInitialOverlay: suspiciousInitialOverlay,
        tiers: tiers
      });
    } catch (_) {}
  }

  window.addEventListener('DOMContentLoaded', function() {
    setTimeout(runSmokeProbe, 380);
    setTimeout(runSmokeProbe, 950);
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

  // Strip local stylesheet & module script tags (they are compiled and bundled below), make Google Fonts non-render-blocking & heal quote-drop typos
  let cleanedHtml = sanitizeHtmlAttributes(
    rawHtml
      .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["'](?!https?:\/\/)[^"']+["'][^>]*>/gi, '')
      .replace(/<link\b[^>]*href=["'](?!https?:\/\/)[^"']+\.css["'][^>]*>/gi, '')
      .replace(/<script\b[^>]*src=["'](?!https?:\/\/)[^"']+["'][^>]*>\s*<\/script>/gi, '')
      .replace(
        /<link\b([^>]*href=["']https?:\/\/fonts\.googleapis\.com[^"']*["'][^>]*)>/gi,
        (full, attrs) =>
          /media=/i.test(attrs)
            ? full
            : `<link ${attrs.replace(/\/$/, '')} media="print" onload="this.media='all'">`
      )
  );

  if (
    compiled.usesReact &&
    !/\bid\s*=\s*["'](?:root|app|app-root)["']/i.test(cleanedHtml)
  ) {
    if (/<body[^>]*>/i.test(cleanedHtml)) {
      cleanedHtml = cleanedHtml.replace(/<body([^>]*)>/i, '<body$1>\n  <div id="root"></div>');
    } else {
      cleanedHtml = `<div id="root"></div>\n${cleanedHtml}`;
    }
  }

  const safeCss =
    rawCss
      .replace(/@import\s+url\([^)]*fonts\.googleapis\.com[^)]*\)\s*;?/gi, '')
      .replace(/<\/?style[^>]*>/gi, '') +
    '\n/* HTML5 hidden attribute safeguard */\n[hidden] { display: none !important; }\n';
  const styleBlock = `<style id="__atoms_styles__">\n${safeCss}\n</style>`;
  const escapedBundleJs = rawJs.replace(/<\/script/gi, '<\\/script');
  let appScriptBlock: string;
  if (compiled.usesReact && isExportMode) {
    const isPublicOrigin =
      Boolean(rawOrigin) &&
      /^https?:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$))/i.test(rawOrigin);
    const publicVendorUrl = isPublicOrigin
      ? `${rawOrigin.replace(/\/+$/, '')}/vendor/atoms-react-runtime.js`
      : '';
    appScriptBlock = `<script id="__atoms_app_js__">
(function() {
  function __runBundledApp() {
${escapedBundleJs}
  }

  function __showOfflineReactNotice(reason) {
    try {
      var container =
        document.getElementById('root') ||
        document.getElementById('app') ||
        document.getElementById('app-root') ||
        document.body;
      if (!container) return;
      var box = document.createElement('div');
      box.id = '__atoms_offline_react_notice__';
      box.setAttribute('role', 'alert');
      box.style.cssText =
        'margin:24px auto;max-width:640px;padding:18px 20px;border-radius:12px;border:1px solid #f59e0b;background:#fffbeb;color:#78350f;font-family:system-ui,-apple-system,sans-serif;line-height:1.6;box-shadow:0 8px 24px rgba(0,0,0,0.1);';
      box.innerHTML =
        '<div style="font-weight:700;font-size:15px;margin-bottom:6px;">离线导出提示：未能加载 React 运行时</div>' +
        '<div style="font-size:13px;">当前独立 HTML 文件未检测到可用网络，无法从公共 CDN（esm.sh）或运行时镜像加载 React 依赖。请连接网络后刷新页面，或使用已发布链接访问。</div>';
      if (reason) {
        var detail = document.createElement('div');
        detail.style.cssText = 'margin-top:8px;font-size:12px;opacity:0.85;word-break:break-word;';
        detail.textContent = '详情：' + String(reason);
        box.appendChild(detail);
      }
      if (container === document.body) {
        document.body.insertBefore(box, document.body.firstChild);
      } else {
        container.innerHTML = '';
        container.appendChild(box);
      }
      if (typeof ErrorEvent === 'function') {
        window.dispatchEvent(new ErrorEvent('error', { message: 'Offline React runtime load failed: ' + String(reason || '') }));
      }
    } catch (_) {}
  }

  function __loadScript(url) {
    return new Promise(function(resolve, reject) {
      var s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.onload = function() {
        if (window.__ATOMS_VENDOR__ && window.__ATOMS_VENDOR__['react']) resolve();
        else reject(new Error('Runtime script loaded without __ATOMS_VENDOR__'));
      };
      s.onerror = function() { reject(new Error('Failed to load ' + url)); };
      document.head.appendChild(s);
    });
  }

  function __loadReactFromEsmCdn() {
    return Promise.all([
      import('https://esm.sh/react@19'),
      import('https://esm.sh/react@19/jsx-runtime'),
      import('https://esm.sh/react-dom@19'),
      import('https://esm.sh/react-dom@19/client'),
      import('https://esm.sh/lucide-react').catch(function() { return {}; }),
      import('https://esm.sh/clsx').catch(function() { return { default: function() { return Array.prototype.slice.call(arguments).filter(Boolean).join(' '); } }; })
    ]).then(function(mods) {
      var reactMod = mods[0];
      var jsxMod = mods[1];
      var reactDomMod = mods[2];
      var reactDomClientMod = mods[3];
      var lucideMod = mods[4];
      var clsxMod = mods[5];
      var reactObj = Object.assign({ __esModule: true, default: reactMod.default || reactMod }, reactMod);
      var jsxObj = Object.assign({ __esModule: true, default: jsxMod.default || jsxMod }, jsxMod);
      var domObj = Object.assign({ __esModule: true, default: reactDomMod.default || reactDomMod }, reactDomMod);
      var clientObj = Object.assign({ __esModule: true, default: reactDomClientMod.default || reactDomClientMod }, reactDomClientMod);
      var clsxFn = clsxMod.default || clsxMod.clsx || function() { return Array.prototype.slice.call(arguments).filter(Boolean).join(' '); };
      window.__ATOMS_VENDOR__ = {
        'react': reactObj,
        'react/jsx-runtime': jsxObj,
        'react/jsx-dev-runtime': jsxObj,
        'react-dom': domObj,
        'react-dom/client': clientObj,
        'lucide-react': Object.assign({ __esModule: true, default: lucideMod.default || lucideMod }, lucideMod),
        'clsx': Object.assign(clsxFn, { __esModule: true, default: clsxFn, clsx: clsxFn }),
        'classnames': Object.assign(clsxFn, { __esModule: true, default: clsxFn })
      };
    });
  }

  if (window.__ATOMS_VENDOR__ && window.__ATOMS_VENDOR__['react']) {
    __runBundledApp();
  } else {
    var publicVendor = ${JSON.stringify(publicVendorUrl)};
    var loader = publicVendor
      ? __loadScript(publicVendor).catch(function() { return __loadReactFromEsmCdn(); })
      : __loadReactFromEsmCdn();
    loader.then(__runBundledApp).catch(function(err) {
      __showOfflineReactNotice(err && err.message ? err.message : String(err || 'Offline'));
    });
  }
})();
</script>`;
  } else {
    const reactVendorTag = compiled.usesReact
      ? `<script id="__atoms_react_vendor__" src="${origin}/vendor/atoms-react-runtime.js"></script>\n`
      : '';
    appScriptBlock = `${reactVendorTag}<script id="__atoms_app_js__">\n${escapedBundleJs}\n</script>`;
  }

  const sandboxProxyShim = opts.sandboxProxyBase
    ? `
<script id="__atoms_sandbox_api_shim__">
(function() {
  var PROXY_BASE = ${JSON.stringify(opts.sandboxProxyBase.replace(/\/+$/, ''))};
  var WORKSPACE_ID = ${JSON.stringify(opts.workspaceId || '')};
  var SANDBOX_SCOPE = ${JSON.stringify(opts.sandboxScope || '')};

  function rewriteApiUrl(inputUrl) {
    if (typeof inputUrl !== 'string') return inputUrl;
    var trimmed = inputUrl.trim();
    if (!trimmed) return inputUrl;
    if (/^(?:https?:|data:|blob:|ws:|wss:|mailto:|javascript:|#)/i.test(trimmed)) {
      return inputUrl;
    }
    var cleaned = trimmed.replace(/^\\.\\//, '').replace(/^\\/+/, '');
    if (cleaned.startsWith('api/') || cleaned === 'health' || cleaned.startsWith('api?')) {
      var sep = cleaned.includes('?') ? '&' : '?';
      var scopeSuffix = SANDBOX_SCOPE === 'test' ? (sep + 'scope=test') : '';
      return PROXY_BASE + '/' + cleaned + scopeSuffix;
    }
    return inputUrl;
  }

  var nativeFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    var target = input;
    var nextInit = init ? Object.assign({}, init) : {};
    var isProxied = false;
    if (typeof input === 'string') {
      var rewritten = rewriteApiUrl(input);
      if (rewritten !== input) {
        target = rewritten;
        isProxied = true;
      }
    }
    if (isProxied && WORKSPACE_ID) {
      var h = new Headers(nextInit.headers || {});
      if (!h.has('X-Atoms-Workspace')) {
        h.set('X-Atoms-Workspace', WORKSPACE_ID);
      }
      if (SANDBOX_SCOPE === 'test' && !h.has('X-Atoms-Data-Scope')) {
        h.set('X-Atoms-Data-Scope', 'test');
      }
      nextInit.headers = h;
    }
    return nativeFetch(target, nextInit);
  };

  if (window.XMLHttpRequest) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      var rewritten = typeof url === 'string' ? rewriteApiUrl(url) : url;
      this.__atomsProxied = typeof url === 'string' && rewritten !== url;
      var args = Array.prototype.slice.call(arguments);
      args[1] = rewritten;
      return origOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (this.__atomsProxied && WORKSPACE_ID) {
        try { this.setRequestHeader('X-Atoms-Workspace', WORKSPACE_ID); } catch (_) {}
      }
      return origSend.call(this, body);
    };
  }
})();
</script>`
    : '';

  const headExtras = `${connectorHeadTags.join('\n  ')}\n${styleBlock}\n${sandboxStorageShim}\n${sandboxProxyShim}\n${cloudSdkScript}\n${connectorsRuntimeScript}\n${opts.mode === 'studio' ? studioBridgeScript : ''}`;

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

export interface SandboxPreviewBridgeOptions {
  projectId: string;
  projectTitle: string;
  apiOrigin: string;
  workspaceId: string;
  sandboxPid?: number | null;
  sandboxPort?: number | null;
  proxyBaseOverride?: string;
}

function rewriteRelativeAssetUrl(rawUrl: string, proxyBase: string, workspaceId: string): string {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(trimmed)
  ) {
    return rawUrl;
  }
  const normalized = trimmed.replace(/^\.\//, '').replace(/^\/+/, '');
  const sep = normalized.includes('?') ? '&' : '?';
  const wsParam = workspaceId ? `${sep}workspaceId=${encodeURIComponent(workspaceId)}` : '';
  return `${proxyBase}/${normalized}${wsParam}`;
}

export function wrapSandboxPreviewHtml(
  rawHtml: string,
  opts: SandboxPreviewBridgeOptions
): string {
  const origin = opts.apiOrigin.replace(/\/+$/, '');
  const proxyBase = (
    opts.proxyBaseOverride ||
    `${origin}/api/projects/${encodeURIComponent(opts.projectId)}/sandbox/proxy`
  ).replace(/\/+$/, '');

  const rewrittenHtml = (rawHtml || '').replace(
    /\b(href|src)=["']([^"']+)["']/gi,
    (_full, attr: string, val: string) => {
      const next = rewriteRelativeAssetUrl(val, proxyBase, opts.workspaceId);
      return `${attr}="${next}"`;
    }
  );

  const bridgeScript = `
<script id="__atoms_sandbox_bridge__">
(function() {
  var PROXY_BASE = ${JSON.stringify(proxyBase)};
  var WORKSPACE_ID = ${JSON.stringify(opts.workspaceId || '')};
  var SANDBOX_PID = ${JSON.stringify(opts.sandboxPid ?? null)};
  var SANDBOX_PORT = ${JSON.stringify(opts.sandboxPort ?? null)};
  var bootErrors = [];

  function createMemoryStorage() {
    var store = Object.create(null);
    return {
      getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function(k, v) { store[String(k)] = String(v); },
      removeItem: function(k) { delete store[String(k)]; },
      clear: function() { store = Object.create(null); },
      key: function(i) { return Object.keys(store)[i] || null; },
      get length() { return Object.keys(store).length; }
    };
  }
  try {
    var probeKey = '__atoms_sbx_ls__';
    window.localStorage.setItem(probeKey, '1');
    window.localStorage.removeItem(probeKey);
  } catch (_) {
    try { Object.defineProperty(window, 'localStorage', { value: createMemoryStorage(), configurable: true }); } catch (_) {}
    try { Object.defineProperty(window, 'sessionStorage', { value: createMemoryStorage(), configurable: true }); } catch (_) {}
  }

  function rewriteSandboxUrl(inputUrl) {
    if (typeof inputUrl !== 'string') return inputUrl;
    var trimmed = inputUrl.trim();
    if (!trimmed) return inputUrl;
    if (/^(?:https?:|data:|blob:|ws:|wss:|mailto:|javascript:|#)/i.test(trimmed)) {
      return inputUrl;
    }
    var cleaned = trimmed.replace(/^\\.\\//, '').replace(/^\\/+/, '');
    return PROXY_BASE + '/' + cleaned;
  }

  var nativeFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    var target = input;
    var nextInit = init ? Object.assign({}, init) : {};
    var isRelative = false;

    if (typeof input === 'string') {
      var rewritten = rewriteSandboxUrl(input);
      if (rewritten !== input) {
        target = rewritten;
        isRelative = true;
      }
    } else if (input instanceof URL) {
      var href = input.href;
      if (href.startsWith('null/')) {
        target = rewriteSandboxUrl(href.slice(4));
        isRelative = true;
      }
    }

    if (isRelative && WORKSPACE_ID) {
      var h = new Headers(nextInit.headers || {});
      if (!h.has('X-Atoms-Workspace')) {
        h.set('X-Atoms-Workspace', WORKSPACE_ID);
      }
      nextInit.headers = h;
    }
    return nativeFetch(target, nextInit);
  };

  if (window.XMLHttpRequest) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      var rewritten = typeof url === 'string' ? rewriteSandboxUrl(url) : url;
      this.__atomsIsSandboxReq = typeof url === 'string' && rewritten !== url;
      var args = Array.prototype.slice.call(arguments);
      args[1] = rewritten;
      return origOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (this.__atomsIsSandboxReq && WORKSPACE_ID) {
        try { this.setRequestHeader('X-Atoms-Workspace', WORKSPACE_ID); } catch (_) {}
      }
      return origSend.call(this, body);
    };
  }

  function post(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, '*');
    }
  }

  window.addEventListener('error', function(ev) {
    var msg = ev.message || 'Runtime script error';
    bootErrors.push(msg);
    post({ type: 'ATOMS_RUNTIME_ERROR', message: msg, line: ev.lineno || 0, col: ev.colno || 0 });
  });

  window.addEventListener('unhandledrejection', function(ev) {
    var reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason || 'Unhandled promise rejection');
    bootErrors.push(reason);
    post({ type: 'ATOMS_RUNTIME_ERROR', message: reason, line: 0, col: 0 });
  });

  function runSandboxSmoke() {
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
          backend: 'pass',
          details: [
            'compile: pass (sandbox node --check)',
            'backend: pass (isolated process pid=' + SANDBOX_PID + ', port=' + SANDBOX_PORT + ')',
            'boot: ' + (bootOk ? 'pass' : 'fail') + ' (elements=' + allEls + ', controls=' + controls + ')',
            'interactive: unverified (use browser checks or interactive preview)'
          ]
        }
      });
    } catch (_) {}
  }

  window.addEventListener('DOMContentLoaded', function() {
    setTimeout(runSandboxSmoke, 320);
    setTimeout(runSandboxSmoke, 900);
  });
  window.addEventListener('load', function() {
    setTimeout(runSandboxSmoke, 380);
  });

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
    if (ev.data && ev.data.type === 'ATOMS_INSPECT_TOGGLE') {
      inspectEnabled = Boolean(ev.data.enabled);
      ensureOverlay();
      if (!inspectEnabled && hoverBox) hoverBox.style.display = 'none';
      document.body.style.cursor = inspectEnabled ? 'crosshair' : '';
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
    document.body.style.cursor = '';
    post({
      type: 'ATOMS_ELEMENT_SELECTED',
      element: {
        selector: buildSelector(el),
        tagName: el.tagName.toLowerCase(),
        textSnippet: (el.innerText || el.textContent || '').trim().slice(0, 120),
        outerHTMLSnippet: (el.outerHTML || '').slice(0, 240)
      }
    });
  }, true);
})();
</script>`;

  if (/<head[\s>]/i.test(rewrittenHtml)) {
    return rewrittenHtml.replace(/<head([^>]*)>/i, (m) => `${m}\n${bridgeScript}`);
  }
  if (/<html[\s>]/i.test(rewrittenHtml)) {
    return rewrittenHtml.replace(/<html([^>]*)>/i, (m) => `${m}\n<head>${bridgeScript}</head>`);
  }
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(opts.projectTitle)}</title>
  ${bridgeScript}
</head>
<body>
  ${rewrittenHtml}
</body>
</html>`;
}

export function renderSandboxUnavailableHtml(opts: {
  projectTitle: string;
  entryFile: string;
  reason?: string;
}): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(opts.projectTitle)} · 独立后端沙箱未启动</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0B0D10; color: #E2E8F0; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }
    .card { max-width: 560px; background: #141820; border: 1px solid #263042; border-radius: 14px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    h2 { margin: 0 0 10px; font-size: 18px; color: #F8FAFC; }
    p { margin: 8px 0; font-size: 13.5px; line-height: 1.65; color: #94A3B8; }
    code { background: #0B0D10; border: 1px solid #263042; color: #38BDF8; padding: 2px 7px; border-radius: 6px; font-size: 12.5px; }
    pre { background: #0B0D10; border: 1px solid #263042; padding: 12px 14px; border-radius: 10px; color: #A7F3D0; overflow-x: auto; font-size: 12.5px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>⚡ 检测到独立后端工程（<code>${escapeHtml(opts.entryFile)}</code>）</h2>
    <p>该项目包含独立 Node 服务端代码，需要在本地独立沙箱守护进程中构建并运行预览。</p>
    ${opts.reason ? `<p>当前状态：<code>${escapeHtml(opts.reason)}</code></p>` : ''}
    <p>请在终端启动本地全栈模式（同时启动沙箱守护进程与工作台 Worker）：</p>
    <pre>pnpm run dev:all</pre>
    <p>或单独启动沙箱服务：<code>pnpm run dev:sandbox</code>，随后点击右侧「同步启动 / 刷新预览」。</p>
  </div>
</body>
</html>`;
}
