#!/usr/bin/env node
// ============================================================================
// IDEMPOTENT CLOUDFLARE D1 PROVISIONING & MIGRATION HELPER (ZERO DEPS)
// Uses authenticated Wrangler CLI (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).
// Never invents database IDs, never logs secrets, never overwrites existing DBs.
//
// Usage:
//   node worker/scripts/provision-d1.mjs --env staging
//   node worker/scripts/provision-d1.mjs --env production
//   node worker/scripts/provision-d1.mjs --env staging --migrate-only
// ============================================================================

import { execFileSync } from 'node:child_process';
import path from 'node:path';

const WRANGLER_PKG = 'wrangler@4.177.0';
const CONFIG_PATH = 'worker/wrangler.toml';

const ENV_TARGETS = {
  staging: {
    databaseName: 'ima-msn-quiz-db-staging',
    wranglerEnvFlag: ['--env', 'staging'],
    bindingSection: '[[env.staging.d1_databases]]',
  },
  production: {
    databaseName: 'ima-msn-quiz-db',
    wranglerEnvFlag: [],
    bindingSection: '[[d1_databases]]',
  },
};

function parseArgs(argv) {
  let env = 'staging';
  let migrateOnly = false;
  let verifyOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--env' && argv[i + 1]) {
      env = String(argv[i + 1]).trim().toLowerCase();
      i += 1;
    } else if (argv[i] === '--migrate-only') {
      migrateOnly = true;
    } else if (argv[i] === '--verify-only') {
      verifyOnly = true;
    }
  }
  if (!ENV_TARGETS[env]) {
    throw new Error(`Unsupported --env "${env}". Use "staging" or "production".`);
  }
  return { env, migrateOnly, verifyOnly, target: ENV_TARGETS[env] };
}

function assertCloudflareCredentials() {
  if (!process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    throw new Error('Missing CLOUDFLARE_API_TOKEN environment variable.');
  }
  if (!process.env.CLOUDFLARE_ACCOUNT_ID?.trim()) {
    throw new Error('Missing CLOUDFLARE_ACCOUNT_ID environment variable.');
  }
}

function runWrangler(args, capture = false) {
  return execFileSync('npx', ['--yes', WRANGLER_PKG, ...args], {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function findExistingDatabase(databaseName) {
  const raw = runWrangler(['d1', 'list', '--json'], true);
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : [];
  return rows.find((row) => row && row.name === databaseName) ?? null;
}

function ensureDatabase(databaseName, migrateOnly, verifyOnly) {
  const existing = findExistingDatabase(databaseName);
  if (existing?.uuid) {
    console.log(`Found existing D1 database "${databaseName}" (id=${existing.uuid}).`);
    return existing.uuid;
  }
  if (migrateOnly || verifyOnly) {
    throw new Error(
      `D1 database "${databaseName}" does not exist yet. Run without --migrate-only/--verify-only first.`
    );
  }
  console.log(`Creating D1 database "${databaseName}"...`);
  runWrangler(['d1', 'create', databaseName]);
  const created = findExistingDatabase(databaseName);
  if (!created?.uuid) {
    throw new Error(`Could not confirm UUID for newly created D1 database "${databaseName}".`);
  }
  console.log(`Created D1 database "${databaseName}" (id=${created.uuid}).`);
  return created.uuid;
}

function main() {
  const { env, migrateOnly, verifyOnly, target } = parseArgs(process.argv.slice(2));
  assertCloudflareCredentials();

  const uuid = ensureDatabase(target.databaseName, migrateOnly, verifyOnly);

  if (!verifyOnly) {
    console.log(`Applying migrations to "${target.databaseName}" (${env})...`);
    runWrangler([
      'd1',
      'migrations',
      'apply',
      target.databaseName,
      '--remote',
      '--config',
      CONFIG_PATH,
      ...target.wranglerEnvFlag,
    ]);
  }

  console.log(`Running non-destructive schema verification on "${target.databaseName}"...`);
  runWrangler([
    'd1',
    'execute',
    target.databaseName,
    '--remote',
    '--file',
    path.join('worker', 'migrations', 'verify_schema.sql'),
    '--config',
    CONFIG_PATH,
    ...target.wranglerEnvFlag,
  ]);

  console.log('');
  console.log('Add/confirm this binding in worker/wrangler.toml before enabling D1_MIGRATIONS_ENABLED:');
  console.log(target.bindingSection);
  console.log('binding = "QUIZ_DB"');
  console.log(`database_name = "${target.databaseName}"`);
  console.log(`database_id = "${uuid}"`);
  console.log('migrations_dir = "migrations"');
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectExecution) {
  try {
    main();
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
