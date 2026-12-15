import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectProject, markReady } from '../index.js';

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'branchready-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function writeJson(directory, name, value) {
  return writeFile(join(directory, name), JSON.stringify(value));
}

function getCheck(report, id) {
  const check = report.checks.find((entry) => entry.id === id);
  assert.ok(check, `Expected check ${id}`);
  return check;
}

test('reports missing installs and tracks lockfile changes in each checkout independently', async (t) => {
  const directory = await temporaryDirectory(t);
  const first = join(directory, 'first');
  const second = join(directory, 'second');
  const manifest = { name: 'local-project', version: '1.0.0', devDependencies: { 'dev-tool': '^1.0.0' } };
  const lockfile = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    packages: {
      '': manifest,
      'node_modules/dev-tool': { version: '1.0.0', dev: true },
    },
  };
  const cleanInstall = ['npm ci', 'branchready mark dependencies'];

  for (const checkout of [first, second]) {
    await mkdir(checkout);
    await Promise.all([
      writeJson(checkout, 'package.json', manifest),
      writeJson(checkout, 'package-lock.json', lockfile),
    ]);
  }

  const missing = await inspectProject(first, { env: {} });
  assert.equal(missing.ready, false);
  assert.equal(getCheck(missing, 'dependencies').status, 'missing');
  assert.deepEqual(getCheck(missing, 'dependencies').fix, cleanInstall);
  await assert.rejects(markReady(first, 'dependencies'));
  await assert.rejects(access(join(first, '.branchready')), { code: 'ENOENT' });

  for (const checkout of [first, second]) {
    const installed = join(checkout, 'node_modules', 'dev-tool');
    await mkdir(installed, { recursive: true });
    await writeJson(installed, 'package.json', { name: 'dev-tool', version: '1.0.0' });
    const unverified = await inspectProject(checkout, { env: {} });
    assert.equal(unverified.ready, false);
    assert.equal(getCheck(unverified, 'dependencies').status, 'unverified');
    await assert.rejects(access(join(checkout, '.branchready')), { code: 'ENOENT' });
  }

  const marked = await markReady(first, 'dependencies');
  assert.equal(marked.id, 'dependencies');
  assert.equal(marked.status, 'ready');
  assert.equal(marked.fix, undefined);
  await access(join(first, '.branchready'));
  const ready = await inspectProject(first, { env: {} });
  assert.equal(ready.ready, true);
  assert.equal(getCheck(ready, 'dependencies').fix, undefined);
  assert.equal(getCheck(await inspectProject(second, { env: {} }), 'dependencies').status, 'unverified');
  await assert.rejects(access(join(second, '.branchready')), { code: 'ENOENT' });

  await writeJson(join(first, 'node_modules', 'dev-tool'), 'package.json', { name: 'dev-tool', version: '2.0.0' });
  const changedInstall = getCheck(await inspectProject(first, { env: {} }), 'dependencies');
  assert.equal(changedInstall.status, 'stale');
  assert.deepEqual(changedInstall.fix, cleanInstall);
  await writeJson(join(first, 'node_modules', 'dev-tool'), 'package.json', { name: 'dev-tool', version: '1.0.0' });
  assert.equal(getCheck(await inspectProject(first, { env: {} }), 'dependencies').status, 'ready');

  lockfile.packages['node_modules/dev-tool'].version = '1.1.0';
  await writeJson(first, 'package-lock.json', lockfile);
  for (let inspection = 0; inspection < 2; inspection += 1) {
    const report = await inspectProject(first, { env: {} });
    assert.equal(report.ready, false);
    assert.equal(getCheck(report, 'dependencies').status, 'stale');
    assert.deepEqual(getCheck(report, 'dependencies').fix, cleanInstall);
  }
  await unlink(join(first, 'node_modules', 'dev-tool', 'package.json'));
  const missingPackage = getCheck(await inspectProject(first, { env: {} }), 'dependencies');
  assert.equal(missingPackage.status, 'missing');
  assert.deepEqual(missingPackage.fix, cleanInstall);
});

test('suggests npm install when the lockfile is absent or no longer matches the manifest', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = { name: 'lock-check', version: '1.0.0', dependencies: { 'local-tool': '^2.0.0' } };
  const packageDirectory = join(directory, 'node_modules', 'local-tool');
  await mkdir(packageDirectory, { recursive: true });
  await Promise.all([
    writeJson(directory, 'package.json', manifest),
    writeJson(packageDirectory, 'package.json', { name: 'local-tool', version: '1.0.0' }),
  ]);
  const install = ['npm install', 'branchready mark dependencies'];

  const missing = getCheck(await inspectProject(directory, { env: {} }), 'dependencies');
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.fix, install);

  await writeJson(directory, 'package-lock.json', {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    packages: {
      '': { ...manifest, dependencies: { 'local-tool': '^1.0.0' } },
      'node_modules/local-tool': { version: '1.0.0' },
    },
  });
  const outOfSync = await inspectProject(directory, { env: {} });
  assert.equal(outOfSync.ready, false);
  assert.deepEqual(getCheck(outOfSync, 'dependencies').fix, install);

  const optionalDependencies = { 'local-tool': '^1.0.0' };
  await writeJson(directory, 'package.json', { ...manifest, optionalDependencies });
  await writeJson(directory, 'package-lock.json', {
    lockfileVersion: 3,
    packages: { '': { optionalDependencies }, 'node_modules/local-tool': { version: '1.0.0' } },
  });
  const inSync = getCheck(await inspectProject(directory, { env: {} }), 'dependencies');
  assert.equal(inSync.status, 'unverified');
  assert.ok(!Object.hasOwn(inSync, 'fix'));
});

test('tracks generated inputs and outputs and requires both to mark ready', async (t) => {
  const directory = await temporaryDirectory(t);
  const id = 'generated:api-client';
  const input = join(directory, 'schema.json');
  const output = join(directory, 'client.js');

  await Promise.all([
    writeJson(directory, '.branchready.json', {
      generated: { 'api-client': { inputs: ['schema.json'], outputs: ['client.js'] } },
    }),
    writeFile(input, '{"version":1}'),
    writeFile(output, 'export const version = 1;'),
  ]);

  assert.equal(getCheck(await inspectProject(directory, { env: {} }), id).status, 'unverified');
  assert.equal((await markReady(directory, id)).status, 'ready');
  assert.equal(getCheck(await inspectProject(directory, { env: {} }), id).status, 'ready');

  await writeFile(input, '{"version":2}');
  assert.equal(getCheck(await inspectProject(directory, { env: {} }), id).status, 'stale');
  assert.equal((await markReady(directory, id)).status, 'ready');

  await writeFile(output, 'export const version = 2;');
  assert.equal(getCheck(await inspectProject(directory, { env: {} }), id).status, 'stale');
  await unlink(output);
  const missing = getCheck(await inspectProject(directory, { env: {} }), id);
  assert.equal(missing.status, 'missing');
  assert.match(missing.fix[0], /generat/i);
  assert.doesNotMatch(missing.fix[0], /^(?:npm|npx|pnpm|yarn|node|bun)\b/);
  assert.equal(missing.fix.at(-1), `branchready mark ${id}`);
  await assert.rejects(markReady(directory, id));

  await writeFile(output, 'export const version = 2;');
  await unlink(input);
  await assert.rejects(markReady(directory, id));
  await assert.rejects(markReady(directory, 'generated:unknown'));
});

test('shows configured generation commands in order without executing them', async (t) => {
  const directory = await temporaryDirectory(t);
  const id = 'generated:api-client';
  const input = join(directory, 'schema.json');
  const output = join(directory, 'client.js');
  const generator = join(directory, 'generate.mjs');
  const sentinel = join(directory, 'generation-ran');
  const command = `"${process.execPath}" "${generator}"`;
  const fix = [command, `branchready mark ${id}`];
  await Promise.all([
    writeJson(directory, '.branchready.json', {
      generated: { 'api-client': { inputs: ['schema.json'], outputs: ['client.js'], command } },
    }),
    writeFile(generator, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(new URL('./generation-ran', import.meta.url), 'ran');",
    ].join('\n')),
    writeFile(input, '{"version":1}'),
  ]);

  const missingOutput = getCheck(await inspectProject(directory, { env: {} }), id);
  assert.equal(missingOutput.status, 'missing');
  assert.deepEqual(missingOutput.fix, fix);
  await assert.rejects(access(sentinel), { code: 'ENOENT' });
  await assert.rejects(markReady(directory, id));
  await assert.rejects(access(sentinel), { code: 'ENOENT' });

  await writeFile(output, 'export const version = 1;');
  assert.equal((await markReady(directory, id)).fix, undefined);
  const ready = getCheck(await inspectProject(directory, { env: {} }), id);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.fix, undefined);
  await assert.rejects(access(sentinel), { code: 'ENOENT' });

  await writeFile(input, '{"version":2}');
  const stale = getCheck(await inspectProject(directory, { env: {} }), id);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.fix, fix);

  await unlink(input);
  const missingInput = getCheck(await inspectProject(directory, { env: {} }), id);
  assert.equal(missingInput.status, 'missing');
  assert.match(missingInput.fix[0], /schema\.json/);
  assert.deepEqual(missingInput.fix.slice(1), fix);
  await assert.rejects(access(sentinel), { code: 'ENOENT' });
});

test('applies dotenv and process precedence without exposing environment values', async (t) => {
  const directory = await temporaryDirectory(t);
  const fileSecret = 'file-test-credential';
  const localSecret = 'local-test-credential';
  const processSecret = 'process-test-credential';
  const required = ['LOCAL_FILLS', 'LOCAL_EMPTIES', 'PROCESS_FILLS', 'PROCESS_EMPTIES'];

  await Promise.all([
    writeJson(directory, '.branchready.json', { env: { files: ['.env', '.env.local'], required } }),
    writeFile(join(directory, '.env'), `LOCAL_FILLS=\nLOCAL_EMPTIES=${fileSecret}\n`),
    writeFile(join(directory, '.env.local'), [
      `LOCAL_FILLS=${localSecret}`,
      'LOCAL_EMPTIES=',
      'PROCESS_FILLS=',
      `PROCESS_EMPTIES=${localSecret}`,
      '',
    ].join('\n')),
  ]);

  const missing = await inspectProject(directory, { env: { PROCESS_FILLS: processSecret, PROCESS_EMPTIES: '' } });
  const check = getCheck(missing, 'environment');
  assert.equal(missing.ready, false);
  assert.equal(check.status, 'missing');
  assert.match(check.detail, /\bLOCAL_EMPTIES\b/);
  assert.match(check.detail, /\bPROCESS_EMPTIES\b/);
  assert.doesNotMatch(check.detail, /\b(?:LOCAL_FILLS|PROCESS_FILLS)\b/);
  assert.match(check.fix.find((step) => /\bLOCAL_EMPTIES\b/.test(step)), /\.env\.local\b/);
  assert.match(check.fix.find((step) => /\bPROCESS_EMPTIES\b/.test(step)), /process environment|shell|export/i);

  const ready = await inspectProject(directory, {
    env: { LOCAL_EMPTIES: processSecret, PROCESS_FILLS: processSecret, PROCESS_EMPTIES: processSecret },
  });
  assert.equal(ready.ready, true);
  assert.equal(getCheck(ready, 'environment').status, 'ready');
  assert.equal(getCheck(ready, 'environment').fix, undefined);
  for (const credential of [fileSecret, localSecret, processSecret]) {
    assert.ok(!JSON.stringify([missing, ready]).includes(credential));
  }
  await assert.rejects(markReady(directory, 'environment'));
  await assert.rejects(access(join(directory, '.branchready')), { code: 'ENOENT' });
});

test('uses .env.example to discover requirements and .env for local values by default', async (t) => {
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, '.env.example'), 'BRANCHREADY_EXAMPLE=example-placeholder\n');

  const missing = await inspectProject(directory, { env: {} });
  assert.equal(getCheck(missing, 'environment').status, 'missing');
  await writeFile(join(directory, '.env'), 'BRANCHREADY_EXAMPLE=active-value\n');
  const ready = await inspectProject(directory, { env: {} });
  assert.equal(ready.ready, true);
  assert.equal(getCheck(ready, 'environment').status, 'ready');
  await assert.rejects(access(join(directory, '.branchready')), { code: 'ENOENT' });
});
