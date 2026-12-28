#!/usr/bin/env node
// ============================================================================
// AUTHORITATIVE CLOUDFLARE D1 PROVISIONING, EPHEMERAL CONFIG, MIGRATION &
// REMOTE VERIFICATION ENGINE (ZERO EXTERNAL DEPENDENCIES)
//
// Solves the commented-binding problem cleanly WITHOUT hardcoding fake IDs or
// overwriting worker/wrangler.toml:
//   1. Discovers (or creates, when allowed) the target D1 database via Wrangler.
//   2. Validates the real UUID returned by Cloudflare.
//   3. Generates an ephemeral Wrangler TOML config (0o600 in temp dir) with
//      QUIZ_DB attached to the real UUID and absolute main/migrations_dir paths.
//   4. Runs `wrangler d1 migrations apply --remote` using that ephemeral config.
//   5. Executes remote verification checks (tables, indexes, zero PII columns,
//      foreign keys, d1_migrations history) via `wrangler d1 execute --json`.
//   6. Optionally deploys the Worker using the exact same ephemeral config.
//   7. Deletes the temporary config file cleanly in `finally`.
//
// Never invents IDs, never logs secrets, never deletes/drops/resets databases.
// ============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WRANGLER_PKG = 'wrangler@4.177.0';
export const BASE_CONFIG_PATH = path.resolve('worker/wrangler.toml');
export const MIGRATIONS_DIR = path.resolve('worker/migrations');
export const WORKER_MAIN_PATH = path.resolve('worker/src/index.ts');

export const REQUIRED_D1_TABLES = [
  'quiz_enrollments',
  'quiz_sessions',
  'session_participants',
  'quiz_attempts',
  'quiz_responses',
  'quiz_results',
];

export const REQUIRED_D1_INDEXES = [
  'idx_enrollments_user_status',
  'idx_enrollments_quiz_status',
  'idx_sessions_quiz_status',
  'idx_session_participants_user',
  'idx_session_participants_role',
  'idx_attempts_quiz_status',
  'idx_attempts_user',
  'idx_responses_attempt_question',
  'idx_responses_quiz_question',
  'idx_responses_session_user',
  'idx_responses_idempotency',
  'idx_results_leaderboard',
  'idx_results_approval_rank',
];

export const FORBIDDEN_D1_PII_COLUMNS = [
  'email',
  'mobile',
  'phone',
  'password',
  'full_name',
  'fullname',
  'college',
];

export const EXPECTED_MIGRATIONS = ['0001_initial_quiz_db.sql'];

// Verified directly against `npx --yes wrangler@4.177.0 d1 create --help`.
// Note: Regional placement hints optimize proximity; they do NOT guarantee
// country- or city-specific physical data residency (e.g., Mumbai / India).
export const DEFAULT_D1_LOCATION = 'apac';
export const SUPPORTED_D1_LOCATIONS = ['weur', 'eeur', 'apac', 'oc', 'wnam', 'enam'];

export const ENV_TARGETS = {
  staging: {
    databaseName: 'ima-msn-quiz-db-staging',
    workerName: 'ima-msn-quiz-api-staging',
    varsSection: 'env.staging.vars',
    defaultQuizDbMode: 'd1',
  },
  production: {
    databaseName: 'ima-msn-quiz-db',
    workerName: 'ima-msn-quiz-api',
    varsSection: 'vars',
    defaultQuizDbMode: 'firestore',
  },
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateLocation(location) {
  const clean = String(location ?? '').trim().toLowerCase();
  if (!SUPPORTED_D1_LOCATIONS.includes(clean)) {
    throw new Error(
      `Unsupported Cloudflare D1 placement hint "${clean || '<empty>'}". Supported values for ${WRANGLER_PKG}: ${SUPPORTED_D1_LOCATIONS.join(', ')}.`
    );
  }
  return clean;
}

export function validateUuid(uuid) {
  const clean = String(uuid ?? '').trim();
  if (!UUID_REGEX.test(clean)) {
    throw new Error(`Invalid Cloudflare D1 database UUID returned: "${clean || '<empty>'}"`);
  }
  return clean;
}

export function parseTomlSectionVars(tomlText, sectionHeader) {
  const lines = String(tomlText ?? '').split(/\r?\n/);
  const target = `[${sectionHeader}]`;
  let inSection = false;
  const vars = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inSection = line === target;
      continue;
    }
    if (!inSection) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (/^[A-Z0-9_]+$/.test(key)) {
      vars[key] = value;
    }
  }
  return vars;
}

export function hasRealProductionD1Binding(tomlText) {
  const lines = String(tomlText ?? '').split(/\r?\n/);
  let inProdD1 = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inProdD1 = line === '[[d1_databases]]';
      continue;
    }
    if (inProdD1 && line.startsWith('database_id')) {
      const match = /database_id\s*=\s*"([^"]+)"/.exec(line);
      if (match && UUID_REGEX.test(match[1].trim())) {
        return true;
      }
    }
  }
  return false;
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function generateEphemeralWranglerConfig(options) {
  const {
    env,
    databaseId,
    baseTomlText,
    mainPath = WORKER_MAIN_PATH,
    migrationsDir = MIGRATIONS_DIR,
  } = options;

  const target = ENV_TARGETS[env];
  if (!target) {
    throw new Error(`Unsupported environment "${env}". Use "staging" or "production".`);
  }
  const validUuid = validateUuid(databaseId);

  const compatMatch = /compatibility_date\s*=\s*"([^"]+)"/.exec(baseTomlText);
  const compatibilityDate = compatMatch ? compatMatch[1] : '2025-03-01';

  const parsedVars = parseTomlSectionVars(baseTomlText, target.varsSection);
  const mergedVars = {
    ...parsedVars,
    QUIZ_DB_MODE: env === 'staging' ? 'd1' : (parsedVars.QUIZ_DB_MODE ?? target.defaultQuizDbMode),
  };

  const varLines = Object.entries(mergedVars).map(
    ([k, v]) => `${k} = "${escapeTomlString(v)}"`
  );

  return [
    '# Ephemeral Wrangler config generated at runtime — DO NOT COMMIT',
    `name = "${escapeTomlString(target.workerName)}"`,
    `main = "${escapeTomlString(mainPath)}"`,
    `compatibility_date = "${escapeTomlString(compatibilityDate)}"`,
    'workers_dev = true',
    '',
    '[vars]',
    ...varLines,
    '',
    '[[d1_databases]]',
    'binding = "QUIZ_DB"',
    `database_name = "${escapeTomlString(target.databaseName)}"`,
    `database_id = "${escapeTomlString(validUuid)}"`,
    `migrations_dir = "${escapeTomlString(migrationsDir)}"`,
    '',
  ].join('\n');
}

export function parseArgs(argv, envVars = process.env) {
  let env = 'staging';
  let operation = 'provision-and-deploy';
  let deployWorker = false;
  let allowProduction = false;
  let summaryFile = '';
  let location =
    envVars && envVars.D1_LOCATION !== undefined && String(envVars.D1_LOCATION).trim() !== ''
      ? String(envVars.D1_LOCATION)
      : DEFAULT_D1_LOCATION;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--env' && argv[i + 1]) {
      env = String(argv[i + 1]).trim().toLowerCase();
      i += 1;
    } else if (arg === '--operation' && argv[i + 1]) {
      operation = String(argv[i + 1]).trim().toLowerCase();
      i += 1;
    } else if (arg === '--location') {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
        throw new Error(
          `Flag --location requires a value (${SUPPORTED_D1_LOCATIONS.join(', ')}).`
        );
      }
      location = String(argv[i + 1]);
      i += 1;
    } else if (arg === '--migrate-only') {
      operation = 'migrate-and-verify';
    } else if (arg === '--verify-only') {
      operation = 'verify-only';
    } else if (arg === '--deploy-worker') {
      deployWorker = true;
    } else if (arg === '--allow-production') {
      allowProduction = true;
    } else if (arg === '--summary-file' && argv[i + 1]) {
      summaryFile = String(argv[i + 1]).trim();
      i += 1;
    }
  }

  if (!ENV_TARGETS[env]) {
    throw new Error(`Unsupported --env "${env}". Use "staging" or "production".`);
  }
  const allowedOps = ['provision-and-deploy', 'migrate-and-verify', 'verify-only'];
  if (!allowedOps.includes(operation)) {
    throw new Error(`Unsupported --operation "${operation}". Use: ${allowedOps.join(', ')}`);
  }
  const validatedLocation = validateLocation(location);
  if (env === 'production' && !allowProduction) {
    throw new Error(
      'Refusing to run against production without explicit --allow-production confirmation flag.'
    );
  }

  return {
    env,
    operation,
    location: validatedLocation,
    deployWorker: deployWorker || operation === 'provision-and-deploy',
    allowProduction,
    summaryFile,
    target: ENV_TARGETS[env],
  };
}

function assertCloudflareCredentials() {
  if (!process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    throw new Error(
      'Missing CLOUDFLARE_API_TOKEN secret. Add it under GitHub Settings → Secrets and variables → Actions (or Environment: staging).'
    );
  }
  if (!process.env.CLOUDFLARE_ACCOUNT_ID?.trim()) {
    throw new Error(
      'Missing CLOUDFLARE_ACCOUNT_ID secret. Add it under GitHub Settings → Secrets and variables → Actions (or Environment: staging).'
    );
  }
}

function runWrangler(args, capture = false) {
  return execFileSync('npx', ['--yes', WRANGLER_PKG, ...args], {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function findExistingDatabase(databaseName, execFn = runWrangler) {
  const raw = execFn(['d1', 'list', '--json'], true);
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : [];
  return rows.find((row) => row && row.name === databaseName) ?? null;
}

export function ensureDatabase(databaseName, allowCreate, options = {}) {
  const location = validateLocation(options.location ?? DEFAULT_D1_LOCATION);
  const execFn = options.runWranglerFn ?? runWrangler;
  const logFn = options.logFn ?? console.log;

  const existing = findExistingDatabase(databaseName, execFn);
  if (existing?.uuid) {
    logFn(
      `Existing D1 database "${databaseName}" found. Placement hint "${location}" was not applied because existing databases cannot be moved in place.`
    );
    return {
      uuid: validateUuid(existing.uuid),
      created: false,
      requestedLocation: location,
      placementApplied: false,
    };
  }
  if (!allowCreate) {
    throw new Error(
      `D1 database "${databaseName}" does not exist yet. Run operation "provision-and-deploy" first.`
    );
  }
  logFn(
    `Creating Cloudflare D1 database "${databaseName}" with placement hint "${location}" (regional hint only; does not guarantee city/country residency)...`
  );
  try {
    execFn(['d1', 'create', databaseName, '--location', location], false);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to create Cloudflare D1 database "${databaseName}" with placement hint "${location}". Refusing to fall back to automatic placement. Details: ${detail}`
    );
  }
  const created = findExistingDatabase(databaseName, execFn);
  if (!created?.uuid) {
    throw new Error(`Could not confirm UUID for newly created D1 database "${databaseName}".`);
  }
  return {
    uuid: validateUuid(created.uuid),
    created: true,
    requestedLocation: location,
    placementApplied: true,
  };
}

function queryRemoteJson(databaseName, configPath, sql) {
  const raw = runWrangler(
    ['d1', 'execute', databaseName, '--remote', '--config', configPath, '--json', '--command', sql],
    true
  );
  const parsed = JSON.parse(raw);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (first?.success === false) {
    throw new Error(`Remote D1 query failed: ${first.error || 'unknown error'}`);
  }
  return Array.isArray(first?.results) ? first.results : [];
}

function verifyRemoteSchema(databaseName, configPath) {
  const schemaObjects = queryRemoteJson(
    databaseName,
    configPath,
    "SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY type, tbl_name, name;"
  );

  const presentTables = new Set(
    schemaObjects.filter((r) => r.type === 'table').map((r) => String(r.name))
  );
  const presentIndexes = new Set(
    schemaObjects.filter((r) => r.type === 'index').map((r) => String(r.name))
  );

  const missingTables = REQUIRED_D1_TABLES.filter((t) => !presentTables.has(t));
  const missingIndexes = REQUIRED_D1_INDEXES.filter((i) => !presentIndexes.has(i));

  const piiViolations = [];
  const foreignKeyCounts = {};
  for (const table of REQUIRED_D1_TABLES) {
    if (!presentTables.has(table)) continue;
    const cols = queryRemoteJson(databaseName, configPath, `PRAGMA table_info(${table});`);
    for (const col of cols) {
      const colName = String(col.name ?? '').toLowerCase();
      if (FORBIDDEN_D1_PII_COLUMNS.includes(colName)) {
        piiViolations.push(`${table}.${colName}`);
      }
    }
    const fks = queryRemoteJson(databaseName, configPath, `PRAGMA foreign_key_list(${table});`);
    foreignKeyCounts[table] = fks.length;
  }

  let appliedMigrations = [];
  let missingMigrations = [...EXPECTED_MIGRATIONS];
  if (presentTables.has('d1_migrations')) {
    const migRows = queryRemoteJson(
      databaseName,
      configPath,
      'SELECT name FROM d1_migrations ORDER BY id ASC;'
    );
    appliedMigrations = migRows.map((r) => String(r.name));
    missingMigrations = EXPECTED_MIGRATIONS.filter((m) => !appliedMigrations.includes(m));
  }

  const ok =
    missingTables.length === 0 &&
    missingIndexes.length === 0 &&
    piiViolations.length === 0 &&
    missingMigrations.length === 0;

  return {
    ok,
    tableCount: presentTables.size,
    missingTables,
    missingIndexes,
    piiViolations,
    foreignKeyCounts,
    appliedMigrations,
    missingMigrations,
  };
}

function writeSummaryFile(filePath, summary) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(path.resolve(filePath), JSON.stringify(summary, null, 2), { mode: 0o600 });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  assertCloudflareCredentials();

  const baseTomlText = fs.readFileSync(BASE_CONFIG_PATH, 'utf8');
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }
  if (!fs.existsSync(WORKER_MAIN_PATH)) {
    throw new Error(`Worker entry point not found: ${WORKER_MAIN_PATH}`);
  }

  const summary = {
    environment: args.env,
    operation: args.operation,
    databaseName: args.target.databaseName,
    workerName: args.target.workerName,
    requestedLocation: args.location,
    placementApplied: false,
    databaseId: null,
    databaseCreated: false,
    migrationStatus: 'skipped',
    schemaVerification: null,
    deployStatus: 'skipped',
    timestamp: new Date().toISOString(),
  };

  console.log(
    `Provisioning plan: env=${args.env} operation=${args.operation} database=${args.target.databaseName} requestedLocation=${args.location}`
  );
  const allowCreate = args.operation === 'provision-and-deploy';
  const dbInfo = ensureDatabase(args.target.databaseName, allowCreate, {
    location: args.location,
  });
  summary.databaseId = dbInfo.uuid;
  summary.databaseCreated = dbInfo.created;
  summary.placementApplied = dbInfo.placementApplied;
  console.log(
    `Database "${args.target.databaseName}" ${dbInfo.created ? 'created' : 'reused'} (id=${dbInfo.uuid}, requestedLocation=${dbInfo.requestedLocation}, placementApplied=${dbInfo.placementApplied}).`
  );

  const ephemeralToml = generateEphemeralWranglerConfig({
    env: args.env,
    databaseId: dbInfo.uuid,
    baseTomlText,
  });

  const tmpDir = process.env.RUNNER_TEMP || os.tmpdir();
  const ephemeralConfigPath = path.join(
    tmpDir,
    `wrangler-d1-${args.env}-${process.pid}-${Date.now()}.toml`
  );

  try {
    fs.writeFileSync(ephemeralConfigPath, ephemeralToml, { mode: 0o600 });

    if (args.operation !== 'verify-only') {
      console.log(`Applying versioned migrations to "${args.target.databaseName}"...`);
      runWrangler([
        'd1',
        'migrations',
        'apply',
        args.target.databaseName,
        '--remote',
        '--config',
        ephemeralConfigPath,
      ]);
      summary.migrationStatus = 'succeeded';
    }

    console.log(`Running remote schema verification on "${args.target.databaseName}"...`);
    const verification = verifyRemoteSchema(args.target.databaseName, ephemeralConfigPath);
    summary.schemaVerification = verification;
    if (!verification.ok) {
      throw new Error(
        `Remote D1 schema verification failed: ${JSON.stringify({
          missingTables: verification.missingTables,
          missingIndexes: verification.missingIndexes,
          piiViolations: verification.piiViolations,
          missingMigrations: verification.missingMigrations,
        })}`
      );
    }
    console.log('Remote D1 schema verification passed (6 tables, 13 indexes, 0 PII columns).');

    if (args.deployWorker) {
      console.log(`Deploying Worker "${args.target.workerName}" with bound QUIZ_DB...`);
      runWrangler(['deploy', '--config', ephemeralConfigPath]);
      summary.deployStatus = 'succeeded';
    }

    writeSummaryFile(args.summaryFile, summary);
    console.log(JSON.stringify(summary));
  } catch (err) {
    if (summary.migrationStatus === 'skipped' && args.operation !== 'verify-only') {
      summary.migrationStatus = 'failed';
    }
    if (args.deployWorker && summary.deployStatus === 'skipped') {
      summary.deployStatus = 'failed';
    }
    writeSummaryFile(args.summaryFile, summary);
    throw err;
  } finally {
    try {
      if (fs.existsSync(ephemeralConfigPath)) {
        fs.unlinkSync(ephemeralConfigPath);
      }
    } catch {
      // Best-effort cleanup of ephemeral config
    }
  }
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
