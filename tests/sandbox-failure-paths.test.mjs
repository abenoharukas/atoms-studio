// Run with node --test tests/sandbox-failure-paths.test.mjs
// Real Worker routes and migration SQL, in-memory SQLite, no external requests.
import assert from 'node:assert/strict';
import { localTestDb } from './local-test-db.mjs';
import test from 'node:test';
import worker from '../worker/index.ts';

function fixture(t, fault) {
  const { sql, DB } = localTestDb(t);
  const files = {
    'server/index.mjs':
      'import http from "node:http"; http.createServer((req,res)=>res.end("ok")).listen(Number(process.env.PORT));',
  };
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
  const syncs = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/sync')) {
      syncs.push(JSON.parse(init.body));
      if (fault === 'revision') {
        // Another request restarted V2 without changing the source version.
        sql.exec(
          "UPDATE project_active_runs SET revision=revision+1,run_id='other',instance_id='other' WHERE environment='preview'",
        );
        return Response.json({ ok: true, stage: 'running' });
      }
      if (fault === 'write-before-failure') {
        const { dataApiUrl, dataApiToken } = syncs.at(-1);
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
      }
      if (fault === 'offline') throw new TypeError('simulated offline daemon');
      return Response.json(
        { ok: false, stage: 'boot', error: 'simulated boot failure' },
        { status: 422 },
      );
    }
    return Response.json({ ok: true });
  });
  const env = {
    DB,
    SANDBOX_DAEMON_URL: 'http://127.0.0.1:8788',
    SANDBOX_DAEMON_TOKEN: 'test',
  };
  async function post(route, body) {
    const response = await worker.fetch(
      new Request('http://127.0.0.1:8787/api/projects/p/' + route, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-atoms-workspace': 'ws',
        },
        body: JSON.stringify(body),
      }),
      env,
    );
    assert.equal(syncs.length, 1, 'expected one sandbox startup attempt');
    const project = sql.prepare("SELECT * FROM projects WHERE id='p'").get();
    const runs = sql
      .prepare("SELECT * FROM project_active_runs WHERE project_id='p'")
      .all();
    return {
      rejected: [409, 422, 502, 503, 504].includes(response.status),
      active: project.active_version_id,
      preview: runs.find((r) => r.environment === 'preview')?.version_id,
      published: project.published_version_id,
      production: runs.find((r) => r.environment === 'published')?.version_id,
    };
  }
  return { post, files, sql };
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
      const { post, files } = fixture(t, fault);
      const body =
        route === 'activate-version'
          ? { versionId: 'v1' }
          : route === 'publish'
            ? { slug: 'demo' }
            : { files, label: 'v3', expectedBaseVersionId: 'v2' };
      assert.deepEqual(await post(route, body), unchanged);
    });
  }
}

test('a concurrent restart must not leave active source and running version out of sync', async (t) => {
  const { post, files } = fixture(t, 'revision');
  const result = await post('versions', {
    files,
    label: 'v3',
    expectedBaseVersionId: 'v2',
  });
  assert.equal(result.active, result.preview);
});

for (const [route, scope] of [
  ['versions', 'default'],
  ['publish', 'published'],
]) {
  test(
    route +
      ' keeps live data unchanged when candidate writes during startup and then fails',
    async (t) => {
      const { post, files, sql } = fixture(t, 'write-before-failure');
      const result = await post(
        route,
        route === 'versions' ? { files, label: 'v3' } : { slug: 'demo' },
      );
      assert.deepEqual(result, unchanged);
      const row = sql
        .prepare(
          "SELECT value_json FROM app_kv_store WHERE project_id=? AND collection='todos' AND item_key='probe'",
        )
        .get('p__scope_sandbox_' + scope);
      assert.equal(row, undefined);
    },
  );
}
