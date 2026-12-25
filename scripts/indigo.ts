#!/usr/bin/env bun
/**
 * Indigo module CLI — run `bun run indigo` with no arguments for full usage.
 *
 * `push` force-publishes subtree history to the module repos, which only works
 * from the framework dev repo (real split ancestry; gated by
 * assertMaintainerRepo() — origin must be indigo-fw/framework, or
 * INDIGO_MAINTAINER=1). Downstream apps consume modules with `add`/`update` —
 * subtree pull --squash needs no shared ancestry — and never push.
 */
import { brandGenerate } from './indigo/brand';
import { codemap } from './indigo/codemap';
import { checkLocalDrizzleSchema } from './indigo/doctor-schema-check';
import { readModuleServerInitializerPaths } from './indigo/module-server-init';
import {
  recordReviewedTemplateBases,
  removableModuleMail,
  reviewModuleTemplates,
  scaffoldModuleTemplates,
} from './indigo/module-templates';
import { seedPersonas } from './indigo/personas';
import {
  readProjectIntegrations,
  requireProjectIntegrationModules,
  requireRemovableProjectModule,
  validateProjectIntegrations,
} from './indigo/project-integrations';
import { REGISTRY, getRegistryEntry } from './indigo/registry';
import { imports, visualize } from './indigo/visualize';
import { execSync } from 'child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'fs';
import { dirname, relative, resolve } from 'path';

const root = process.cwd();
const configPath = resolve(root, 'indigo.config.ts');

// ─── Helpers ────────────────────────────────────────────────────────────────

function run(cmd: string, label?: string) {
  console.log(`  ${label ?? cmd}`);
  try {
    execSync(cmd, { cwd: root, stdio: 'inherit' });
  } catch {
    console.error(`  ✗ Failed: ${cmd}`);
    process.exit(1);
  }
}

function runSilent(cmd: string): string {
  try {
    return execSync(cmd, { cwd: root, encoding: 'utf-8' }).trim();
  } catch {
    return '';
  }
}

function getInstalledModules(): string[] {
  const content = readFileSync(configPath, 'utf-8');
  return REGISTRY.filter((entry) =>
    content.includes(`./src/${entry.id}/module.config`)
  ).map((e) => e.id);
}

function moduleExists(id: string): boolean {
  return existsSync(resolve(root, 'src', id));
}

/**
 * `indigo push` rewrites and force-publishes subtree history to the *module*
 * repos (indigo-fw/core, …). That's only ever correct from the framework dev
 * repo — a downstream app's history doesn't share ancestry with those repos, so
 * a push from there would clobber them. Gate on `origin` (or an explicit opt-in).
 */
function assertMaintainerRepo(): void {
  if (process.env.INDIGO_MAINTAINER === '1') return;
  const origin = runSilent('git remote get-url origin');
  if (origin.includes('indigo-fw/framework')) return;
  console.error('✗ `indigo push` is for the Indigo framework repo only.');
  console.error(
    `  This repo's origin is "${origin || '(none)'}", not indigo-fw/framework.`
  );
  console.error(
    '  Push module changes from a clone of indigo-fw/framework, or set INDIGO_MAINTAINER=1 if you know what you are doing.'
  );
  process.exit(1);
}

function isWorkingTreeDirty(): boolean {
  const status = runSilent('git status --porcelain');
  return status.length > 0;
}

function stashChanges(): boolean {
  if (!isWorkingTreeDirty()) return false;
  console.log('  Stashing uncommitted changes...');
  run('git stash push -m "indigo-cli: auto-stash before subtree operation"');
  return true;
}

function popStash(didStash: boolean) {
  if (!didStash) return;
  console.log('  Restoring stashed changes...');
  try {
    execSync('git stash pop', { cwd: root, stdio: 'inherit' });
  } catch {
    console.error(
      '  ⚠ Failed to pop stash. Your changes are saved in git stash.'
    );
    console.error('  Run `git stash pop` manually to recover them.');
  }
}

function addToConfig(id: string, importName: string) {
  let content = readFileSync(configPath, 'utf-8');

  // Add import line before the modules array
  const importLine = `import ${importName} from './src/${id}/module.config';`;
  if (content.includes(importLine)) return;

  // Insert import after the last existing module import
  const lastImportIdx = content.lastIndexOf("from './src/");
  if (lastImportIdx !== -1) {
    const lineEnd = content.indexOf('\n', lastImportIdx);
    content =
      content.slice(0, lineEnd + 1) +
      importLine +
      '\n' +
      content.slice(lineEnd + 1);
  }

  // Add to array
  const arrayEnd = content.lastIndexOf('];');
  if (arrayEnd !== -1) {
    const beforeClose = content.slice(0, arrayEnd);
    const afterClose = content.slice(arrayEnd);
    // Check if array has entries (not empty)
    const lastEntry = beforeClose.trimEnd();
    const needsComma =
      lastEntry.endsWith(',') || lastEntry.endsWith('[') ? '' : ',';
    content = lastEntry + needsComma + '\n  ' + importName + ',\n' + afterClose;
  }

  writeFileSync(configPath, content);
}

function removeFromConfig(id: string, importName: string) {
  let content = readFileSync(configPath, 'utf-8');

  // Remove import line
  const importPattern = new RegExp(
    `import ${importName} from './src/${id}/module\\.config';\\n?`,
    'g'
  );
  content = content.replace(importPattern, '');

  // Remove from array
  const entryPattern = new RegExp(`\\s*${importName},?\\n?`, 'g');
  content = content.replace(entryPattern, '\n');

  // Clean up double newlines
  content = content.replace(/\n{3,}/g, '\n\n');

  writeFileSync(configPath, content);
}

async function getModuleProjectFiles(id: string): Promise<string[]> {
  try {
    const configModule = await import(
      resolve(root, 'src', id, 'module.config.ts')
    );
    return configModule.default?.projectFiles ?? [];
  } catch {
    return [];
  }
}

async function getModuleSchemaFiles(id: string): Promise<string[]> {
  try {
    const configModule = await import(
      resolve(root, 'src', id, 'module.config.ts')
    );
    return configModule.default?.schema ?? [];
  } catch {
    return [];
  }
}

function scaffoldTemplates(id: string) {
  const result = scaffoldModuleTemplates(root, id);
  if (result.copied || result.preserved)
    console.log(
      '  Templates: ' +
        result.copied +
        ' copied, ' +
        result.preserved +
        ' preserved, ' +
        result.tracked +
        ' baselines tracked'
    );
}

async function _cleanupScaffoldedFiles(id: string) {
  const projectFiles = await getModuleProjectFiles(id);
  const removable = new Set(removableModuleMail(root, id, projectFiles));

  for (const relPath of projectFiles) {
    if (/^emails\//i.test(relPath) && !removable.has(relPath)) continue;
    const targetPath = removable.has(relPath)
      ? resolve(root, relPath)
      : resolve(root, 'src', relPath);
    if (existsSync(targetPath)) {
      console.log(`  Removing: ${relative(root, targetPath)}`);
      rmSync(targetPath);
    }
  }
}

function pruneEmptyDirs(startDir: string, stopAt: string) {
  let dir = startDir;
  while (dir !== stopAt && dir.startsWith(stopAt)) {
    try {
      const entries = readdirSync(dir);
      if (entries.length > 0) break;
      console.log(`  Removing empty directory: ${dir.replace(root + '/', '')}`);
      rmdirSync(dir);
      dir = dirname(dir);
    } catch {
      break;
    }
  }
}

async function confirm(message: string): Promise<boolean> {
  const { createInterface } = await import('readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(`  ${message} [y/N] `, (answer) => {
      rl.close();
      const a = answer.trim().toLowerCase();
      resolve(a === 'y' || a === 'yes');
    });
  });
}

// ─── Commands ───────────────────────────────────────────────────────────────

async function add(id: string) {
  const entry = getRegistryEntry(id);
  if (!entry) {
    console.error(`Unknown module: ${id}`);
    console.error('Available modules:', REGISTRY.map((e) => e.id).join(', '));
    process.exit(1);
  }

  const installed = getInstalledModules();
  if (installed.includes(id)) {
    console.error(`Module ${id} is already installed`);
    process.exit(1);
  }

  // Check dependencies
  if (entry.requires) {
    const missing = entry.requires.filter((dep) => !installed.includes(dep));
    if (missing.length > 0) {
      console.error(`Missing dependencies: ${missing.join(', ')}`);
      console.error(
        `Install them first: bun run indigo add ${missing.join(' && bun run indigo add ')}`
      );
      process.exit(1);
    }
  }

  console.log(`\nInstalling ${id}...`);

  // Step 1: Git subtree add (or skip if directory already exists)
  // --squash: mint a single squashed commit per pull. Needs no shared ancestry
  // with the module repo, so this works fine in repos created via `degit` (which
  // ship no .git history). Only `indigo push` needs the real split ancestry —
  // hence it's gated to the framework repo (see push() / assertMaintainerRepo).
  if (!moduleExists(id)) {
    const didStash = stashChanges();
    try {
      run(
        `git subtree add --prefix=src/${id} ${entry.repo} main --squash`,
        `Pulling ${id} from ${entry.repo}...`
      );
    } finally {
      popStash(didStash);
    }
  } else {
    console.log(`  Directory src/${id} already exists, skipping subtree pull`);
  }

  // Step 2: Scaffold template files
  scaffoldTemplates(id);

  // Step 3: Add to indigo.config.ts
  console.log('  Updating indigo.config.ts...');
  addToConfig(id, entry.importName);

  // Step 4: Run sync
  run('bun run indigo:sync', 'Regenerating glue files...');

  // Step 5: Database migrations
  console.log('  Running database migrations...');
  run('bun run db:generate', 'Generating schema...');
  run('bun run db:migrate', 'Applying migrations...');

  console.log(`\n✓ ${id} installed successfully`);

  // Post-install hints
  if (entry.id === 'core-subscriptions') {
    console.log('\n  Next steps:');
    console.log('  - Set STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET in .env');
    console.log('  - Configure plans in src/config/plans.ts');
  }
  if (entry.id === 'core-payments-crypto') {
    console.log('\n  Next steps:');
    console.log(
      '  - Set NOWPAYMENTS_TEST_API_KEY + NOWPAYMENTS_TEST_IPN_SECRET in .env (test mode is the default)'
    );
  }
  if (entry.id === 'core-support') {
    console.log('\n  Next steps:');
    console.log('  - Set AI_API_KEY in .env to enable AI responses');
    console.log('  - Set NEXT_PUBLIC_SUPPORT_CHAT_ENABLED=true in .env');
  }
}

async function update(id: string) {
  const entry = getRegistryEntry(id);
  if (!entry) {
    console.error(`Unknown module: ${id}`);
    console.error('Available modules:', REGISTRY.map((e) => e.id).join(', '));
    process.exit(1);
  }

  const installed = getInstalledModules();
  if (!installed.includes(id)) {
    console.error(
      `Module ${id} is not installed. Install it first: bun run indigo add ${id}`
    );
    process.exit(1);
  }

  if (!moduleExists(id)) {
    console.error(`Module directory src/${id} not found`);
    process.exit(1);
  }

  console.log(`\nUpdating ${id}...`);

  const didStash = stashChanges();
  try {
    run(
      `git subtree pull --prefix=src/${id} ${entry.repo} main --squash`,
      `Pulling latest ${id} from ${entry.repo}...`
    );
  } finally {
    popStash(didStash);
  }

  // Re-sync glue files in case module config changed
  run('bun run indigo:sync', 'Regenerating glue files...');

  // Re-generate schema in case schema changed
  console.log('  Running database migrations...');
  run('bun run db:generate', 'Generating schema...');
  run('bun run db:migrate', 'Applying migrations...');

  console.log(`\n✓ ${id} updated successfully`);
  console.log(
    `  Review project template changes: bun run indigo templates ${id} --diff`
  );
}

async function remove(
  id: string,
  flags: { yes?: boolean; dropTables?: boolean; keepDb?: boolean }
) {
  const entry = getRegistryEntry(id);
  if (!entry) {
    console.error(`Unknown module: ${id}`);
    process.exit(1);
  }

  const installed = getInstalledModules();
  if (!installed.includes(id)) {
    console.error(`Module ${id} is not installed`);
    process.exit(1);
  }

  const integrations = readProjectIntegrations(root);
  requireProjectIntegrationModules(integrations, installed);
  if (integrations.length)
    validateProjectIntegrations(
      integrations,
      await Promise.all(
        installed.map(async (moduleId) => ({
          id: moduleId,
          projectFiles: await getModuleProjectFiles(moduleId),
        }))
      ),
      root
    );
  requireRemovableProjectModule(id, integrations);

  // Check if other modules depend on this one
  const dependents = REGISTRY.filter(
    (e) => e.requires?.includes(id) && installed.includes(e.id)
  );
  if (dependents.length > 0) {
    console.error(
      `Cannot remove ${id} — required by: ${dependents.map((d) => d.id).join(', ')}`
    );
    console.error(
      `Remove them first: bun run indigo remove ${dependents.map((d) => d.id).join(' && bun run indigo remove ')}`
    );
    process.exit(1);
  }

  if (entry.required) {
    console.error(
      `Cannot remove ${id} — it is a required primitive (core still depends on it; see src/core/AGENTS.md).`
    );
    process.exit(1);
  }

  // Confirmation prompt
  if (!flags.yes) {
    const confirmed = await confirm(
      `Remove module ${id}? This will delete src/${id}/ and its scaffolded files. Customized or untracked email files are preserved.`
    );
    if (!confirmed) {
      console.log('  Cancelled.');
      process.exit(0);
    }
  }

  console.log(`\nRemoving ${id}...`);

  // Collect schema info and extract table names BEFORE deleting anything
  const tableNames: string[] = [];
  if (flags.dropTables) {
    const schemaFiles = await getModuleSchemaFiles(id);
    for (const schemaPath of schemaFiles) {
      const normalized = schemaPath.replace('@/', 'src/');
      const filePath = resolve(root, `${normalized}.ts`);
      if (existsSync(filePath)) {
        const content = readFileSync(filePath, 'utf-8');
        const matches = content.matchAll(/pgTable\(\s*['"]([^'"]+)['"]/g);
        for (const match of matches) {
          tableNames.push(match[1]);
        }
        const altMatches = content.matchAll(
          /(?:mysqlTable|sqliteTable)\(\s*['"]([^'"]+)['"]/g
        );
        for (const match of altMatches) {
          tableNames.push(match[1]);
        }
      }
    }
  }

  // Step 1: Remove from config
  console.log('  Updating indigo.config.ts...');
  removeFromConfig(id, entry.importName);

  // Step 2: Run sync (regenerate without this module)
  run('bun run indigo:sync', 'Regenerating glue files...');

  // Step 3: Clean up scaffolded files and prune empty dirs
  const projectFiles = await getModuleProjectFiles(id);
  const removable = new Set(removableModuleMail(root, id, projectFiles));
  for (const relPath of projectFiles) {
    if (/^emails\//i.test(relPath) && !removable.has(relPath)) continue;
    const targetPath = removable.has(relPath)
      ? resolve(root, relPath)
      : resolve(root, 'src', relPath);
    if (existsSync(targetPath)) {
      console.log(`  Removing: ${relative(root, targetPath)}`);
      rmSync(targetPath);
      // Prune empty parent directories up to src/
      pruneEmptyDirs(dirname(targetPath), resolve(root, 'src'));
    }
  }

  // Step 4: Remove module directory
  if (moduleExists(id)) {
    console.log(`  Removing src/${id}/...`);
    rmSync(resolve(root, 'src', id), { recursive: true });
  }

  // Step 5: Generate DROP migration if requested (table names already extracted above)
  if (flags.dropTables && tableNames.length > 0) {
    console.log('  Generating DROP migration...');
    const timestamp = new Date()
      .toISOString()
      .replace(/[-:T]/g, '')
      .slice(0, 14);
    const migrationName = `${timestamp}_drop_${id.replace(/-/g, '_')}`;
    const migrationsDir = resolve(root, 'drizzle');

    const dropStatements = tableNames
      .map((t) => `DROP TABLE IF EXISTS "${t}" CASCADE;`)
      .join('\n');
    const migrationPath = resolve(migrationsDir, `${migrationName}.sql`);
    writeFileSync(
      migrationPath,
      `-- Auto-generated by indigo remove --drop-tables\n${dropStatements}\n`
    );
    console.log(`  Created migration: drizzle/${migrationName}.sql`);
    console.log(`  Review the migration, then run: bun run db:migrate`);
  } else if (flags.dropTables) {
    console.log('  No tables found in module schema — skipping DROP migration');
  }

  // Step 6: Regenerate schema
  // Skipped with --keep-db: db:generate needs an interactive TTY (AGENTS.dev.md)
  // and downstream/degit installs never run it — they only `db:migrate`.
  if (flags.keepDb) {
    console.log('  Skipping db:generate (--keep-db)');
  } else {
    run('bun run db:generate', 'Regenerating schema...');
  }

  console.log(`\n✓ ${id} removed successfully`);
  if (!flags.dropTables) {
    console.log(
      '  Note: Database tables from this module still exist. Use --drop-tables to generate a DROP migration.'
    );
  }
}

const CORE_REPO = 'git@github.com:indigo-fw/core.git';

async function push(id: string) {
  // Special case: push the core engine
  if (id === 'core') {
    if (!moduleExists('core')) {
      console.error('Core engine not found at src/core/');
      process.exit(1);
    }
    console.log(`\nPushing core to ${CORE_REPO}...`);
    run(
      `git subtree push --prefix=src/core ${CORE_REPO} main`,
      'Pushing src/core/ ...'
    );
    console.log('✓ core pushed successfully');
    return;
  }

  const entry = getRegistryEntry(id);
  if (!entry) {
    console.error(`Unknown module: ${id}`);
    console.error('Available: core, ' + REGISTRY.map((e) => e.id).join(', '));
    process.exit(1);
  }

  if (!moduleExists(id)) {
    console.error(`Module directory src/${id} not found`);
    process.exit(1);
  }

  console.log(`\nPushing ${id} to ${entry.repo}...`);
  run(
    `git subtree push --prefix=src/${id} ${entry.repo} main`,
    `Pushing src/${id}/ ...`
  );
  console.log(`✓ ${id} pushed successfully`);
}

async function pushAll() {
  const installed = getInstalledModules();

  console.log(`\nPushing core + ${installed.length} modules...\n`);

  // Push core first
  if (moduleExists('core')) {
    console.log('── core ──');
    run(
      `git subtree push --prefix=src/core ${CORE_REPO} main`,
      'Pushing src/core/ ...'
    );
    console.log('');
  }

  // Push all installed modules
  for (const id of installed) {
    const entry = getRegistryEntry(id);
    if (!entry || !moduleExists(id)) continue;

    console.log(`── ${id} ──`);
    try {
      execSync(`git subtree push --prefix=src/${id} ${entry.repo} main`, {
        cwd: root,
        stdio: 'inherit',
      });
    } catch {
      console.error(`  ✗ Failed to push ${id} — continuing with others`);
    }
    console.log('');
  }

  console.log('✓ Push complete');
}

async function updateAll() {
  const installed = getInstalledModules();
  console.log(`\nUpdating ${installed.length} modules...\n`);

  const didStash = stashChanges();
  try {
    for (const id of installed) {
      const entry = getRegistryEntry(id);
      if (!entry || !moduleExists(id)) continue;

      console.log(`── ${id} ──`);
      try {
        execSync(
          `git subtree pull --prefix=src/${id} ${entry.repo} main --squash`,
          { cwd: root, stdio: 'inherit' }
        );
      } catch {
        console.error(`  ✗ Failed to update ${id} — continuing with others`);
      }
      console.log('');
    }
  } finally {
    popStash(didStash);
  }

  run('bun run indigo:sync', 'Regenerating glue files...');
  run('bun run db:generate', 'Generating schema...');
  run('bun run db:migrate', 'Applying migrations...');

  console.log('✓ All modules updated');
}

function list() {
  const installed = getInstalledModules();

  const primitives = REGISTRY.filter((e) => e.category === 'primitive');
  const products = REGISTRY.filter((e) => e.category === 'product');

  const printEntry = (entry: (typeof REGISTRY)[number]) => {
    const isInstalled = installed.includes(entry.id);
    const status = isInstalled ? '●' : '○';
    const tag = entry.free ? '(free)' : '(paid)';
    const deps = entry.requires
      ? ` [requires: ${entry.requires.join(', ')}]`
      : '';
    console.log(`  ${status} ${entry.id} ${tag}${deps}`);
    console.log(`    ${entry.description}`);
  };

  console.log('\nPrimitives\n');
  for (const entry of primitives) printEntry(entry);

  console.log('\nProducts\n');
  for (const entry of products) printEntry(entry);

  console.log(`\n  ● installed  ○ not installed`);
  console.log(`  ${installed.length}/${REGISTRY.length} modules installed\n`);
}

// ─── Doctor ─────────────────────────────────────────────────────────────────

async function doctor() {
  console.log('\n🔍 Indigo Doctor — checking project health\n');
  let issues = 0;
  let warnings = 0;

  function pass(label: string) {
    console.log(`  ✓ ${label}`);
  }
  function warn(label: string, detail: string) {
    console.log(`  ⚠ ${label}: ${detail}`);
    warnings++;
  }
  function fail(label: string, detail: string) {
    console.log(`  ✗ ${label}: ${detail}`);
    issues++;
  }

  // ── Environment ──
  console.log('Environment:');
  const envPath = resolve(root, '.env');
  if (!existsSync(envPath)) {
    fail('.env file', 'not found — copy .env.example to .env');
  } else {
    pass('.env file exists');
    const envContent = readFileSync(envPath, 'utf-8');

    if (!envContent.includes('DATABASE_URL='))
      fail('DATABASE_URL', 'not set in .env');
    else pass('DATABASE_URL is set');

    if (!envContent.includes('BETTER_AUTH_SECRET='))
      fail('BETTER_AUTH_SECRET', 'not set in .env');
    else {
      const match = envContent.match(/BETTER_AUTH_SECRET=(.+)/);
      if (match && match[1]!.trim().length < 32)
        fail('BETTER_AUTH_SECRET', 'must be at least 32 characters');
      else pass('BETTER_AUTH_SECRET is set');
    }

    if (
      !envContent.includes('REDIS_URL=') ||
      envContent.match(/REDIS_URL=\s*$/m)
    ) {
      warn(
        'REDIS_URL',
        'not set — BullMQ queues and rate limiting will use fallback mode'
      );
    } else {
      pass('REDIS_URL is set');
    }
  }

  // ── Database ──
  console.log('\nDatabase:');
  const schemaCheck = checkLocalDrizzleSchema(root);
  if (schemaCheck.ok) pass('Drizzle schema is up to date');
  else
    warn(
      'Drizzle schema check',
      'could not verify local migration metadata (' +
        schemaCheck.reason +
        '); run the installed checker separately'
    );

  const migrationsDir = resolve(root, 'drizzle');
  if (existsSync(migrationsDir)) {
    const migrationFiles = readdirSync(migrationsDir).filter((f) =>
      f.endsWith('.sql')
    );
    pass(`${migrationFiles.length} migration(s) found`);
  } else {
    warn(
      'Migrations',
      'drizzle/ directory not found — run `bun run db:generate`'
    );
  }

  // ── Modules ──
  console.log('\nModules:');
  const installed = getInstalledModules();
  pass(
    `${installed.length} module(s) installed: ${installed.join(', ') || 'none'}`
  );

  for (const mod of installed) {
    const modDir = resolve(root, 'src', mod);
    if (!existsSync(modDir)) {
      fail(
        mod,
        `directory src/${mod}/ missing — run \`bun run indigo add ${mod}\` or remove from config`
      );
    }
  }

  try {
    const integrations = readProjectIntegrations(root);
    requireProjectIntegrationModules(integrations, installed);
    if (integrations.length)
      validateProjectIntegrations(
        integrations,
        await Promise.all(
          installed.map(async (moduleId) => ({
            id: moduleId,
            projectFiles: await getModuleProjectFiles(moduleId),
          }))
        ),
        root
      );
    pass(`${integrations.length} project integration(s) valid`);
  } catch {
    fail(
      'Project integrations',
      'invalid ownership or module dependencies; check indigo.project.json'
    );
  }

  // Check generated files are up to date
  const generatedDir = resolve(root, 'src/generated');
  if (!existsSync(generatedDir)) {
    fail(
      'Generated files',
      'src/generated/ missing — run `bun run indigo:sync`'
    );
  } else {
    const expectedFiles = [
      'module-routers.ts',
      'module-schema.ts',
      'module-server.ts',
      'module-widgets.ts',
      'module-page-widgets.ts',
      'module-dashboard-widgets.ts',
      'module-seeds.ts',
      'module-nav.ts',
    ];
    const missingGenerated = expectedFiles.filter(
      (f) => !existsSync(resolve(generatedDir, f))
    );
    if (missingGenerated.length > 0) {
      fail(
        'Generated files',
        `missing: ${missingGenerated.join(', ')} — run \`bun run indigo:sync\``
      );
    } else {
      pass('All generated files present');
    }
  }

  // Check deps files exist for installed modules
  for (const mod of installed) {
    const modConfig = resolve(root, 'src', mod, 'module.config.ts');
    if (existsSync(modConfig)) {
      const content = readFileSync(modConfig, 'utf-8');
      for (const depPath of readModuleServerInitializerPaths(content)) {
        const resolved = depPath.replace('@/', 'src/') + '.ts';
        if (!existsSync(resolve(root, resolved))) {
          fail(
            mod,
            'missing deps file: ' +
              resolved +
              ' - scaffolded during indigo add ' +
              mod
          );
        }
      }
    }
  }

  // ── Storage ──
  console.log('\nStorage:');
  const uploadsDir = resolve(root, 'uploads');
  if (existsSync(uploadsDir)) {
    pass('uploads/ directory exists');
  } else {
    warn('uploads/', 'directory missing — will be created on first upload');
  }

  // ── Node modules ──
  console.log('\nDependencies:');
  if (existsSync(resolve(root, 'node_modules'))) {
    pass('node_modules/ present');
  } else {
    fail('node_modules/', 'missing — run `bun install`');
  }

  // ── Summary ──
  console.log('\n─────────────────────────────────────────');
  if (issues === 0 && warnings === 0) {
    console.log('✓ All checks passed — project is healthy!\n');
  } else {
    if (issues > 0) console.log(`✗ ${issues} issue(s) found`);
    if (warnings > 0) console.log(`⚠ ${warnings} warning(s)`);
    console.log('');
    if (issues > 0) process.exit(1);
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

const [command, ...args] = process.argv.slice(2);

// Parse flags
const flags = {
  yes: args.includes('--yes') || args.includes('-y'),
  dropTables: args.includes('--drop-tables'),
  keepDb: args.includes('--keep-db'),
  all: args.includes('--all'),
  mermaid: args.includes('--mermaid'),
  imports: args.includes('--imports'),
  check: args.includes('--check'),
  reset: args.includes('--reset'),
};
const positionalArgs = args.filter(
  (a) => !a.startsWith('--') && !a.startsWith('-')
);

switch (command) {
  case 'add':
    if (!positionalArgs[0]) {
      console.error('Usage: bun run indigo add <module>');
      process.exit(1);
    }
    await add(positionalArgs[0]);
    break;
  case 'remove':
    if (!positionalArgs[0]) {
      console.error(
        'Usage: bun run indigo remove <module> [--yes] [--drop-tables]'
      );
      process.exit(1);
    }
    await remove(positionalArgs[0], flags);
    break;
  case 'update':
    if (flags.all) {
      await updateAll();
    } else if (!positionalArgs[0]) {
      console.error(
        'Usage: bun run indigo update <module>  or  bun run indigo update --all'
      );
      process.exit(1);
    } else {
      await update(positionalArgs[0]);
    }
    break;
  case 'push':
    assertMaintainerRepo();
    if (flags.all) {
      await pushAll();
    } else if (!positionalArgs[0]) {
      console.error(
        'Usage: bun run indigo push <module>  or  bun run indigo push --all'
      );
      process.exit(1);
    } else {
      await push(positionalArgs[0]);
    }
    break;
  case 'templates': {
    const id = positionalArgs[0];
    const acknowledgement = args
      .find((arg) => arg.startsWith('--record-reviewed='))
      ?.slice('--record-reviewed='.length);
    if (
      !id ||
      positionalArgs.length !== 1 ||
      !getRegistryEntry(id) ||
      !moduleExists(id) ||
      !getInstalledModules().includes(id) ||
      args.filter((arg) => arg.startsWith('--record-reviewed=')).length > 1 ||
      args.filter((arg) => arg === '--diff').length > 1 ||
      args.some(
        (arg) =>
          arg !== id &&
          arg !== '--diff' &&
          !/^--record-reviewed=[a-f0-9]{64}$/.test(arg)
      )
    ) {
      console.error(
        'Usage: bun run indigo templates <installed-module> [--diff] [--record-reviewed=<review-sha256>]'
      );
      process.exit(1);
    }
    const report = acknowledgement
      ? recordReviewedTemplateBases(root, id, acknowledgement)
      : reviewModuleTemplates(root, id, { diff: args.includes('--diff') });
    console.log(JSON.stringify(report, null, 2));
    break;
  }
  case 'list':
    list();
    break;
  case 'sync':
    run('bun run indigo:sync');
    break;
  case 'doctor':
    await doctor();
    break;
  case 'visualize':
    if (flags.imports) {
      await imports(positionalArgs[0]);
    } else {
      await visualize({ mermaid: flags.mermaid });
    }
    break;
  case 'map':
    await codemap(positionalArgs[0]);
    break;
  case 'brand:generate':
    await brandGenerate({ check: flags.check });
    break;
  case 'personas':
    await seedPersonas({ reset: flags.reset });
    break;
  default:
    console.log('Indigo Module Manager\n');
    console.log('Usage:');
    console.log(
      '  bun run indigo add <module>                Install a module'
    );
    console.log(
      '  bun run indigo remove <module> [--yes]      Remove a module'
    );
    console.log(
      '  bun run indigo remove <module> --drop-tables Remove + generate DROP migration'
    );
    console.log(
      '  bun run indigo remove <module> --keep-db     Remove a module, skip db:generate'
    );
    console.log(
      '  bun run indigo update <module>              Update a module (pull latest)'
    );
    console.log(
      '  bun run indigo update --all                 Update all installed modules'
    );
    console.log(
      '  bun run indigo push <module>                Push module upstream (framework repo only)'
    );
    console.log(
      '  bun run indigo push --all                   Push all modules upstream (framework repo only)'
    );
    console.log(
      '  bun run indigo templates <module> [--diff]    Review project template changes without writes'
    );
    console.log('  bun run indigo list                         Show modules');
    console.log(
      '  bun run indigo sync                         Regenerate glue files'
    );
    console.log(
      '  bun run indigo doctor                       Validate project health'
    );
    console.log(
      '  bun run indigo visualize                    Generate architecture diagram in browser'
    );
    console.log(
      '  bun run indigo visualize --mermaid          Export raw .mmd Mermaid files'
    );
    console.log(
      '  bun run indigo visualize --imports          Import analysis + boundary violations'
    );
    console.log(
      '  bun run indigo visualize --imports <module> Import analysis for a specific module'
    );
    console.log(
      '  bun run indigo map                          Code map (defaults to src/core)'
    );
    console.log(
      '  bun run indigo map <module|path>            Code map for a specific module'
    );
    console.log(
      '  bun run indigo brand:generate               Generate all brand assets from src/config/brand.ts'
    );
    console.log(
      '  bun run indigo brand:generate --check       Validate brand config without writing files'
    );
    console.log(
      '  bun run indigo personas                     Seed test personas + per-persona MCP keys (dev)'
    );
    console.log(
      '  bun run indigo personas --reset             Wipe persona users/orgs and re-seed fresh'
    );
    break;
}
