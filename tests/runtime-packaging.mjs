import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const script = resolve('scripts/package-runtime.mjs');
function stage(target, cwd = process.cwd()) {
  return spawnSync(process.execPath, [script, target], {cwd, encoding: 'utf8'});
}
function success(result) {
  assert.equal(result.status, 0, result.stderr);
}
const temp = mkdtempSync(join(tmpdir(), 'tasks-package-'));
try {
  mkdirSync(join(temp, 'dist'));
  const put = (name, source) => writeFileSync(join(temp, 'dist', name), source);
  put('server.js', "import './shared.js'; export * from './extra.js';");
  put('executor-control.js', "import './shared.js';");
  put('executor.js', "import('./worker.js');");
  put('connection-maintenance.js', '');
  put('shared.js', "import './server.js';");
  put('extra.js', '');
  put('worker.js', '');
  put('unused.js', '');
  success(stage('api', temp));
  success(stage('executor', temp));
  assert.deepEqual(readdirSync(join(temp, 'runtime-dist/api')).sort(),
    ['executor-control.js', 'extra.js', 'server.js', 'shared.js']);
  assert.deepEqual(readdirSync(join(temp, 'runtime-dist/executor')).sort(),
    ['connection-maintenance.js', 'executor.js', 'worker.js']);
  put('server.js', "import './missing.js';");
  assert.notEqual(stage('api', temp).status, 0);
  put('server.js', "import(variable);");
  assert.notEqual(stage('api', temp).status, 0);
  put('server.js', "import './tests/fixture.js';");
  assert.notEqual(stage('api', temp).status, 0);
  put('server.js', '');
  success(stage('api', temp));
  assert.deepEqual(readdirSync(join(temp, 'runtime-dist/api')).sort(),
    ['executor-control.js', 'server.js', 'shared.js']);
} finally {
  rmSync(temp, {recursive: true, force: true});
}
try {
  for (const target of ['api', 'executor']) success(stage(target));
  const api = readdirSync('runtime-dist/api', {recursive: true}).filter(name => name.endsWith('.js'));
  const worker = readdirSync('runtime-dist/executor', {recursive: true}).filter(name => name.endsWith('.js'));
  for (const name of ['server.js', 'executor-control.js', 'src/api/operator-api.js']) {
    assert.ok(api.includes(name), name);
    assert.ok(!worker.includes(name), name);
  }
  for (const name of ['executor.js', 'connection-maintenance.js', 'src/connections/connection-auth.js', 'src/execution/reference-compaction.js']) {
    assert.ok(worker.includes(name), name);
    assert.ok(!api.includes(name), name);
  }
  for (const [target, names] of [['api', api], ['executor', worker]]) {
    for (const name of names) {
      assert.ok(name.endsWith('.js'), name);
      assert.equal(readFileSync(join('runtime-dist', target, name), 'utf8'), readFileSync(join('dist', name), 'utf8'));
    }
  }
  console.log('Runtime packaging regression checks passed');
} finally {
  rmSync('runtime-dist', {recursive: true, force: true});
}
