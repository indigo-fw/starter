#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const ts = require('typescript');
const { parsePoEntries, quotePoString } = require('./po-entries.cjs');
const readFileAsync = promisify(fs.readFile);
const writeFileAsync = promisify(fs.writeFile);
const mkdirAsync = promisify(fs.mkdir);

const NAMESPACE_DELIMITER = '###__$$$';

// Locales — keep in sync with src/lib/constants.ts
const LOCALES = [
  'en',
  'de',
  'es',
  'fr',
  'pt',
  'it',
  'nl',
  'pl',
  'cs',
  'tr',
  'ja',
  'ko',
  'sv',
  'da',
  'nb',
  'fi',
  'sk',
];

// Paths that classify a file as "admin" (everything else → public)
const ADMIN_PATH_PREFIXES = [
  'src/app/dashboard/',
  'src/components/admin/',
  'src/config/',
  'src/engine/',
];

// A file under an admin prefix whose text public pages render (a plan
// catalogue, a pricing FAQ) opts into the public catalogue with this line.
const PUBLIC_CATALOGUE_DIRECTIVE =
  /^[ \t]*\/\/[ \t]*i18n-catalogue:[ \t]*public[ \t]*\r?$/m;

// Module templates that install as dashboard pages or admin components
// (src/<module>/_templates/app/dashboard/..., .../components/admin/...).
const ADMIN_TEMPLATE_PATH =
  /^src\/[^/]+\/_templates\/(?:app\/dashboard|components\/admin)\//;

function isAdminFile(filePath, content = '') {
  if (PUBLIC_CATALOGUE_DIRECTIVE.test(content)) return false;
  const rel = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
  if (ADMIN_TEMPLATE_PATH.test(rel)) return true;
  return ADMIN_PATH_PREFIXES.some((prefix) =>
    rel.startsWith(prefix.replace(/\\/g, '/'))
  );
}

// Create .po file header
function createPoHeader(locale, timestamp) {
  const now = timestamp || new Date().toISOString();
  return `msgid ""
msgstr ""
"Project-Id-Version: indigo\\n"
"Report-Msgid-Bugs-To: \\n"
"POT-Creation-Date: ${now}\\n"
"PO-Revision-Date: ${now}\\n"
"Last-Translator: FULL NAME <EMAIL@ADDRESS>\\n"
"Language-Team: ${locale}\\n"
"Language: ${locale}\\n"
"MIME-Version: 1.0\\n"
"Content-Type: text/plain; charset=UTF-8\\n"
"Content-Transfer-Encoding: 8bit\\n"
"Plural-Forms: nplurals=2; plural=(n != 1);\\n"
`;
}

// Convert a translation entry to .po format with context
function formatPoEntryWithContext(
  key,
  value = '',
  context = '',
  plural = null,
  forms = null
) {
  const contextLine = context ? `msgctxt ${quotePoString(context)}\n` : '';

  if (plural) {
    const branches = forms ?? { 0: value, 1: plural };
    return (
      `${contextLine}msgid ${quotePoString(key)}\nmsgid_plural ${quotePoString(plural)}\n` +
      Object.keys(branches)
        .sort((a, b) => Number(a) - Number(b))
        .map((index) => `msgstr[${index}] ${quotePoString(branches[index])}\n`)
        .join('')
    );
  }

  return `${contextLine}msgid ${quotePoString(key)}\nmsgstr ${quotePoString(value)}\n`;
}

// Format a commented-out translation entry with context
function formatCommentedOutEntryWithContext(
  key,
  value = '',
  context = '',
  entry
) {
  const body = formatPoEntryWithContext(
    key,
    value,
    context,
    entry?.plural,
    entry?.plural ? entry.forms : null
  );
  return (
    '\n#. REMOVED FROM CODE - PRESERVED FOR REFERENCE\n' +
    retainedComments(entry) +
    body
      .trimEnd()
      .split('\n')
      .map((line) => '#~ ' + line)
      .join('\n') +
    '\n'
  );
}

function retainedComments(entry) {
  return (entry?.comments ?? [])
    .filter(
      (line) => !line.includes('REMOVED FROM CODE - PRESERVED FOR REFERENCE')
    )
    .map((line) => line + '\n')
    .join('');
}

// Parse existing PO file to extract current translations.
async function readExistingTranslations(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }

    const content = await readFileAsync(filePath, 'utf8');
    const entries = Object.create(null);
    const commentedEntries = Object.create(null);
    let header;

    function compositeKey(context, msgid) {
      return context && context !== 'General'
        ? `${context}${NAMESPACE_DELIMITER}${msgid}`
        : msgid;
    }

    function retainTranslation(target, entry) {
      const key = compositeKey(entry.context, entry.msgid);
      const previous = target[key];
      if (!previous) {
        target[key] = entry;
        return;
      }
      if (previous.plural !== entry.plural)
        throw new Error(`Conflicting PO plural definitions for ${key}`);
      const keep = (oldValue, value, fallback) =>
        (value !== '' && value !== fallback) ||
        !oldValue ||
        oldValue === fallback
          ? value
          : oldValue;
      const merged = {
        ...entry,
        comments: [...new Set([...previous.comments, ...entry.comments])],
      };
      if (entry.plural !== null) {
        merged.forms = { ...previous.forms };
        for (const [index, value] of Object.entries(entry.forms))
          merged.forms[index] = keep(
            previous.forms[index],
            value,
            index === '0' ? entry.msgid : entry.plural
          );
      } else merged.value = keep(previous.value, entry.value, entry.msgid);
      target[key] = merged;
    }

    for (const entry of parsePoEntries(content, {
      legacyRawNewlines: true,
      legacyEscapes: true,
    })) {
      if (entry.msgid === '') {
        if (!entry.obsolete) header = entry.raw;
      } else
        retainTranslation(entry.obsolete ? commentedEntries : entries, entry);
    }
    const values = (records) =>
      Object.fromEntries(
        Object.entries(records).map(([key, entry]) => [
          key,
          entry.value ?? entry.forms[0] ?? '',
        ])
      );
    return {
      active: values(entries),
      commented: values(commentedEntries),
      activeEntries: entries,
      commentedEntries,
      header,
    };
  } catch (error) {
    console.error(
      `Error reading existing translations from ${filePath}:`,
      error
    );
    throw error;
  }
}

// Test files never render UI: strings in their __() calls are fixtures, and
// extracting them would ship untranslatable test text in every locale.
const isTestFile = (name) => /\.(test|spec)\.[jt]sx?$/.test(name);

// Recursively find all files in a directory (test files and __tests__ skipped)
async function findFiles(dir, extensions = ['.js', '.jsx', '.ts', '.tsx']) {
  const dirents = fs.readdirSync(dir, { withFileTypes: true });
  const files = await Promise.all(
    dirents.map((dirent) => {
      const res = path.resolve(dir, dirent.name);
      if (dirent.isDirectory()) {
        return dirent.name === '__tests__' ? [] : findFiles(res, extensions);
      }
      return isTestFile(dirent.name)
        ? []
        : extensions.includes(path.extname(res))
          ? res
          : [];
    })
  );
  return files.flat();
}

// Extract string literal value from node if it's a literal
function getStringLiteralValue(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

// Translation function names we recognize
const TRANSLATION_FUNCTIONS = new Set([
  'useAdminTranslations',
  // Public client components; reads the General catalogue since 2026-10-25.
  'useBlankTranslations',
  'useTranslations',
  'getTranslations',
  'getServerTranslations',
  'dataTranslations',
]);

// Modules can declare literal display properties without modifying or executing
// their semantic data. Only files in the module being visited can match.
function dataRule(filePath, manifests) {
  const relative = makeRelativePath(filePath);
  const match = /^(src\/core-[a-z0-9-]+)\/(.+)$/.exec(relative);
  if (!match) return;
  const [, root, file] = match;
  if (!manifests.has(root)) {
    const manifest = path.join(root, 'i18n-fields.json');
    const rules = fs.existsSync(manifest)
      ? JSON.parse(fs.readFileSync(manifest, 'utf8'))
      : {};
    const valid = (list) =>
      Array.isArray(list) &&
      list.length > 0 &&
      list.every(
        (item) => typeof item === 'string' && /^[a-z][a-z0-9-]*$/.test(item)
      );
    for (const rule of Object.values(rules)) {
      if (
        !rule ||
        typeof rule.property !== 'string' ||
        !valid(rule.contexts) ||
        !Object.values(rule.variables ?? {}).every(valid)
      ) {
        throw new Error('Invalid translation field rule in ' + manifest);
      }
    }
    manifests.set(root, rules);
  }
  const rules = manifests.get(root);
  return Object.hasOwn(rules, file) ? rules[file] : undefined;
}

// Extract translations from a file using TypeScript Compiler API
/** @returns {Promise<Record<string, {value: string, references: string[], plural?: string, context?: string}>>} */
async function extractTranslationsFromFile(filePath, manifests = new Map()) {
  const rule = dataRule(filePath, manifests);
  try {
    const content = await readFileAsync(filePath, 'utf8');
    const translations = Object.create(null);

    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true
    );

    // Track variables that are assigned the result of a translation function
    let translationFunctions = new Map();

    // Common names for translation functions received as parameters/props
    const TRANSLATION_PARAM_NAMES = new Set(['__', 't', 'translate']);

    function visit(node) {
      const outer = translationFunctions;
      if (ts.isFunctionLike(node) || ts.isBlock(node)) {
        translationFunctions = new Map(outer);
        if (ts.isFunctionLike(node)) {
          for (const param of node.parameters) {
            if (ts.isIdentifier(param.name))
              translationFunctions.delete(param.name.text);
          }
        }
      }
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart()
      );

      if (
        rule &&
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === rule.property
      ) {
        const literal = getStringLiteralValue(node.initializer);
        if (literal) {
          const key = literal.replaceAll("\\'", "'");
          let owner = node.parent;
          while (owner && !ts.isVariableDeclaration(owner))
            owner = owner.parent;
          const name =
            owner && ts.isIdentifier(owner.name) ? owner.name.text : '';
          const contexts =
            rule.variables && Object.hasOwn(rule.variables, name)
              ? rule.variables[name]
              : rule.contexts;
          for (const context of contexts) {
            const fullKey = `General::${context}${NAMESPACE_DELIMITER}${key}`;
            translations[fullKey] ??= { value: key, references: [], context };
            translations[fullKey].references.push(
              `${makeRelativePath(filePath)}:${line + 1}`
            );
          }
        }
      }

      // Track function/arrow parameters named __ / t / translate
      // Handles: function Foo({ __ }: Props) and ({ __ }: Props) => ...
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)
      ) {
        for (const param of node.parameters) {
          // Destructured: function Foo({ __, ... })
          if (ts.isObjectBindingPattern(param.name)) {
            for (const element of param.name.elements) {
              if (
                ts.isBindingElement(element) &&
                ts.isIdentifier(element.name)
              ) {
                if (TRANSLATION_PARAM_NAMES.has(element.name.text)) {
                  translationFunctions.set(element.name.text, '');
                }
              }
              // Handle rename: { __: t }
              if (
                ts.isBindingElement(element) &&
                element.propertyName &&
                ts.isIdentifier(element.propertyName)
              ) {
                if (
                  TRANSLATION_PARAM_NAMES.has(element.propertyName.text) &&
                  ts.isIdentifier(element.name)
                ) {
                  translationFunctions.set(element.name.text, '');
                }
              }
            }
          }
          // Direct: function Foo(__, ...)
          if (
            ts.isIdentifier(param.name) &&
            TRANSLATION_PARAM_NAMES.has(param.name.text)
          ) {
            translationFunctions.set(param.name.text, '');
          }
        }
      }

      // Track variable declarations assigned to translation functions
      if (ts.isVariableDeclaration(node) && node.initializer) {
        let callExpression = node.initializer;
        if (ts.isIdentifier(node.name) && ts.isIdentifier(node.initializer)) {
          const namespace = translationFunctions.get(node.initializer.text);
          if (namespace !== undefined)
            translationFunctions.set(node.name.text, namespace);
          else translationFunctions.delete(node.name.text);
        }

        // Handle await expressions (e.g., await getTranslations('cms'))
        if (ts.isAwaitExpression(node.initializer)) {
          callExpression = node.initializer.expression;
          // Only a literal Promise.all tuple guarantees a known position.
          if (
            ts.isArrayBindingPattern(node.name) &&
            ts.isCallExpression(callExpression) &&
            ts.isPropertyAccessExpression(callExpression.expression) &&
            ts.isIdentifier(callExpression.expression.expression) &&
            callExpression.expression.expression.text === 'Promise' &&
            callExpression.expression.name.text === 'all' &&
            callExpression.arguments.length === 1 &&
            ts.isArrayLiteralExpression(callExpression.arguments[0])
          ) {
            const slots = callExpression.arguments[0].elements;
            for (const [index, binding] of node.name.elements.entries()) {
              const slot = slots[index];
              if (!slot || ts.isSpreadElement(slot)) break;
              if (
                !ts.isBindingElement(binding) ||
                binding.dotDotDotToken ||
                !ts.isIdentifier(binding.name)
              )
                continue;
              translationFunctions.delete(binding.name.text);
              if (
                ts.isCallExpression(slot) &&
                ts.isIdentifier(slot.expression) &&
                TRANSLATION_FUNCTIONS.has(slot.expression.text)
              ) {
                const namespace = slot.arguments.length
                  ? getStringLiteralValue(slot.arguments[0])
                  : '';
                if (typeof namespace === 'string')
                  translationFunctions.set(binding.name.text, namespace);
              }
            }
          }
        }

        if (
          ts.isCallExpression(callExpression) &&
          ts.isIdentifier(callExpression.expression) &&
          TRANSLATION_FUNCTIONS.has(callExpression.expression.text)
        ) {
          if (ts.isIdentifier(node.name)) {
            let namespace = '';
            if (callExpression.arguments.length > 0) {
              namespace =
                getStringLiteralValue(callExpression.arguments[0]) || '';
            }
            translationFunctions.set(node.name.text, namespace);
          }
        }
      }

      // Track destructuring assignments from translation functions
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        TRANSLATION_FUNCTIONS.has(node.initializer.expression.text)
      ) {
        let namespace = '';
        if (node.initializer.arguments.length > 0) {
          namespace =
            getStringLiteralValue(node.initializer.arguments[0]) || '';
        }

        if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            if (ts.isBindingElement(element) && ts.isIdentifier(element.name)) {
              translationFunctions.set(element.name.text, namespace);
            }
          }
        }
      }

      // Check for translation function calls via tracked variables
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        translationFunctions.has(node.expression.text) &&
        node.arguments.length
      ) {
        const keyNode = node.arguments[0];
        const key = getStringLiteralValue(keyNode);
        const namespace = translationFunctions.get(node.expression.text);

        if (key) {
          let defaultValue = key;

          if (node.arguments.length > 1) {
            const defaultNode = node.arguments[1];
            const defaultVal = getStringLiteralValue(defaultNode);
            if (defaultVal) {
              defaultValue = defaultVal;
            }
          }

          const fullKey = namespace
            ? `${namespace}${NAMESPACE_DELIMITER}${key}`
            : key;

          if (!translations[fullKey]) {
            translations[fullKey] = { value: defaultValue, references: [] };
          }
          translations[fullKey].references.push(
            `${makeRelativePath(filePath)}:${line + 1}`
          );
        }
      }

      // Check for useTranslations()('key') or similar chained calls
      if (
        ts.isCallExpression(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        TRANSLATION_FUNCTIONS.has(node.expression.expression.text) &&
        node.arguments.length
      ) {
        let namespace = '';
        if (node.expression.arguments.length > 0) {
          namespace = getStringLiteralValue(node.expression.arguments[0]) || '';
        }

        const keyNode = node.arguments[0];
        const key = getStringLiteralValue(keyNode);

        if (key) {
          const fullKey = namespace
            ? `${namespace}${NAMESPACE_DELIMITER}${key}`
            : key;
          if (!translations[fullKey]) {
            translations[fullKey] = { value: key, references: [] };
          }
          translations[fullKey].references.push(
            `${makeRelativePath(filePath)}:${line + 1}`
          );
        }
      }

      // Check for __._n('singular', 'plural', count) calls (plural translations)
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === '_n' &&
        ts.isIdentifier(node.expression.expression) &&
        translationFunctions.has(node.expression.expression.text) &&
        node.arguments.length >= 2
      ) {
        const singularKey = getStringLiteralValue(node.arguments[0]);
        const pluralKey = getStringLiteralValue(node.arguments[1]);
        const namespace = translationFunctions.get(
          node.expression.expression.text
        );

        if (singularKey && pluralKey) {
          const fullKey = namespace
            ? `${namespace}${NAMESPACE_DELIMITER}${singularKey}`
            : singularKey;

          if (!translations[fullKey]) {
            translations[fullKey] = {
              value: singularKey,
              references: [],
              plural: pluralKey,
            };
          } else {
            translations[fullKey].plural = pluralKey;
          }
          translations[fullKey].references.push(
            `${makeRelativePath(filePath)}:${line + 1}`
          );
        }
      }

      // Check for __._x('key', 'context') calls (context translations)
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === '_x' &&
        ts.isIdentifier(node.expression.expression) &&
        translationFunctions.has(node.expression.expression.text) &&
        node.arguments.length >= 2
      ) {
        const key = getStringLiteralValue(node.arguments[0]);
        const context = getStringLiteralValue(node.arguments[1]);
        const namespace = translationFunctions.get(
          node.expression.expression.text
        );

        if (key && context) {
          // Encode context into namespace: "General::verb"
          const ctxNamespace = `${namespace || 'General'}::${context}`;
          const fullKey = `${ctxNamespace}${NAMESPACE_DELIMITER}${key}`;

          if (!translations[fullKey]) {
            translations[fullKey] = { value: key, references: [], context };
          }
          translations[fullKey].references.push(
            `${makeRelativePath(filePath)}:${line + 1}`
          );
        }
      }

      ts.forEachChild(node, visit);
      translationFunctions = outer;
    }

    visit(sourceFile);

    return translations;
  } catch (error) {
    if (rule) throw error;
    console.error(`Error processing file ${filePath}:`, error);
    return {};
  }
}

function makeRelativePath(filePath) {
  return path.relative(process.cwd(), filePath).replace(/\\/g, '/');
}

// Write a .po file for a given locale and set of translations
async function writePoFile(outputPath, locale, allTranslations) {
  const {
    active: existingTranslations = {},
    commented: existingCommentedTranslations = {},
    activeEntries = {},
    commentedEntries = {},
    header,
  } = await readExistingTranslations(outputPath);

  // Both forms resolve to General at runtime. Merge their references so adding
  // a data marker cannot shadow a translation or move it into a lazy chunk.
  const generalPrefix = `General${NAMESPACE_DELIMITER}`;
  const normalized = Object.create(null);
  for (const [rawKey, entry] of Object.entries(allTranslations)) {
    const key = rawKey.startsWith(generalPrefix)
      ? rawKey.slice(generalPrefix.length)
      : rawKey;
    if (!normalized[key]) normalized[key] = { ...entry, references: [] };
    normalized[key].references.push(...entry.references);
    if (entry.plural) normalized[key].plural = entry.plural;
  }

  console.log(
    `  Found ${Object.keys(existingTranslations).length} existing translations for ${locale}`
  );

  let poContent = '';

  const removedKeys = new Set([
    ...Object.keys(existingTranslations),
    ...Object.keys(existingCommentedTranslations),
  ]);

  for (const [
    key,
    { value: defaultValue, references, plural },
  ] of Object.entries(normalized)) {
    const [context, actualKey] = key.includes(NAMESPACE_DELIMITER)
      ? key.split(NAMESPACE_DELIMITER, 2)
      : ['', key];

    removedKeys.delete(key);
    const previousEntry = Object.hasOwn(activeEntries, key)
      ? activeEntries[key]
      : commentedEntries[key];
    if (previousEntry?.plural && previousEntry.plural !== plural) {
      throw new Error(
        `Review changed plural source before rewriting ${actualKey}`
      );
    }
    const translationValue = Object.hasOwn(existingTranslations, key)
      ? existingTranslations[key]
      : Object.hasOwn(existingCommentedTranslations, key)
        ? existingCommentedTranslations[key]
        : defaultValue;

    const referenceLines = [...new Set(references)]
      .map(
        (ref) =>
          `#: ${makeRelativePath(ref.split(':')[0])}:${ref.split(':')[1]}`
      )
      .join('\n');
    const poEntry = `
${referenceLines}
${retainedComments(previousEntry)}${formatPoEntryWithContext(actualKey, translationValue, context, plural, previousEntry?.plural ? previousEntry.forms : null)}`;
    poContent += poEntry;
  }

  // Add commented-out entries for removed keys
  for (const key of removedKeys) {
    const previousEntry = Object.hasOwn(activeEntries, key)
      ? activeEntries[key]
      : commentedEntries[key];
    const value = Object.hasOwn(existingTranslations, key)
      ? existingTranslations[key]
      : (existingCommentedTranslations[key] ?? '');
    const [context, actualKey] = key.includes(NAMESPACE_DELIMITER)
      ? key.split(NAMESPACE_DELIMITER, 2)
      : ['', key];
    poContent += formatCommentedOutEntryWithContext(
      actualKey,
      value,
      context,
      previousEntry
    );
  }

  if (removedKeys.size > 0) {
    console.log(
      `  Preserved ${removedKeys.size} commented-out translations for ${locale}`
    );
  }

  poContent = (header ?? createPoHeader(locale)) + poContent;
  const previousContent = fs.existsSync(outputPath)
    ? await readFileAsync(outputPath, 'utf8')
    : null;
  if (poContent !== previousContent) {
    await writeFileAsync(outputPath, poContent, 'utf8');
    console.log(`  Generated ${outputPath}`);
  } else {
    console.log(`  No changes detected for ${locale}, skipping.`);
  }
}

// Main function to generate .po files
async function generatePoFiles() {
  const srcDir = path.resolve('./src');
  const adminDir = path.resolve('./locales/admin');
  const publicDir = path.resolve('./locales/public');

  // Ensure output directories exist
  await mkdirAsync(adminDir, { recursive: true });
  await mkdirAsync(publicDir, { recursive: true });

  // Find all source files
  const files = await findFiles(srcDir);
  console.log(`Found ${files.length} files to scan for translations.`);

  // Collect translations split by admin/public
  const adminTranslations = Object.create(null);
  const publicTranslations = Object.create(null);

  const manifests = new Map();
  for (const file of files) {
    const fileTranslations = await extractTranslationsFromFile(file, manifests);
    const target = isAdminFile(file, fs.readFileSync(file, 'utf8'))
      ? adminTranslations
      : publicTranslations;

    for (const [key, entry] of Object.entries(fileTranslations)) {
      if (!target[key]) {
        target[key] = { value: entry.value, references: [] };
      }
      if (entry.plural) target[key].plural = entry.plural;
      if (entry.context) target[key].context = entry.context;
      target[key].references.push(...entry.references);
    }
  }

  console.log(
    `Found ${Object.keys(adminTranslations).length} admin keys, ${Object.keys(publicTranslations).length} public keys.`
  );

  // Validate every existing catalogue before writing any of them.
  for (const locale of LOCALES) {
    await readExistingTranslations(path.join(adminDir, `${locale}.po`));
    await readExistingTranslations(path.join(publicDir, `${locale}.po`));
  }

  // Generate .po files for each locale
  for (const locale of LOCALES) {
    console.log(`\nProcessing locale: ${locale}`);

    const adminPath = path.join(adminDir, `${locale}.po`);
    const publicPath = path.join(publicDir, `${locale}.po`);

    console.log('  Admin:');
    await writePoFile(adminPath, locale, adminTranslations);

    console.log('  Public:');
    await writePoFile(publicPath, locale, publicTranslations);
  }

  console.log('\nPO file generation completed successfully.');
}

// Run only when executed (bun scripts/i18n/generate-po-files.js), so tests can
// import the extractor without rewriting the catalogues.
if (require.main === module) {
  generatePoFiles().catch((error) => {
    console.error('Error generating PO files:', error);
    process.exit(1);
  });
}

module.exports = {
  extractTranslationsFromFile,
  isAdminFile,
  TRANSLATION_FUNCTIONS,
  writePoFile,
  readExistingTranslations,
};
