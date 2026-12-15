# BranchReady

After checking out a branch, run `branchready status` to see whether its npm dependencies, generated files, and required environment variables are ready. Checks that need attention list the steps you can run to fix them. Use `branchready mark` to record a successful dependency install or code generation.

## Install

BranchReady requires Node.js 22 or later. Run these commands from your project directory. [BranchReady on npm](https://www.npmjs.com/package/branchready/v/0.2.1)

```sh
npm install --save-dev --save-exact branchready@0.2.1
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

Install the published BranchReady 0.2.1 outside the demo checkout so both branches use the same CLI.

```sh
demo=$(mktemp -d)
mkdir "$demo/tools" "$demo/repo"
(cd "$demo/tools" && npm install --save-exact --ignore-scripts --no-audit --no-fund branchready@0.2.1)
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

## Release a new version

1. Update the version in `package.json` and the npm install commands in this README. Run `npm test`, then commit and push the changes.
2. Publish a GitHub release with the matching tag, such as `v0.2.2`. The **Publish to npm** workflow checks the tag, runs the tests, and publishes through npm Trusted Publishing. Stable releases use `latest`, and prereleases use `next`. [Create a GitHub release](https://github.com/debasishbihari/branchready/releases/new)
3. Check the workflow result and confirm the version appears on npm. [GitHub Actions](https://github.com/debasishbihari/branchready/actions) · [BranchReady on npm](https://www.npmjs.com/package/branchready)

When adding or recreating the trusted publisher, allow direct publishing for `debasishbihari/branchready` and `publish.yml`. The new connection expires unless its first publish succeeds within two days. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)
