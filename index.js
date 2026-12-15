import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { parseEnv } from 'node:util';

const configName = '.branchready.json';
const stateDirectory = '.branchready';
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const npmName = /^(?:@[a-z0-9_~-][a-z0-9_.~-]*\/)?[a-z0-9_~-][a-z0-9_.~-]*$/i;
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const installFields = [...dependencyFields, 'cpu', 'os', 'overrides', 'peerDependenciesMeta', 'workspaces'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readOptional(directory, path) {
  const absolute = join(directory, path);
  try {
    if (!(await stat(absolute)).isFile()) throw new Error('Expected a file.');
    return await readFile(absolute);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error(`Could not read ${path}.`, { cause: error });
  }
}

function parseObject(contents, path) {
  try {
    const value = JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''));
    if (isRecord(value)) return value;
  } catch {
    // Report the filename without including potentially sensitive file content.
  }
  throw new Error(`${path} must contain a JSON object.`);
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertFields(value, allowed, label) {
  if (!isRecord(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error(`${label} must be an object whose fields come from ${allowed.join(', ')}.`);
  }
}

function fileList(value, label, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${label} must list project-relative files.`);
  }
  return value.map(path => {
    if (typeof path !== 'string' || !path.trim() || /[\\\0]/.test(path) || isAbsolute(path) ||
        win32.isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.split('/').includes('..') ||
        posix.normalize(path) === '.' || path.endsWith('/')) {
      throw new Error(`${label} must list project-relative files using slash separators.`);
    }
    return posix.normalize(path);
  });
}

async function loadConfig(directory) {
  if (!(await isDirectory(directory))) throw new Error('Choose an existing project directory.');
  const contents = await readOptional(directory, configName);
  const raw = contents === undefined ? {} : parseObject(contents, configName);
  assertFields(raw, ['dependencies', 'generated', 'env'], configName);
  if (raw.dependencies !== undefined && typeof raw.dependencies !== 'boolean') {
    throw new Error('The dependencies option must be true or false.');
  }

  const generated = new Map();
  const recipes = raw.generated === undefined ? {} : raw.generated;
  if (!isRecord(recipes)) throw new Error('The generated option must be an object of named checks.');
  for (const [name, recipe] of Object.entries(recipes)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error('Generated check names must start with a lowercase letter and use only lowercase letters, numbers, and hyphens.');
    }
    assertFields(recipe, ['inputs', 'outputs', 'command'], `The ${name} check`);
    if (recipe.command !== undefined && (typeof recipe.command !== 'string' ||
        !recipe.command.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(recipe.command))) {
      throw new Error(`The command for ${name} must be a non-empty, single-line string.`);
    }
    generated.set(`generated:${name}`, {
      label: `Generated files (${name})`,
      inputs: fileList(recipe.inputs, `Inputs for ${name}`),
      outputs: fileList(recipe.outputs, `Outputs for ${name}`),
      command: recipe.command,
    });
  }

  const env = raw.env === undefined ? {} : raw.env;
  assertFields(env, ['files', 'required'], 'The env option');
  if (env.required !== undefined && (!Array.isArray(env.required) ||
      env.required.some(key => typeof key !== 'string' || !envName.test(key)))) {
    throw new Error('The required option must list environment variable names.');
  }
  const files = fileList(env.files === undefined ? ['.env'] : env.files, 'Environment files', true);
  return { dependencies: raw.dependencies ?? true, generated, env: { files, required: env.required } };
}

function digest(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

function stableJson(value) {
  return JSON.stringify(value, (_, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

function recordedDeclarations(manifest) {
  const declarations = Object.fromEntries(dependencyFields.map(key => [key, manifest[key] ?? {}]));
  // npm keeps overlapping entries under optionalDependencies in the lockfile's root record.
  declarations.dependencies = Object.fromEntries(Object.entries(declarations.dependencies)
    .filter(([name]) => !Object.hasOwn(declarations.optionalDependencies, name)));
  return stableJson(declarations);
}

async function dependencyFiles(directory) {
  const label = 'npm dependencies';
  const reinstall = ['npm ci', 'branchready mark dependencies'];
  const updateLockfile = ['npm install', 'branchready mark dependencies'];
  const manifestContents = await readOptional(directory, 'package.json');
  if (manifestContents === undefined) return undefined;
  const manifest = parseObject(manifestContents, 'package.json');
  const lockContents = await readOptional(directory, 'package-lock.json');
  const lock = lockContents === undefined ? {} : parseObject(lockContents, 'package-lock.json');
  const needsInstall = [...dependencyFields, 'workspaces'].some(key => Object.keys(manifest[key] ?? {}).length > 0) ||
    Object.keys(lock.dependencies ?? {}).length > 0 ||
    Object.keys(lock.packages ?? {}).some(path => /(^|\/)node_modules\//.test(path));

  if (!needsInstall) return { label, ready: 'No npm dependencies to install.' };
  if (lockContents === undefined) {
    return { label, problem: { status: 'missing', detail: 'package-lock.json is missing.' }, fix: updateLockfile };
  }
  const lockedRoot = lock.packages?.[''];
  if (isRecord(lockedRoot) && recordedDeclarations(manifest) !== recordedDeclarations(lockedRoot)) {
    return {
      label, problem: { status: 'stale', detail: 'package-lock.json is out of sync with package.json.' },
      fix: updateLockfile,
    };
  }
  if (!(await isDirectory(join(directory, 'node_modules')))) {
    return { label, problem: { status: 'missing', detail: 'node_modules is missing.' }, fix: reinstall };
  }

  const required = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter(name => !Object.hasOwn(manifest.optionalDependencies ?? {}, name)).sort();
  if (required.some(name => !npmName.test(name))) {
    throw new Error('package.json contains an invalid dependency name.');
  }
  const installed = await fingerprints(directory, required.map(name => `node_modules/${name}/package.json`));
  const missing = required.filter(name => installed[`node_modules/${name}/package.json`] === null);
  if (missing.length) {
    return {
      label, problem: { status: 'missing', detail: `Missing installed packages include ${missing.join(', ')}.` },
      fix: reinstall,
    };
  }

  const manifestInputs = Object.fromEntries(installFields.map(key => [key, manifest[key]]));
  const installedLock = await readOptional(directory, 'node_modules/.package-lock.json');
  return {
    label,
    fix: reinstall,
    inputs: {
      'package.json dependency fields': digest(stableJson(manifestInputs)),
      'package-lock.json': digest(lockContents),
    },
    outputs: {
      ...installed,
      'node_modules/.package-lock.json': installedLock === undefined ? null : digest(installedLock),
    },
  };
}

async function fingerprints(directory, paths) {
  const entries = [];
  for (const path of new Set(paths)) {
    const contents = await readOptional(directory, path);
    entries.push([path, contents === undefined ? null : digest(contents)]);
  }
  return Object.fromEntries(entries);
}

async function setupFiles(directory, config, id) {
  if (id === 'dependencies' && config.dependencies) return dependencyFiles(directory);
  const recipe = config.generated.get(id);
  if (!recipe) return undefined;

  const { label } = recipe;
  const inputs = await fingerprints(directory, recipe.inputs);
  const outputs = await fingerprints(directory, recipe.outputs);
  const missingInputs = Object.keys(inputs).filter(path => inputs[path] === null);
  const missingOutputs = Object.keys(outputs).filter(path => outputs[path] === null);
  const fix = [
    ...missingInputs.map(path => `Restore the required input ${path}.`),
    recipe.command ?? `Run the ${id.slice('generated:'.length)} generator. Set its command in .branchready.json to show it here.`,
    `branchready mark ${id}`,
  ];
  const missing = [...new Set([...missingInputs, ...missingOutputs])];
  if (missing.length) {
    return { label, problem: { status: 'missing', detail: `Missing files include ${missing.join(', ')}.` }, fix };
  }
  return { label, inputs, outputs, fix };
}

function statePath(id) {
  return join(stateDirectory, `${id.replace(':', '-')}.json`);
}

function changedFiles(before, after) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter(path => !Object.hasOwn(before, path) || !Object.hasOwn(after, path) ||
    before[path] !== after[path]).sort();
}

async function setupStatus(directory, id, files) {
  const check = { id, label: files.label };
  if (files.problem) return { ...check, ...files.problem, fix: files.fix };
  if (files.ready) return { ...check, status: 'ready', detail: files.ready };

  const path = statePath(id);
  const contents = await readOptional(directory, path);
  const baseline = contents === undefined ? {} : parseObject(contents, path);
  if (baseline.version !== 1 || !isRecord(baseline.inputs) || !isRecord(baseline.outputs)) {
    return { ...check, status: 'unverified', detail: `After completing setup, run branchready mark ${id}.` };
  }

  const changed = [...new Set([
    ...changedFiles(baseline.inputs, files.inputs), ...changedFiles(baseline.outputs, files.outputs),
  ])];
  if (changed.length) {
    return {
      ...check, status: 'stale',
      detail: `Changes since your last mark include ${changed.join(', ')}.`,
      fix: files.fix,
    };
  }
  return { ...check, status: 'ready', detail: 'Matches the last recorded setup.' };
}

async function readEnv(directory, path) {
  const contents = await readOptional(directory, path);
  if (contents === undefined) return {};
  try {
    return parseEnv(contents.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Could not parse ${path}.`, { cause: error });
  }
}

async function environmentStatus(directory, options, env) {
  const required = options.required ?? Object.keys(await readEnv(directory, '.env.example'));
  const check = { id: 'environment', label: 'Environment variables' };
  if (!required.length) return { ...check, status: 'ready', detail: 'No required variables configured.' };

  const values = Object.create(null);
  for (const path of options.files) Object.assign(values, await readEnv(directory, path));

  const missing = [...new Set(required)].sort().filter(key => {
    const active = Object.hasOwn(env, key) ? env[key] : undefined;
    return !(active ?? values[key]);
  });
  if (missing.length) {
    const file = options.files.at(-1);
    const fix = missing.map(key => {
      if (!file || (Object.hasOwn(env, key) && env[key] === '')) {
        return `Set ${key} to a non-empty value in the process environment.`;
      }
      return `Set ${key} to a non-empty value in ${file}.`;
    });
    return { ...check, status: 'missing', detail: `Missing or empty variables include ${missing.join(', ')}.`, fix };
  }
  return { ...check, status: 'ready', detail: 'All required variables are set.' };
}

export async function inspectProject(directory = process.cwd(), { env = process.env } = {}) {
  const root = resolve(directory);
  const config = await loadConfig(root);
  const checks = [];
  for (const id of ['dependencies', ...config.generated.keys()]) {
    const files = await setupFiles(root, config, id);
    if (files) checks.push(await setupStatus(root, id, files));
  }
  checks.push(await environmentStatus(root, config.env, env));
  return { ready: checks.every(check => check.status === 'ready'), checks };
}

export async function markReady(directory, id) {
  const root = resolve(directory);
  const config = await loadConfig(root);
  const files = await setupFiles(root, config, id);
  if (!files) throw new Error('Choose dependencies or a configured generated check to mark.');
  if (files.problem) throw new Error(files.problem.detail);
  if (files.ready) return { id, label: files.label, status: 'ready', detail: files.ready };

  const state = { version: 1, inputs: files.inputs, outputs: files.outputs };
  const target = join(root, statePath(id));
  const temporary = join(root, stateDirectory, `${randomUUID()}.tmp`);
  await mkdir(join(root, stateDirectory), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return { id, label: files.label, status: 'ready', detail: 'Recorded the current setup.' };
}
