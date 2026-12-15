# BranchReady

After checking out a branch, run `branchready status` to see whether its npm dependencies, generated files, and required environment variables are ready. Checks that need attention list the steps you can run to fix them. Use `branchready mark` to record a successful dependency install or code generation.

## Install

BranchReady requires Node.js 22 or later. Run these commands from your project directory. [BranchReady on npm](https://www.npmjs.com/package/branchready/v/0.2.4)

```sh
npm install --save-dev --save-exact branchready@0.2.4
npx branchready status
```

## Branch-switch demo

On `main`, the demo starts with a local dependency, a generated API client, and `API_URL` set. The `feature/maps` branch updates the dependency and API schema and adds `MAPS_API_KEY` to `.env.example`. Both branches use this `.branchready.json`.

```json
{
  "generated": {
    "api-client": {
      "inputs": ["schema.json"],
      "outputs": ["client.js"],
      "command": "node generate.mjs"
    }
  },
  "env": {
    "files": [".env.local"]
  }
}
```

<details>
<summary>Create the demo repo locally</summary>

Install the published BranchReady 0.2.4 outside the demo checkout so both branches use the same CLI.

```sh
demo=$(mktemp -d)
mkdir "$demo/tools" "$demo/repo"
(cd "$demo/tools" && npm install --save-exact --ignore-scripts --no-audit --no-fund branchready@0.2.4)
export PATH="$demo/tools/node_modules/.bin:$PATH"
cd "$demo/repo"
```

Save the sample configuration above as `.branchready.json` in the demo directory. Create both branches before installing dependencies and recording the baseline on `main`.

```sh
git init --initial-branch=main
git config user.name "BranchReady Demo"
git config user.email "branchready-demo@example.invalid"
git config commit.gpgSign false
git config core.hooksPath /dev/null
printf '%s\n' '/node_modules/' '/.branchready/' '/.env.local' '/client.js' > .gitignore

cat > generate.mjs <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('schema.json', 'utf8'));
writeFileSync('client.js', 'export const schemaVersion = ' + version + ';\n');
JS

for version in 1 2; do
  mkdir -p "fixtures/helper-v$version"
  printf '{"name":"demo-helper","version":"%s.0.0"}\n' "$version" > "fixtures/helper-v$version/package.json"
done

prepare_demo_version() {
  printf '{"name":"branchready-demo","version":"1.0.0","private":true,"devDependencies":{"demo-helper":"file:fixtures/helper-v%s"}}\n' "$1" > package.json
  printf '{"version":%s}\n' "$1" > schema.json
  npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund
}

printf '%s\n' 'API_URL=' > .env.example
prepare_demo_version 1
git add .
git commit -m "Add demo app"

git switch -c feature/maps
prepare_demo_version 2
printf '%s\n' 'MAPS_API_KEY=' >> .env.example
git add package.json package-lock.json schema.json .env.example
git commit -m "Add maps feature"
git switch main
```

</details>

### Start on main

Run the setup and mark each step after it succeeds. For this demo, `.env.local` starts with only `API_URL`.

```sh
unset MAPS_API_KEY
printf '%s\n' 'API_URL=http://localhost:3000' > .env.local
npm ci
branchready mark dependencies
node generate.mjs
branchready mark generated:api-client
branchready status
```

```text
Local setup is ready.
  Ready      npm dependencies — Matches the last recorded setup.
  Ready      Generated files (api-client) — Matches the last recorded setup.
  Ready      Environment variables — All required variables are set.
```

### Switch to feature/maps

```sh
git switch feature/maps
branchready status
```

```text
Local setup needs attention.
  Stale      npm dependencies — Changes since your last mark include package-lock.json, package.json dependency fields.
             1. npm ci
             2. branchready mark dependencies
  Stale      Generated files (api-client) — Changes since your last mark include schema.json.
             1. node generate.mjs
             2. branchready mark generated:api-client
  Missing    Environment variables — Missing or empty variables include MAPS_API_KEY.
             1. Set MAPS_API_KEY to a non-empty value in .env.local.
```

The check exits with code `1` and displays the steps for you to run.

### Apply the fixes manually

```sh
npm ci
branchready mark dependencies

node generate.mjs
branchready mark generated:api-client

printf '%s\n' 'MAPS_API_KEY=demo-only-key' >> .env.local
branchready status
```

```text
Local setup is ready.
  Ready      npm dependencies — Matches the last recorded setup.
  Ready      Generated files (api-client) — Matches the last recorded setup.
  Ready      Environment variables — All required variables are set.
```

The final check exits with code `0`.

## Commands

```text
branchready status [--directory PATH] [--json]
branchready mark <id> [--directory PATH]
```

Both commands use the current directory as the project root unless you pass `--directory`. `status` is read-only. It returns `0` when ready, `1` when a check needs attention, and `2` for invalid usage or a tool error. Pass `--json` to read the status from another tool. Stale and missing checks include a `fix` array with their ordered manual steps. Run the steps from the selected project directory.

`mark` records a baseline for one check after your own setup command succeeds. It writes that baseline under `.branchready/`. Add `/.branchready/` to your project's `.gitignore` to keep baselines local to each checkout.

## Checks

Put `.branchready.json` in the project root to configure checks. The file is optional.

| Check ID | What BranchReady checks |
| --- | --- |
| `dependencies` | Enabled by default when `package.json` exists. Checks that the npm lockfile and required top-level packages are present. Tracks changes in dependency declarations, installed package manifests, and npm lockfiles. Set `"dependencies": false` to disable it. |
| `generated:<name>` | Each entry under `generated` lists `inputs` and `outputs` relative to the project root. BranchReady checks that the files are present and compares their SHA-256 hashes with the recorded baseline. An optional `command` string displays your exact generator command in the fix steps. Entries without `command` receive general guidance. |
| `environment` | Uses `env.required` for the key list, or reads the keys from `.env.example` when available. It reads `env.files` in order, defaulting to `[".env"]`. Later files take precedence, and the running process environment takes precedence over every file. The report lists missing or empty keys by name. This check reflects the current environment without a baseline. |

Checks that use baselines require a manual `mark` even when all their files already exist. A check reports `missing` for required files or values that are absent, `unverified` when a baseline is needed, `stale` when its fingerprint changes, and `ready` when its requirements are met.

## Fix steps

- For dependencies, follow `npm ci` with `branchready mark dependencies`. If the lockfile is missing or out of sync with `package.json`, the install step is `npm install`.
- For generated files, restore any missing inputs, run your generator, then mark the check after it succeeds. Configure `command` as a single line of text to have BranchReady display the exact command for you to run.
- For required environment variables, the fix names the key and where to set it. It points to the last configured env file, which defaults to `.env`. If a process variable overrides those files with an empty value, or if the file list is empty, the fix points to the process environment.

## Trusted Publishing

npm lists `debasishbihari/branchready` and `publish.yml` as a **Valid** trusted publisher with direct publish permission. Release `0.2.2` was the first successful publish through this connection. [npm settings](https://www.npmjs.com/package/branchready/access) · [0.2.2 publish run](https://github.com/debasishbihari/branchready/actions/runs/49518387111)

The publish job runs on a GitHub-hosted runner with Node.js 24 and `id-token: write`. npm authenticates the workflow through OpenID Connect and attaches a signed provenance statement. [Publish workflow](.github/workflows/publish.yml) · [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

If the connection is recreated, register `publish.yml` with direct publish permission. A new connection expires unless its first publish succeeds within two days. [npm publisher configuration expiry](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)

## Release a new version

1. Update the version in `package.json` and the version in the README install examples. Run `npm test`, commit and push to `main`, and wait for **Tests** to pass on that commit on Node.js 22 and 24. [GitHub Actions](https://github.com/debasishbihari/branchready/actions)
2. Publish a GitHub release from the tested commit with a tag that matches `package.json`, such as `v0.2.5` for version `0.2.5`. Publishing the release triggers **Publish to npm**. The workflow checks the tag, runs the tests again, and publishes stable releases to `latest` and prereleases to `next`. [Create a GitHub release](https://github.com/debasishbihari/branchready/releases/new)
3. Wait for **Verify npm release** to pass. It starts after the publish job succeeds and retries the exact-version install from npm in a clean temporary project for up to 15 minutes. It checks the installed version, runs `npm audit signatures`, then runs `branchready mark dependencies` and `branchready status` to verify the CLI.

In the 0.2.4 run, the clean install succeeded, the CLI reported **ready**, and npm verified one registry signature and one provenance attestation. [Successful 0.2.4 GitHub Actions run](https://github.com/debasishbihari/branchready/actions/runs/49524686121)

## Verify an npm release

Use a fresh project and install the exact release from the public npm registry. Substitute the version you are verifying for `0.2.4`.

```sh
verify_dir=$(mktemp -d)
cd "$verify_dir"
npm init -y
npm install --save-dev --save-exact --registry=https://registry.npmjs.org branchready@0.2.4
node -p "require('./node_modules/branchready/package.json').version"
./node_modules/.bin/branchready mark dependencies
./node_modules/.bin/branchready status
npm audit signatures --registry=https://registry.npmjs.org
```

The version command should print the version you installed, and `branchready status` should report `Local setup is ready.` In this fresh project, `npm audit signatures` should report one verified registry signature and one verified attestation. [npm provenance verification](https://docs.npmjs.com/viewing-package-provenance/)

To inspect the release's source, open the provenance details on its npm version page and check that the source commit and build run match the GitHub release. [BranchReady 0.2.4 on npm](https://www.npmjs.com/package/branchready/v/0.2.4) · [GitHub releases](https://github.com/debasishbihari/branchready/releases)
