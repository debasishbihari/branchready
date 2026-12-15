#!/usr/bin/env node

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { inspectProject, markReady } from './index.js';

const usage = `Usage
  branchready status [--directory PATH] [--json]
  branchready mark <id> [--directory PATH]

Use status to see which local setup checks need attention.
Run your setup step yourself, then use mark to record its success.`;

const statusLabels = {
  ready: 'Ready',
  stale: 'Stale',
  missing: 'Missing',
  unverified: 'Unverified',
};

function terminalText(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, character => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
}

function parseCommand(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        directory: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
  } catch {
    throw new Error('Check the command and options. Run branchready --help for usage.');
  }

  const { positionals, values } = parsed;
  const [command, id] = positionals;
  const validStatus = command === 'status' && positionals.length === 1;
  const validMark = command === 'mark' && positionals.length === 2 && id && !values.json;
  if ((!validStatus && !validMark) || values.directory === '') {
    throw new Error('Use status or mark <id>. Run branchready --help for usage.');
  }
  return { command, id, directory: resolve(values.directory ?? '.'), json: values.json };
}

async function main(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }

  const { command, id, directory, json } = parseCommand(args);
  if (command === 'mark') {
    const check = await markReady(directory, id);
    console.log(`${terminalText(check.label)} — ${terminalText(check.detail)}`);
    return 0;
  }

  const report = await inspectProject(directory);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(report.ready ? 'Local setup is ready.' : 'Local setup needs attention.');
    if (directory !== process.cwd() && report.checks.some(check => check.fix?.length)) {
      console.log(`Run the listed steps from ${terminalText(directory)}.`);
    }
    for (const check of report.checks) {
      const prefix = `  ${statusLabels[check.status].padEnd(10)} `;
      console.log(`${prefix}${terminalText(check.label)} — ${terminalText(check.detail)}`);
      for (const [index, step] of (check.fix ?? []).entries()) {
        console.log(`${' '.repeat(prefix.length)}${index + 1}. ${terminalText(step)}`);
      }
    }
  }
  return report.ready ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const reason = error instanceof Error ? error.message : 'Could not check local setup.';
  console.error(terminalText(reason));
  process.exitCode = 2;
}
