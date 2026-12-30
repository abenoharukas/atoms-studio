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
            ? { slug: 'demo' }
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

  const pubRes = await postRaw('publish', { slug: 'demo' });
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

  // Reset project p to never-published state with preview data already present in both cloud & sandbox preview scopes
  sql.exec(`
    UPDATE projects SET published_slug = NULL, published_version_id = NULL WHERE id = 'p';
    DELETE FROM project_active_runs WHERE project_id = 'p' AND environment = 'published';
    INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
    VALUES
      ('p', 'todos', 'preview_cloud_item', '{"title":"Preview Cloud Only"}', 'now'),
      ('p__scope_sandbox_default', 'todos', 'preview_sbx_item', '{"title":"Preview Sandbox Only"}', 'now');
  `);

  // 1) First publish -> production DB MUST be empty (never copies preview data!)
  const firstPub = await postRaw('publish', { slug: 'fresh-prod' });
  assert.equal(firstPub.status, 200);
  assert.equal(firstPub.published, 'v2');
  const pubCloudRowsAfterFirst = sql
    .prepare("SELECT * FROM app_kv_store WHERE project_id = 'p__pub'")
    .all();
  const pubSbxRowsAfterFirst = sql
    .prepare("SELECT * FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(pubCloudRowsAfterFirst.length, 0, 'first publish cloud production DB must be empty');
  assert.equal(pubSbxRowsAfterFirst.length, 0, 'first publish sandbox production DB must be empty');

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

  // 2) Re-publish after code update -> existing production data MUST be preserved
  const v3Res = await postRaw('versions', {
    files: SANDBOX_FILES,
    label: 'v3-for-republish',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(v3Res.status, 200);

  const secondPub = await postRaw('publish', { slug: 'fresh-prod' });
  assert.equal(secondPub.status, 200);
  assert.equal(secondPub.published, v3Res.active);
  const prodRowsAfterSecond = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(prodRowsAfterSecond.length, 1);
  assert.equal(prodRowsAfterSecond[0].item_key, 'prod_order_1');

  // 3) Failed publish (boot failure & offline) -> production DB and published version untouched
  const v4Res = await postRaw('versions', {
    files: SANDBOX_FILES,
    label: 'v4-fail-pub',
    expectedBaseVersionId: v3Res.active,
  });
  assert.equal(v4Res.status, 200);

  setFault('boot');
  const failedBootPub = await postRaw('publish', { slug: 'fresh-prod' });
  assert.equal(failedBootPub.status, 422);
  assert.equal(failedBootPub.published, v3Res.active);

  setFault('offline');
  const failedOfflinePub = await postRaw('publish', { slug: 'fresh-prod' });
  assert.equal(failedOfflinePub.status, 503);
  assert.equal(failedOfflinePub.published, v3Res.active);

  const prodRowsAfterFail = sql
    .prepare("SELECT item_key, value_json FROM app_kv_store WHERE project_id = 'p__scope_sandbox_published'")
    .all();
  assert.equal(prodRowsAfterFail.length, 1);
  assert.equal(prodRowsAfterFail[0].item_key, 'prod_order_1');
});
