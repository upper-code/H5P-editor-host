#!/usr/bin/env node
/*
 * Moves the books stored on the stock H5P.InteractiveBook to
 * VMB.InteractiveBook (src/root-migration.ts; docs/USAGE.md, "Migrating
 * stored books to the book root").
 *
 *   npm run build
 *   node scripts/migrate-root-to-vmb.mjs [--data-dir <dir>] [--libraries-dir <dir>]
 *     [--shelf-tenants-dir <dir> | --include-previews]
 *     [--apply --backup-dir <dir>]
 *
 * Without --apply it only lists what it would change. The data and libraries
 * directories default to H5P_HOST_DATA_DIR / H5P_LIBRARIES_DIR as the host
 * reads them; neither those values nor any path is printed. The journal
 * lines name tenants and content ids only. Exit 0: done, nothing failed;
 * 1: some books failed (the rest went on), or a journal line could not be
 * appended during the run; 2: nothing was done (usage, no VMB pair
 * installed, an unreadable preview journal, a malformed lock setting, the
 * wrong user, a backup directory or journal file that cannot be created and
 * synced before the first book).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const require = createRequire(import.meta.url);

function usage(message) {
  console.error(message);
  console.error(
    'Usage: migrate-root-to-vmb.mjs [--data-dir <dir>] [--libraries-dir <dir>] ' +
      '[--shelf-tenants-dir <dir> | --include-previews] [--apply --backup-dir <dir>]'
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const options = {};
const flags = new Set(['--apply', '--include-previews']);
const valued = new Set([
  '--data-dir',
  '--libraries-dir',
  '--backup-dir',
  '--shelf-tenants-dir'
]);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (flags.has(arg)) {
    options[arg] = true;
  } else if (valued.has(arg)) {
    const value = args[i + 1];
    if (!value || value.startsWith('--')) usage(`${arg} needs a value.`);
    options[arg] = value;
    i += 1;
  } else {
    usage(`Unknown argument: ${arg}`);
  }
}
const apply = options['--apply'] === true;
if (options['--shelf-tenants-dir'] && options['--include-previews']) {
  usage('Pass either --shelf-tenants-dir or --include-previews, not both.');
}
if (apply && !options['--backup-dir']) {
  usage('--apply needs --backup-dir: a new directory for the copies.');
}
if (
  apply &&
  !options['--shelf-tenants-dir'] &&
  !options['--include-previews']
) {
  usage(
    "--apply needs --shelf-tenants-dir (to leave the embedder's preview " +
      'copies as published) or --include-previews (to convert them too).'
  );
}

const dataDir = path.resolve(
  options['--data-dir'] ||
    process.env.H5P_HOST_DATA_DIR ||
    path.join(repoRoot, '.host-data')
);
const librariesDir = path.resolve(
  options['--libraries-dir'] ||
    process.env.H5P_LIBRARIES_DIR ||
    path.join(dataDir, 'libraries')
);

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const CONTENT_ID = /^\d+$/;

/**
 * The content ids one preview journal names, or `undefined` when it is not
 * the shape Shelf writes — `{ slots: { <book>: { current?, previous: [] } } }`,
 * each revision with a numeric `contentId` string. Anything else is not
 * read as "no copies": it stops the run.
 */
function slotContentIds(journal) {
  if (!isPlainObject(journal) || !isPlainObject(journal.slots)) {
    return undefined;
  }
  const ids = new Set();
  const revision = (value) => {
    if (!isPlainObject(value) || typeof value.contentId !== 'string') {
      return false;
    }
    if (!CONTENT_ID.test(value.contentId)) return false;
    ids.add(value.contentId);
    return true;
  };
  for (const slot of Object.values(journal.slots)) {
    if (!isPlainObject(slot)) return undefined;
    if (slot.current !== undefined && slot.current !== null) {
      if (!revision(slot.current)) return undefined;
    }
    if (slot.previous !== undefined) {
      if (!Array.isArray(slot.previous)) return undefined;
      if (!slot.previous.every(revision)) return undefined;
    }
  }
  return ids;
}

/**
 * The content ids of the embedder's preview copies per tenant: every
 * revision, current and previous, of its `<tenant>/preview-slots.json`.
 * A journal that cannot be read, or is not of the shape Shelf writes, stops
 * the run before anything is written: guessing would convert a copy the
 * embedder keeps as published.
 */
async function previewCopies(shelfTenantsDir) {
  const copies = new Map();
  let tenants;
  try {
    tenants = await fs.readdir(shelfTenantsDir, { withFileTypes: true });
  } catch {
    console.error('The Shelf tenants directory cannot be read.');
    process.exit(2);
  }
  for (const entry of tenants) {
    if (!entry.isDirectory()) continue;
    let journal;
    try {
      journal = JSON.parse(
        await fs.readFile(
          path.join(shelfTenantsDir, entry.name, 'preview-slots.json'),
          'utf8'
        )
      );
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      console.error(
        `The preview journal of tenant ${entry.name} cannot be read.`
      );
      process.exit(2);
    }
    const ids = slotContentIds(journal);
    if (!ids) {
      console.error(
        `The preview journal of tenant ${entry.name} is not in the form ` +
          'this command knows; nothing was changed.'
      );
      process.exit(2);
    }
    copies.set(entry.name, ids);
  }
  return copies;
}

// The files written and the host's lock files the run creates belong to
// whoever runs it; under any other user than the data's owner (root
// included) the host could no longer replace or remove them.
try {
  const owner = (await fs.stat(path.join(dataDir, 'tenants'))).uid;
  if (typeof process.getuid === 'function' && process.getuid() !== owner) {
    console.error(
      "Run this as the user that owns the host's data (the host's service " +
        'user), not as another user or root.'
    );
    process.exit(2);
  }
} catch {
  console.error("The host's data directory has no readable tenants directory.");
  process.exit(2);
}

const built = path.join(repoRoot, 'build/src/root-migration.js');
try {
  await fs.access(built);
} catch (error) {
  console.error(
    error.code === 'ENOENT'
      ? 'Build the host first: npm run build.'
      : 'The host build cannot be read.'
  );
  process.exit(2);
}
// A failure of the build itself is no missing build: it is thrown as it is.
const migration = require(built);

// The pair before anything is created: without it the run writes nothing,
// not even its backup directory.
try {
  await migration.resolveBookRootPair(librariesDir);
  if (apply) migration.assertLockSettings();
} catch (error) {
  console.error(`Nothing was changed: ${error.message}`);
  process.exit(2);
}

const copies = options['--shelf-tenants-dir']
  ? await previewCopies(path.resolve(options['--shelf-tenants-dir']))
  : undefined;
const backupDir = apply ? path.resolve(options['--backup-dir']) : undefined;
if (backupDir) {
  try {
    // A new directory each run: the copies of an earlier run stay as they are.
    await fs.mkdir(backupDir, { recursive: false });
  } catch (error) {
    console.error(
      error.code === 'EEXIST'
        ? 'The backup directory exists already; name a new one.'
        : 'The backup directory cannot be created.'
    );
    process.exit(2);
  }
  // The journal file, and the directory's own entry in its parent, are on
  // the disk before any book changes (the books' copies are synced as they
  // are made). Neither failing has changed anything yet.
  try {
    await fs.writeFile(path.join(backupDir, 'migration.log'), '');
    await migration.syncDirectory(backupDir);
    await migration.syncDirectory(path.dirname(backupDir));
  } catch {
    console.error(
      'The backup directory or its journal file cannot be written; ' +
        'nothing was changed.'
    );
    process.exit(2);
  }
}

// The journal: stdout (failures on stderr) and, on an apply, the run's
// `migration.log` beside its copies, appended line by line as books are
// done, so it is there whatever stops the run. A line that cannot be written
// there fails the run (exit 1) even when every book went well.
const logFile = backupDir ? path.join(backupDir, 'migration.log') : undefined;
let logFailed = false;
let pendingLog = Promise.resolve();
const journal = (entry) => {
  const line = [
    entry.action,
    `tenant=${entry.tenant}`,
    `content=${entry.contentId}`,
    ...(entry.chapters !== undefined ? [`chapters=${entry.chapters}`] : []),
    ...(entry.reason ? [`reason=${entry.reason}`] : [])
  ].join(' ');
  (entry.action === 'failed' ? console.error : console.log)(line);
  if (logFile) {
    pendingLog = pendingLog.then(() =>
      fs.appendFile(logFile, `${line}\n`).catch(() => {
        logFailed = true;
      })
    );
  }
};

let report;
let failure;
try {
  report = await migration.migrateBookRoots({
    dataDir,
    librariesDir,
    apply,
    backupDir,
    skip: copies
      ? (tenant, contentId) => copies.get(tenant)?.has(contentId) ?? false
      : undefined,
    journal
  });
} catch (error) {
  failure = error;
}
await pendingLog.catch(() => {
  logFailed = true;
});
if (logFailed) {
  console.error('The journal file could not be written completely.');
}

// `exitCode`, not `exit()`: stdout may be a pipe still holding the journal.
if (failure) {
  // Before the first book, as every check that can stop a run is: what a
  // book's own failure is, is journalled and the run goes on.
  console.error(`Nothing was changed: ${failure.message}`);
  process.exitCode = 2;
} else {
  console.log(
    `${apply ? 'Applied' : 'Dry run'}: target ${report.pair.book} + ` +
      `${report.pair.column}; stock books ${report.candidates}, ` +
      `${apply ? 'converted' : 'to convert'} ${report.converted}, ` +
      `preview copies left ${report.skipped}, failed ${report.failed}.`
  );
  process.exitCode = report.failed || logFailed ? 1 : 0;
}
