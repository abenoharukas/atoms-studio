// Run with node --test tests/sandbox-failure-paths.test.mjs
// Real Worker routes and migration SQL, in-memory SQLite, no external requests.
import assert from 'node:assert/strict';
import { localTestDb } from './local-test-db.mjs';
import test from 'node:test';
import worker from '../worker/index.ts';

const SANDBOX_FILES = {
  'server/index.mjs':
    'import http from "node:http"; http.createServer((req,res)=>res.end("ok")).listen(Number(process.env.PORT));',
};

const BUILTIN_FILES = {
  'index.html': '<!doctype html><html><body><h1>Built-in Preview</h1></body></html>',
};

function fixture(t, fault, opts = {}) {
  const { sql, DB } = localTestDb(t);
  const files = opts.files || SANDBOX_FILES;
  sql.exec(`INSERT INTO projects (id,workspace_id,title,active_version_id,published_slug,published_version_id,created_at,updated_at)
    VALUES ('p','ws','Test','v2','demo','v1','now','now')`);
  for (const n of [1, 2]) {
    sql
      .prepare(
        `INSERT INTO versions (id,project_id,version_num,label,summary,files_json,created_at)
      VALUES (?,'p',?,'test','test',?,'now')`,
      )
      .run('v' + n, n, JSON.stringify(files));
  }
  sql.exec(
    `INSERT INTO project_active_runs VALUES ('p','preview','v2','r2','i2',2,'now'),('p','published','v1','r1','i1',1,'now')`,
  );

  // Seed a webhook connector to verify failed publish never fires notifications
  sql.exec(
    `INSERT INTO connectors (workspace_id, provider_id, enabled, config_json, updated_at)
     VALUES ('ws', 'webhook', 1, '{"webhookUrl":"https://hook.test/notify"}', 'now')`,
  );

  const syncs = [];
  const destroyed = [];
  const webhooks = [];
  let currentFault = fault;

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://hook.test/')) {
      webhooks.push({ url: urlStr, body: init?.body });
      return Response.json({ ok: true });
    }
    if (urlStr.includes('/sandboxes/') && init?.method === 'DELETE') {
      const id = decodeURIComponent(urlStr.split('/sandboxes/')[1].split('?')[0]);
      destroyed.push(id);
      if (currentFault === 'offline') throw new TypeError('simulated offline daemon');
      return Response.json({ ok: true });
    }
    if (urlStr.endsWith('/sync')) {
      const instanceId = decodeURIComponent(
        urlStr.split('/sandboxes/')[1].split('/')[0],
      );
      const payload = { ...JSON.parse(init.body), instanceId };
      syncs.push(payload);
      if (currentFault === 'revision') {
        // Another request restarted V2 without changing the source version.
        sql.exec(
          "UPDATE project_active_runs SET revision=revision+1,run_id='other',instance_id='other' WHERE environment='preview'",
        );
        return Response.json({ ok: true, stage: 'running' });
      }
      if (currentFault === 'write-before-failure') {
        const { dataApiUrl, dataApiToken } = payload;
        if (dataApiUrl && dataApiToken) {
          await worker.fetch(
            new Request(dataApiUrl + '/todos/probe', {
              method: 'PUT',
              headers: {
                'content-type': 'application/json',
                'x-sandbox-data-token': dataApiToken,
              },
              body: JSON.stringify({ value: 'candidate' }),
            }),
            env,
          );
        }
        return Response.json(
          { ok: false, stage: 'boot', error: 'simulated boot failure' },
          { status: 422 },
        );
      }
      if (currentFault === 'offline') throw new TypeError('simulated offline daemon');
      if (currentFault === 'ok') {
        return Response.json({ ok: true, stage: 'running', pid: 123, port: 4321 });
      }
      return Response.json(
        { ok: false, stage: 'boot', error: 'simulated boot failure' },
        { status: 422 },
      );
    }
    return Response.json({ ok: true });
  });

  const env = {
    DB: opts.wrapDb ? opts.wrapDb(DB, sql) : DB,
    SANDBOX_DAEMON_URL: 'http://127.0.0.1:8788',
    SANDBOX_DAEMON_TOKEN: 'test',
  };

  async function postRaw(route, body, headers = {}) {
    const response = await worker.fetch(
      new Request('http://127.0.0.1:8787/api/projects/p/' + route, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-atoms-workspace': 'ws',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      env,
    );
    const json = await response.json().catch(() => null);
    const project = sql.prepare("SELECT * FROM projects WHERE id='p'").get();
    const runs = sql
      .prepare("SELECT * FROM project_active_runs WHERE project_id='p'")
      .all();
    return {
      status: response.status,
      json,
      rejected: [409, 422, 502, 503, 504].includes(response.status),
      active: project.active_version_id,
      preview: runs.find((r) => r.environment === 'preview')?.version_id ?? null,
      previewInstance: runs.find((r) => r.environment === 'preview')?.instance_id ?? null,
      published: project.published_version_id,
      production: runs.find((r) => r.environment === 'published')?.version_id ?? null,
      productionInstance: runs.find((r) => r.environment === 'published')?.instance_id ?? null,
    };
  }

  async function post(route, body, headers = {}) {
    const beforeSyncs = syncs.length;
    const res = await postRaw(route, body, headers);
    assert.equal(
      syncs.length - beforeSyncs,
      1,
      'expected one sandbox startup attempt',
    );
    return {
      rejected: res.rejected,
      active: res.active,
      preview: res.preview,
      published: res.published,
      production: res.production,
    };
  }

  return {
    post,
    postRaw,
    files,
    sql,
    env,
    syncs,
    destroyed,
    webhooks,
    setFault(next) {
      currentFault = next;
    },
  };
}

const unchanged = {
  rejected: true,
  active: 'v2',
  preview: 'v2',
  published: 'v1',
  production: 'v1',
};

for (const fault of ['boot', 'offline']) {
  for (const route of ['activate-version', 'publish', 'versions']) {
    test(route + ' preserves both serving versions on ' + fault, async (t) => {
      const { postRaw, files, webhooks, syncs } = fixture(t, fault);
      const body =
        route === 'activate-version'
          ? { versionId: 'v1' }
          : route === 'publish'
            ? { slug: 'demo', expectedVersionId: 'v2' }
            : { files, label: 'v3', expectedBaseVersionId: 'v2' };
      const res = await postRaw(route, body);
      assert.equal(syncs.length, 1, 'expected one sandbox startup attempt');
      assert.equal(res.status, fault === 'offline' ? 503 : 422);
      assert.deepEqual(
        {
          rejected: res.rejected,
          active: res.active,
          preview: res.preview,
          published: res.published,
          production: res.production,
        },
        unchanged,
      );
      if (route === 'publish') {
        assert.equal(webhooks.length, 0, 'failed publish must not emit webhook');
      }
    });
  }
}

test('a concurrent restart must not leave active source and running version out of sync', async (t) => {
  const { postRaw, files, destroyed } = fixture(t, 'revision');
  const result = await postRaw('versions', {
    files,
    label: 'v3',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(result.status, 409);
  assert.equal(result.active, 'v2');
  assert.equal(result.preview, 'v2');
  assert.equal(result.previewInstance, 'other');
  assert.ok(!destroyed.includes('other'), 'losing save must not destroy winning restart instance');
});

test('preview and published business data remain preserved independently, and AI test scope stays isolated', async (t) => {
  const { postRaw, files, sql, env, syncs } = fixture(t, 'write-before-failure');

  // Pre-seed real user data in preview & published scopes
  sql.exec(`
    INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
    VALUES
      ('p__scope_sandbox_default', 'todos', 'user_preview_item', '{"title":"Preview Todo"}', 'now'),
      ('p__scope_sandbox_published', 'todos', 'user_pub_item', '{"title":"Published Todo"}', 'now')
  `);

  // Candidate fails during startup after writing to its scope -> code switch fails, already-written business data stays intact
  const verRes = await postRaw('versions', { files, label: 'v3' });
  assert.equal(verRes.status, 422);
  assert.equal(verRes.active, 'v2');
  assert.equal(verRes.preview, 'v2');

  const pubRes = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v2' });
  assert.equal(pubRes.status, 422);
  assert.equal(pubRes.published, 'v1');
  assert.equal(pubRes.production, 'v1');

  // Both preview and published scopes preserve their own committed records without clearing DB
  const previewRows = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id='p__scope_sandbox_default' AND collection='todos'")
    .all();
  const pubRows = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id='p__scope_sandbox_published' AND collection='todos'")
    .all();
  assert.ok(previewRows.some((r) => r.item_key === 'user_preview_item'));
  assert.ok(previewRows.some((r) => r.item_key === 'probe'));
  assert.ok(pubRows.some((r) => r.item_key === 'user_pub_item'));
  assert.ok(pubRows.some((r) => r.item_key === 'probe'));

  // Preview token cannot read/write published or test scopes; test writes never mix into preview/published business data
  const previewToken = syncs[0].dataApiToken;
  const crossScopeAttempt = await worker.fetch(
    new Request('http://127.0.0.1:8787/api/internal/sandbox-data/p/published/todos/leak', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sandbox-data-token': previewToken,
      },
      body: JSON.stringify({ value: 'cross-scope' }),
    }),
    env,
  );
  assert.ok([401, 403].includes(crossScopeAttempt.status));

  // Simulate AI test scope write directly into sandbox test scope and verify business scopes are unaffected
  sql.exec(`
    INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
    VALUES ('p__scope_sandbox_test', 'todos', 'ai_auto_test_item', '{"title":"AI Test Only"}', 'now')
  `);
  const previewHasAiTest = sql
    .prepare("SELECT 1 FROM app_kv_store WHERE project_id='p__scope_sandbox_default' AND item_key='ai_auto_test_item'")
    .get();
  const pubHasAiTest = sql
    .prepare("SELECT 1 FROM app_kv_store WHERE project_id='p__scope_sandbox_published' AND item_key='ai_auto_test_item'")
    .get();
  assert.equal(previewHasAiTest, undefined);
  assert.equal(pubHasAiTest, undefined);
});

test('rollback V3 -> V2 -> V3 preserves history, published version, and business data read/write', async (t) => {
  const { postRaw, files, sql, env, syncs, destroyed } = fixture(t, 'ok');

  // Create V3 via manual save
  const v3Res = await postRaw('versions', {
    files,
    label: 'v3',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(v3Res.status, 200);
  const v3Id = v3Res.active;
  assert.equal(v3Res.preview, v3Id);
  assert.equal(v3Res.published, 'v1');
  const v3DataSync = syncs.at(-1);

  // Add a todo item while on V3
  const putV3 = await worker.fetch(
    new Request(v3DataSync.dataApiUrl + '/todos/item_v3', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sandbox-data-token': v3DataSync.dataApiToken,
      },
      body: JSON.stringify({ value: { title: 'Added in V3' } }),
    }),
    env,
  );
  assert.equal(putV3.status, 200);

  const countBeforeRollback = sql
    .prepare("SELECT COUNT(*) AS n FROM versions WHERE project_id='p'")
    .get().n;

  // Roll back from V3 -> V2
  const rbRes = await postRaw('activate-version', { versionId: 'v2' });
  assert.equal(rbRes.status, 200);
  assert.equal(rbRes.active, 'v2');
  assert.equal(rbRes.preview, 'v2');
  assert.equal(rbRes.published, 'v1');
  assert.equal(rbRes.production, 'v1');
  assert.equal(
    sql.prepare("SELECT COUNT(*) AS n FROM versions WHERE project_id='p'").get().n,
    countBeforeRollback,
    'rollback must reference V2 without copying source',
  );
  assert.ok(destroyed.includes(v3DataSync.instanceId), 'old V3 instance should be retired after switch');

  // Verify V2 can read V3's todo and write a new todo after rollback
  const v2DataSync = syncs.at(-1);
  const listInV2 = await worker.fetch(
    new Request(v2DataSync.dataApiUrl + '/todos', {
      headers: { 'x-sandbox-data-token': v2DataSync.dataApiToken },
    }),
    env,
  );
  assert.equal(listInV2.status, 200);
  const listJson = await listInV2.json();
  assert.ok(listJson.items.some((item) => item.key === 'item_v3'));

  const putV2 = await worker.fetch(
    new Request(v2DataSync.dataApiUrl + '/todos/item_v2', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sandbox-data-token': v2DataSync.dataApiToken,
      },
      body: JSON.stringify({ value: { title: 'Added after rollback in V2' } }),
    }),
    env,
  );
  assert.equal(putV2.status, 200);

  // Switch forward from V2 -> V3 again and confirm published version never changed
  const fwdRes = await postRaw('activate-version', { versionId: v3Id });
  assert.equal(fwdRes.status, 200);
  assert.equal(fwdRes.active, v3Id);
  assert.equal(fwdRes.preview, v3Id);
  assert.equal(fwdRes.published, 'v1');
  assert.equal(fwdRes.production, 'v1');
});

test('two concurrent manual saves commit exactly one winner and only destroy loser instance', async (t) => {
  const { postRaw, files, destroyed, syncs } = fixture(t, 'ok');

  const [r1, r2] = await Promise.all([
    postRaw('versions', { files, label: 'concurrent-a', expectedBaseVersionId: 'v2' }),
    postRaw('versions', { files, label: 'concurrent-b', expectedBaseVersionId: 'v2' }),
  ]);

  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const winner = r1.status === 200 ? r1 : r2;
  assert.equal(winner.active, winner.preview);
  assert.ok(winner.previewInstance, 'winner must have active preview instance');
  assert.ok(!destroyed.includes(winner.previewInstance), 'winning instance must NEVER be destroyed');

  const candidateInstances = syncs.map((s) => s.instanceId);
  const loserInstance = candidateInstances.find((id) => id !== winner.previewInstance);
  assert.ok(loserInstance && destroyed.includes(loserInstance), 'losing candidate instance must be cleaned up');
});

test('duplicate requestId returns existing commit without re-switching or stopping active instance', async (t) => {
  const { postRaw, destroyed, syncs } = fixture(t, 'ok');

  const first = await postRaw(
    'activate-version',
    { versionId: 'v1' },
    { 'x-request-id': 'idem-rollback-1' },
  );
  assert.equal(first.status, 200);
  assert.equal(first.active, 'v1');
  const liveInst = first.previewInstance;
  const syncCountAfterFirst = syncs.length;

  const second = await postRaw(
    'activate-version',
    { versionId: 'v1' },
    { 'x-request-id': 'idem-rollback-1' },
  );
  assert.equal(second.status, 200);
  assert.equal(second.json.deduplicated, true);
  assert.equal(second.previewInstance, liveInst);
  assert.equal(syncs.length, syncCountAfterFirst, 'duplicate request must not restart sandbox');
  assert.ok(!destroyed.includes(liveInst), 'duplicate request must not stop active instance');
});

test('two different projects using the same requestId do not collide or leak commits', async (t) => {
  const { postRaw, sql, env, files } = fixture(t, 'ok');

  // Seed a second project p2 with its own v1/v2 and active run
  sql.exec(`INSERT INTO projects (id,workspace_id,title,active_version_id,published_slug,published_version_id,created_at,updated_at)
    VALUES ('p2','ws','Test 2','p2_v2','demo2','p2_v1','now','now')`);
  for (const n of [1, 2]) {
    sql
      .prepare(
        `INSERT INTO versions (id,project_id,version_num,label,summary,files_json,created_at)
         VALUES (?,'p2',?,'test','test',?,'now')`,
      )
      .run('p2_v' + n, n, JSON.stringify(files));
  }
  sql.exec(
    `INSERT INTO project_active_runs VALUES ('p2','preview','p2_v2','p2_r2','p2_i2',2,'now')`,
  );

  // Project p uses x-request-id: shared-req-1
  const resP1 = await postRaw(
    'activate-version',
    { versionId: 'v1' },
    { 'x-request-id': 'shared-req-1' },
  );
  assert.equal(resP1.status, 200);
  assert.equal(resP1.active, 'v1');
  assert.equal(resP1.json.deduplicated, undefined);

  // Project p2 uses the EXACT same x-request-id: shared-req-1 -> must execute independently, NOT deduplicate against p!
  const respP2 = await worker.fetch(
    new Request('http://127.0.0.1:8787/api/projects/p2/activate-version', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-atoms-workspace': 'ws',
        'x-request-id': 'shared-req-1',
      },
      body: JSON.stringify({ versionId: 'p2_v1' }),
    }),
    env,
  );
  assert.equal(respP2.status, 200);
  const p2Json = await respP2.json();
  assert.equal(p2Json.deduplicated, undefined, 'project p2 must not be deduplicated by project p request_id');
  assert.equal(p2Json.project.activeVersionId, 'p2_v1');
  const p2Run = sql
    .prepare("SELECT version_id FROM project_active_runs WHERE project_id='p2' AND environment='preview'")
    .get();
  assert.equal(p2Run.version_id, 'p2_v1');
});

test('lost D1 batch response recovers via requestId and preserves winning instance while retiring old instance', async (t) => {
  let droppedOnce = false;
  const { postRaw, files, destroyed, syncs } = fixture(t, 'ok', {
    wrapDb(DB) {
      return {
        prepare: DB.prepare.bind(DB),
        async batch(items) {
          const results = await DB.batch(items);
          if (!droppedOnce) {
            droppedOnce = true;
            throw new Error('simulated D1 response lost after commit');
          }
          return results;
        },
      };
    },
  });

  const res = await postRaw(
    'versions',
    { files, label: 'lost-resp-v3', expectedBaseVersionId: 'v2' },
    { 'x-request-id': 'req-lost-resp-1' },
  );
  assert.equal(res.status, 200);
  assert.equal(droppedOnce, true);
  const newInst = syncs.at(-1).instanceId;
  assert.equal(res.previewInstance, newInst);
  assert.ok(!destroyed.includes(newInst), 'committed instance must NOT be destroyed when batch response was lost');
  assert.ok(destroyed.includes('i2'), 'previous superseded instance i2 should be retired');
});

test('switching from sandbox to built-in preview unbinds old preview instance and blocks old token renewal', async (t) => {
  const { postRaw, sql, env, destroyed } = fixture(t, 'ok');

  // Seed an active token for the old sandbox instance i2
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  sql
    .prepare(
      `INSERT INTO sandbox_data_tokens (token_hash, token_id, project_id, scope, instance_id, run_id, expires_at, revoked, created_at)
       VALUES ('hash_i2', 'tok_i2', 'p', 'default', 'i2', 'r2', ?, 0, 'now')`,
    )
    .run(expiresAt);

  // Save a built-in preview version (no server/index.mjs)
  const res = await postRaw('versions', {
    files: BUILTIN_FILES,
    label: 'builtin-v3',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(res.status, 200);
  assert.equal(res.preview, null, 'project_active_runs(preview) must be unbound when switching to built-in preview');
  assert.ok(destroyed.includes('i2'), 'old sandbox instance must be retired');

  // Old token renewal must fail (401/403)
  const renewRes = await worker.fetch(
    new Request('http://127.0.0.1:8787/api/internal/sandbox-runs/r2/renew', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: 'i2', tokenId: 'tok_i2' }),
    }),
    env,
  );
  assert.ok([401, 403].includes(renewRes.status));
});

test('recovering daemon after offline failure allows reading/writing existing version and switching', async (t) => {
  const { postRaw, files, setFault, syncs, env } = fixture(t, 'offline');

  // Attempt fails cleanly with 503 while daemon is offline
  const failed = await postRaw('activate-version', { versionId: 'v1' });
  assert.equal(failed.status, 503);
  assert.equal(failed.active, 'v2');
  assert.equal(failed.preview, 'v2');

  // Daemon comes back online -> switching succeeds and data API reads/writes normally
  setFault('ok');
  const recovered = await postRaw('versions', {
    files,
    label: 'v3-after-recovery',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(recovered.status, 200);
  const liveSync = syncs.at(-1);
  const putRes = await worker.fetch(
    new Request(liveSync.dataApiUrl + '/todos/after_recovery', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sandbox-data-token': liveSync.dataApiToken,
      },
      body: JSON.stringify({ value: { title: 'Recovered write' } }),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
});

test('first publish starts with empty production DB, re-publish preserves production data, failed publish leaves it untouched', async (t) => {
  const { postRaw, sql, env, syncs, setFault } = fixture(t, 'ok');

  // Seed V1 already published & empty; write preview test todo in both cloud & sandbox preview scopes for V2
  sql.exec(`
    DELETE FROM app_kv_store WHERE project_id IN ('p__pub', 'p__scope_sandbox_published');
    INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
    VALUES
      ('p', 'todos', 'preview_cloud_item', '{"title":"Preview Cloud Only"}', 'now'),
      ('p__scope_sandbox_default', 'todos', 'preview_sbx_item', '{"title":"Preview Sandbox Only"}', 'now');
  `);

  // 1) Simulate offline, boot failure, and commit conflict while V1 is published & empty
  setFault('offline');
  const offlinePub = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v2' });
  assert.equal(offlinePub.status, 503);
  assert.equal(offlinePub.published, 'v1');

  setFault('boot');
  const bootFailPub = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v2' });
  assert.equal(bootFailPub.status, 422);
  assert.equal(bootFailPub.published, 'v1');

  // Simulate commit conflict (active version moved away after opening modal)
  setFault('ok');
  const conflictPub = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v1' });
  assert.equal(conflictPub.status, 409);
  assert.equal(conflictPub.published, 'v1');

  // 2) Publish success (V2) -> neither AtomsCloud nor sandbox published DB has the preview item
  const firstPub = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v2' });
  assert.equal(firstPub.status, 200);
  assert.equal(firstPub.published, 'v2');
  const pubCloudRowsAfterFirst = sql
    .prepare("SELECT * FROM app_kv_store WHERE project_id = 'p__pub'")
    .all();
  const pubSbxRowsAfterFirst = sql
    .prepare("SELECT * FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(pubCloudRowsAfterFirst.length, 0, 'published cloud DB must not copy preview data');
  assert.equal(pubSbxRowsAfterFirst.length, 0, 'published sandbox DB must not copy preview data');

  // Write real production business data via published sandbox token
  const pubSync1 = syncs.at(-1);
  const putProd = await worker.fetch(
    new Request(pubSync1.dataApiUrl + '/todos/prod_order_1', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sandbox-data-token': pubSync1.dataApiToken,
      },
      body: JSON.stringify({ value: { title: 'Real Production Order' } }),
    }),
    env,
  );
  assert.equal(putProd.status, 200);

  // 3) Re-publish after code update -> existing production data MUST be preserved
  const v3Res = await postRaw('versions', {
    files: SANDBOX_FILES,
    label: 'v3-for-republish',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(v3Res.status, 200);

  const secondPub = await postRaw('publish', { slug: 'demo', expectedVersionId: v3Res.active });
  assert.equal(secondPub.status, 200);
  assert.equal(secondPub.published, v3Res.active);
  const prodRowsAfterSecond = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(prodRowsAfterSecond.length, 1);
  assert.equal(prodRowsAfterSecond[0].item_key, 'prod_order_1');

  // 4) Failed publish after production data exists -> production DB and published version untouched
  const v4Res = await postRaw('versions', {
    files: SANDBOX_FILES,
    label: 'v4-fail-pub',
    expectedBaseVersionId: v3Res.active,
  });
  assert.equal(v4Res.status, 200);

  setFault('boot');
  const failedBootPub = await postRaw('publish', { slug: 'demo', expectedVersionId: v4Res.active });
  assert.equal(failedBootPub.status, 422);
  assert.equal(failedBootPub.published, v3Res.active);

  setFault('offline');
  const failedOfflinePub = await postRaw('publish', { slug: 'demo', expectedVersionId: v4Res.active });
  assert.equal(failedOfflinePub.status, 503);
  assert.equal(failedOfflinePub.published, v3Res.active);

  const prodRowsAfterFail = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(prodRowsAfterFail.length, 1);
  assert.equal(prodRowsAfterFail[0].item_key, 'prod_order_1');
});

test('version_switch_commits scopes idempotency by (project, environment, operation, request_id) + payload_hash and rejects legacy rows', async (t) => {
  const { sql, env, files } = fixture(t, 'ok');
  const baseOrigin = env.SANDBOX_DAEMON_URL;

  // Create second project p2 in the same workspace
  sql.exec(`INSERT INTO projects (id,workspace_id,title,active_version_id,published_slug,published_version_id,created_at,updated_at)
    VALUES ('p2','ws','Test 2','p2_v1',NULL,NULL,'now','now')`);
  sql
    .prepare(
      `INSERT INTO versions (id,project_id,version_num,label,summary,files_json,created_at)
       VALUES ('p2_v1','p2',1,'p2 v1','test',?,'now')`,
    )
    .run(JSON.stringify(BUILTIN_FILES));

  const postProject = async (projectId, route, body, requestId) => {
    const reqUrl = new URL(`/api/projects/${projectId}/${route}`, baseOrigin);
    const res = await worker.fetch(
      new Request(reqUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-atoms-workspace': 'ws',
          'x-request-id': requestId,
        },
        body: JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, json: await res.json() };
  };

  // 1) Two projects using the SAME requestId -> each receives ONLY its own version
  const sharedReqId = 'shared-req-cross-project';
  const p1Files = { 'index.html': '<h1>Project 1 Content</h1>' };
  const p2Files = { 'index.html': '<h1>Project 2 Content</h1>' };

  const saveP1 = await postProject(
    'p',
    'versions',
    { files: p1Files, label: 'p1-save', expectedBaseVersionId: 'v2' },
    sharedReqId,
  );
  assert.equal(saveP1.status, 200);
  assert.equal(saveP1.json.version.files['index.html'], '<h1>Project 1 Content</h1>');

  const saveP2 = await postProject(
    'p2',
    'versions',
    { files: p2Files, label: 'p2-save', expectedBaseVersionId: 'p2_v1' },
    sharedReqId,
  );
  assert.equal(saveP2.status, 200);
  assert.equal(saveP2.json.version.files['index.html'], '<h1>Project 2 Content</h1>');
  assert.notEqual(saveP1.json.version.id, saveP2.json.version.id);

  // 2) Same project: save and publish using the SAME requestId -> both succeed independently
  const pubP1 = await postProject(
    'p',
    'publish',
    { slug: 'demo', expectedVersionId: saveP1.json.version.id },
    sharedReqId,
  );
  assert.equal(pubP1.status, 200);
  assert.equal(pubP1.json.project.publishedVersionId, saveP1.json.version.id);

  // 3) Retry identical request -> deduplicated, committed only once
  const versionsBeforeRetry = sql
    .prepare("SELECT COUNT(*) AS cnt FROM versions WHERE project_id = 'p'")
    .get().cnt;
  const retryP1 = await postProject(
    'p',
    'versions',
    { files: p1Files, label: 'p1-save', expectedBaseVersionId: 'v2' },
    sharedReqId,
  );
  assert.equal(retryP1.status, 200);
  assert.equal(retryP1.json.deduplicated, true);
  assert.equal(retryP1.json.version.id, saveP1.json.version.id);
  const versionsAfterRetry = sql
    .prepare("SELECT COUNT(*) AS cnt FROM versions WHERE project_id = 'p'")
    .get().cnt;
  assert.equal(versionsAfterRetry, versionsBeforeRetry, 'identical retry must commit only once');

  // 4) Same composite key with DIFFERENT payload -> 409 conflict
  const diffPayload = await postProject(
    'p',
    'versions',
    { files: { 'index.html': '<h1>Tampered Payload</h1>' }, label: 'p1-save', expectedBaseVersionId: 'v2' },
    sharedReqId,
  );
  assert.equal(diffPayload.status, 409);
  assert.equal(diffPayload.json.code, 'IDEMPOTENCY_PAYLOAD_CONFLICT');

  // 5) Legacy row (empty operation & payload_hash) must NEVER be reused -> 409
  sql.exec(`
    INSERT INTO version_switch_commits (
      project_id, environment, operation, request_id, payload_hash,
      commit_token, target_version_id, status, created_at
    ) VALUES ('p', 'preview', '', 'legacy-req-1', '', 'tok_legacy_1', 'v1', 'committed', 'now')
  `);
  const legacyReuse = await postProject(
    'p',
    'versions',
    { files, label: 'from-legacy-req', expectedBaseVersionId: saveP1.json.version.id },
    'legacy-req-1',
  );
  assert.equal(legacyReuse.status, 409);
  assert.equal(legacyReuse.json.code, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
});

test('stale publish modal is rejected before booting sandbox until user confirms latest version', async (t) => {
  const { postRaw, syncs } = fixture(t, 'ok');

  // 1) Missing expectedVersionId -> 400 without booting sandbox
  const missingRes = await postRaw('publish', { slug: 'demo' });
  assert.equal(missingRes.status, 400);
  assert.equal(syncs.length, 0, 'missing expectedVersionId must reject before sandbox boot');

  // 2) Page A opens publish modal on V2; Page B saves V3
  const v3Res = await postRaw('versions', {
    files: SANDBOX_FILES,
    label: 'v3-from-page-b',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(v3Res.status, 200);
  const syncsBeforeStalePub = syncs.length;

  // 3) Page A clicks publish with locked V2 -> 409, sandbox NOT booted, published V1 unchanged
  const stalePub = await postRaw('publish', { slug: 'demo', expectedVersionId: 'v2' });
  assert.equal(stalePub.status, 409);
  assert.equal(stalePub.published, 'v1');
  assert.equal(stalePub.production, 'v1');
  assert.equal(syncs.length, syncsBeforeStalePub, 'stale publish must reject before sandbox boot');

  // 4) After confirming V3 -> publish succeeds and updates published version to V3
  const confirmedPub = await postRaw('publish', {
    slug: 'demo',
    expectedVersionId: v3Res.active,
  });
  assert.equal(confirmedPub.status, 200);
  assert.equal(confirmedPub.published, v3Res.active);
  assert.equal(confirmedPub.production, v3Res.active);
});

test('stop during paused formal preview boot prevents active version switch, keeps first-gen null, and isolates concurrent runs', async (t) => {
  const { sql, env: baseEnv } = fixture(t, 'ok');
  const baseOrigin = baseEnv.SANDBOX_DAEMON_URL;
  let aiCallNum = 0;
  const makeMockAiXml = (marker) =>
    [
      `<file path="server/index.mjs">import http from "node:http";\n// ${marker}\nconst server = http.createServer((req, res) => {\n  if (req.url === "/health") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }\n  res.writeHead(200, { "Content-Type": "application/json" });\n  res.end(JSON.stringify({ marker: "${marker}" }));\n});\nserver.listen(Number(process.env.PORT || 3000));</file>`,
      `<file path="index.html"><!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>${marker}</h1><button id="btn">Click</button><script src="app.js"></script></body></html></file>`,
      `<file path="styles.css">body { font-family: sans-serif; margin: 16px; }</file>`,
      `<file path="app.js">document.getElementById('btn').addEventListener('click', () => fetch('/api/ping')); // ${marker}</file>`,
      `<summary>Updated sandbox app ${marker}</summary>`,
    ].join('\n');
  const env = {
    ...baseEnv,
    AI: {
      async run() {
        aiCallNum += 1;
        return { response: makeMockAiXml(`RUN_MARKER_${aiCallNum}`) };
      },
    },
  };

  const seedProject = (id, withV1) => {
    sql.exec(`INSERT INTO projects (id,workspace_id,title,active_version_id,published_slug,published_version_id,created_at,updated_at)
      VALUES ('${id}','ws','Stop Test',${withV1 ? `'${id}_v1'` : 'NULL'},NULL,NULL,'now','now')`);
    if (withV1) {
      sql
        .prepare(
          `INSERT INTO versions (id,project_id,version_num,label,summary,files_json,created_at)
           VALUES (?,?,1,'V1','v1',?,'now')`,
        )
        .run(`${id}_v1`, id, JSON.stringify(SANDBOX_FILES));
      sql.exec(
        `INSERT INTO project_active_runs VALUES ('${id}','preview','${id}_v1','r1','${id}__orig',1,'now')`,
      );
    }
  };

  seedProject('p_stop', true);
  seedProject('p_first', false);

  const destroyed = [];
  let releaseGate = null;
  let gateHitResolve = null;
  let gateHit = new Promise((r) => {
    gateHitResolve = r;
  });
  let pauseFormalBoot = true;

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes('/sandboxes/') && init?.method === 'DELETE') {
      const id = decodeURIComponent(urlStr.split('/sandboxes/')[1].split('?')[0]);
      destroyed.push(id);
      return Response.json({ ok: true });
    }
    if (urlStr.endsWith('/sync')) {
      const instanceId = decodeURIComponent(urlStr.split('/sandboxes/')[1].split('/')[0]);
      if (pauseFormalBoot && instanceId.includes('__run_')) {
        gateHitResolve?.(instanceId);
        await new Promise((r) => {
          releaseGate = r;
        });
      }
      return Response.json({
        ok: true,
        stage: 'running',
        framework: 'node',
        mode: 'fullstack',
        backendRuntime: 'node',
        port: 4100,
      });
    }
    if (urlStr.includes('/status')) {
      return Response.json({ daemonAvailable: true, running: true });
    }
    throw new Error('Unexpected fetch: ' + urlStr);
  });

  const startRunAndCaptureId = async (projectId, prompt, idempotencyKey) => {
    const pending = [];
    const ctx = {
      waitUntil(p) {
        pending.push(p);
      },
      passThroughOnException() {},
    };
    const res = await worker.fetch(
      new Request(new URL(`/api/projects/${projectId}/runs`, baseOrigin), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-atoms-workspace': 'ws',
        },
        body: JSON.stringify({
          prompt,
          teamMode: false,
          sandboxMode: true,
          idempotencyKey,
        }),
      }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let runId = null;

    const drainPromise = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (!runId) {
          const m = buf.match(/"type":"run_started"[^}]*"runId":"([^"]+)"/);
          if (m) runId = m[1];
        }
      }
      await Promise.allSettled(pending);
      return buf;
    })();

    for (let i = 0; i < 60 && !runId; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(runId, 'expected run_started event with runId');
    return { runId, drainPromise };
  };

  // 1) Pause formal preview boot -> stop run -> release boot -> active version & instance stay V1, run stays stopped
  const { runId: stopRunId, drainPromise: stopDrain } = await startRunAndCaptureId(
    'p_stop',
    '添加一个带 Node 后端的待办事项 API',
    'idem-stop-1',
  );
  const pausedInstanceId = await gateHit;

  const stopRes = await worker.fetch(
    new Request(new URL('/api/projects/p_stop/stop', baseOrigin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-atoms-workspace': 'ws',
      },
      body: JSON.stringify({ runId: stopRunId }),
    }),
    env,
  );
  assert.equal(stopRes.status, 200);
  const stopJson = await stopRes.json();
  assert.equal(stopJson.stopped, true);
  assert.equal(stopJson.runId, stopRunId);

  // Let formal preview boot succeed AFTER stop returned stopped=true
  releaseGate?.();
  await stopDrain;

  const pStopAfter = sql
    .prepare("SELECT active_version_id FROM projects WHERE id = 'p_stop'")
    .get();
  const pStopRunAfter = sql
    .prepare("SELECT version_id, instance_id FROM project_active_runs WHERE project_id = 'p_stop' AND environment = 'preview'")
    .get();
  const stopBuildRun = sql
    .prepare('SELECT status FROM build_runs WHERE id = ?')
    .get(stopRunId);
  assert.equal(pStopAfter.active_version_id, 'p_stop_v1', 'stopped run must not switch active_version_id');
  assert.equal(pStopRunAfter.instance_id, 'p_stop__orig', 'stopped run must preserve original preview instance');
  assert.equal(stopBuildRun.status, 'stopped', 'stopped run must never become completed');
  assert.ok(destroyed.includes(pausedInstanceId), 'stopped run must clean up its temp sandbox instance');

  // 2) First-generation stop: active_version_id starts NULL and must remain NULL
  gateHit = new Promise((r) => {
    gateHitResolve = r;
  });
  const { runId: firstRunId, drainPromise: firstDrain } = await startRunAndCaptureId(
    'p_first',
    '生成一个带 Node 后端的库存管理系统',
    'idem-first-stop',
  );
  const firstPausedInst = await gateHit;
  const firstStopRes = await worker.fetch(
    new Request(new URL('/api/projects/p_first/stop', baseOrigin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-atoms-workspace': 'ws',
      },
      body: JSON.stringify({ runId: firstRunId }),
    }),
    env,
  );
  assert.equal((await firstStopRes.json()).stopped, true);
  releaseGate?.();
  await firstDrain;

  const pFirstAfter = sql
    .prepare("SELECT active_version_id FROM projects WHERE id = 'p_first'")
    .get();
  const pFirstActiveRun = sql
    .prepare("SELECT * FROM project_active_runs WHERE project_id = 'p_first'")
    .all();
  const firstBuildRun = sql
    .prepare('SELECT status FROM build_runs WHERE id = ?')
    .get(firstRunId);
  assert.equal(pFirstAfter.active_version_id, null, 'first-gen stopped run must leave active_version_id null');
  assert.equal(pFirstActiveRun.length, 0);
  assert.equal(firstBuildRun.status, 'stopped');
  assert.ok(destroyed.includes(firstPausedInst));

  // 3) Concurrent two runs: stop ONLY runA, verify runB commits and stopping runB afterward reports alreadyCompleted
  pauseFormalBoot = false;
  sql.exec(
    `INSERT INTO build_runs (id, project_id, workspace_id, idempotency_key, base_version_id, prompt, team_mode, status, stage, created_at, updated_at)
     VALUES ('run_concurrent_a', 'p_stop', 'ws', 'idem-conc-a', 'p_stop_v1', 'task A', 0, 'running', 'engineering', 'now', 'now')`,
  );
  const { runId: runBId, drainPromise: runBDrain } = await startRunAndCaptureId(
    'p_stop',
    '给待办应用增加优先级筛选',
    'idem-conc-b',
  );
  // Stop ONLY run_concurrent_a while runB is running
  const stopARes = await worker.fetch(
    new Request(new URL('/api/projects/p_stop/stop', baseOrigin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-atoms-workspace': 'ws',
      },
      body: JSON.stringify({ runId: 'run_concurrent_a' }),
    }),
    env,
  );
  assert.equal((await stopARes.json()).stopped, true);
  await runBDrain;

  const runARow = sql.prepare("SELECT status FROM build_runs WHERE id = 'run_concurrent_a'").get();
  const runBRow = sql.prepare('SELECT status, result_version_id FROM build_runs WHERE id = ?').get(runBId);
  assert.equal(runARow.status, 'stopped', 'targeted runA must be stopped');
  assert.equal(runBRow.status, 'completed', 'untouched concurrent runB must still complete');
  assert.ok(runBRow.result_version_id, 'runB must commit its new version');

  // Calling /stop on already-completed runB reports alreadyCompleted=true
  const stopBAfterDone = await worker.fetch(
    new Request(new URL('/api/projects/p_stop/stop', baseOrigin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-atoms-workspace': 'ws',
      },
      body: JSON.stringify({ runId: runBId }),
    }),
    env,
  );
  const stopBJson = await stopBAfterDone.json();
  assert.equal(stopBJson.stopped, false);
  assert.equal(stopBJson.alreadyCompleted, true);
  assert.equal(stopBJson.status, 'completed');
});
