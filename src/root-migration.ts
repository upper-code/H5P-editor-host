import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';

import {
  assertContentJournalConfig,
  withContentLock
} from './content-transactions';
import { numericContentId } from './content-id';
import syncDirectory, { makeDirectory, syncTree } from './durable-write';

export { syncDirectory };
import { assertProcessLockConfig } from './process-lock';
import { BOOK_ROOT } from './root-library';

/**
 * Moves the books stored on the stock `H5P.InteractiveBook` to the book
 * root, `VMB.InteractiveBook` (src/root-library.ts), in place — what the
 * embedder's import does to a stock package (`bookRootPackage` there), done
 * to what is already stored:
 *
 * - `h5p.json`: `mainLibrary` becomes the book root; every
 *   `preloadedDependencies` entry of either pair (`H5P.InteractiveBook`,
 *   `H5P.Column`, `VMB.InteractiveBook`, `VMB.Column`, any version) gives way
 *   to one entry of the newest installed `VMB.InteractiveBook` and one of the
 *   newest installed `VMB.Column` its chapter field accepts; the rest stay.
 * - `content.json`: every chapter (a library object of `chapters`) on
 *   `H5P.Column` or another `VMB.Column` moves to that column. Nested content
 *   is left as it is: the column takes the same content types, and one it
 *   does not accept is what the editor's library check reports when the book
 *   opens (`missingLibraries`).
 *
 * A book is a candidate when its `h5p.json` names `H5P.InteractiveBook`; a
 * converted one does not, so a second run finds nothing to do. Each book is
 * written under the host's exclusive content lock of its tenant — the lock
 * the host's own writers take, across processes — so a running host's saves
 * and reads wait for it: `content.json` first, then `h5p.json`, each through
 * a temporary file renamed over the old one, after a copy of both into the
 * backup directory, synced to the disk first. A crash between the two leaves `h5p.json` on the stock
 * root, so the next run converts the book again (the chapter move repeats as
 * a no-op). The write changes the content's `revision`: an editor that had
 * the book open is refused its next save as changed elsewhere.
 */

/** The stock pair a book is converted from. */
export const LEGACY_BOOK_ROOT = 'H5P.InteractiveBook';
const LEGACY_COLUMN = 'H5P.Column';
export const BOOK_COLUMN = 'VMB.Column';

const UBER_NAME = /^(\S+) (\d+)\.(\d+)$/;
const CHAPTER_LIBRARY = /^([\w.]+)[ -](\d+)\.(\d+)$/;
const LIBRARY_DIR = /^(.+)-(\d+)\.(\d+)$/;

interface Version {
  machineName: string;
  majorVersion: number;
  minorVersion: number;
}

const uber = (v: Version): string =>
  `${v.machineName} ${v.majorVersion}.${v.minorVersion}`;
const newer = (a: Version, b: Version): number =>
  b.majorVersion - a.majorVersion || b.minorVersion - a.minorVersion;

/** The pair a stock book is converted to, `Name major.minor` each. */
export interface BookRootPair {
  book: string;
  column: string;
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

/**
 * The installed versions of `machineName` in a libraries directory, newest
 * first: a `Name-major.minor` directory whose `library.json` names the same
 * library and version (a directory named otherwise is not that library).
 */
async function installedVersions(
  librariesDir: string,
  machineName: string
): Promise<Version[]> {
  const found: Version[] = [];
  let entries;
  try {
    entries = await fs.readdir(librariesDir, { withFileTypes: true });
  } catch (error) {
    // Messages name no path: the command prints them.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('The libraries directory cannot be read.', {
      cause: error
    });
  }
  for (const entry of entries) {
    const match = LIBRARY_DIR.exec(entry.name);
    if (!entry.isDirectory() || !match || match[1] !== machineName) continue;
    try {
      const meta = (await readJson(
        path.join(librariesDir, entry.name, 'library.json')
      )) as Partial<Version>;
      if (
        meta.machineName === machineName &&
        meta.majorVersion === Number(match[2]) &&
        meta.minorVersion === Number(match[3])
      ) {
        found.push({
          machineName,
          majorVersion: meta.majorVersion,
          minorVersion: meta.minorVersion
        });
      }
    } catch {
      // Not a readable library: not installed, as the host would see it.
    }
  }
  return found.sort(newer);
}

/**
 * The options of the book's chapter field: every `library` field inside its
 * top-level `chapters` list — where the chapters a conversion moves are
 * stored — so another library field of the book that happened to name a
 * column cannot pick it. The book has it as a list of a one-field group
 * (`chapters` → `item` → `chapter`), whose value the content stores directly.
 */
function chapterOptions(semantics: unknown): Set<string> {
  const options = new Set<string>();
  const chapters = Array.isArray(semantics)
    ? (semantics as unknown[]).find(
        (field) => isObject(field) && field.name === 'chapters'
      )
    : undefined;
  const pending: unknown[] = isObject(chapters) ? [chapters.field] : [];
  while (pending.length) {
    const field = pending.pop();
    if (!isObject(field)) continue;
    if (field.type === 'library' && Array.isArray(field.options)) {
      for (const option of field.options) {
        const name =
          typeof option === 'string'
            ? option
            : (option as { name?: unknown } | null)?.name;
        if (typeof name === 'string') options.add(name);
      }
    }
    if (Array.isArray(field.fields)) pending.push(...field.fields);
    if (field.field) pending.push(field.field);
  }
  return options;
}

/**
 * The newest installed `VMB.InteractiveBook` and the newest installed
 * `VMB.Column` its semantics accept — the embedder's choice for an import.
 * Throws when there is none: nothing may be written then.
 */
export async function resolveBookRootPair(
  librariesDir: string
): Promise<BookRootPair> {
  const [book] = await installedVersions(librariesDir, BOOK_ROOT);
  if (!book) throw new Error(`${BOOK_ROOT} is not installed.`);
  let semantics;
  try {
    semantics = await readJson(
      path.join(
        librariesDir,
        `${BOOK_ROOT}-${book.majorVersion}.${book.minorVersion}`,
        'semantics.json'
      )
    );
  } catch {
    throw new Error(`${uber(book)} has no readable semantics.`);
  }
  const accepted = chapterOptions(semantics);
  const column = (await installedVersions(librariesDir, BOOK_COLUMN)).find(
    (version) => accepted.has(uber(version))
  );
  if (!column) {
    throw new Error(`${uber(book)} accepts no installed ${BOOK_COLUMN}.`);
  }
  return { book: uber(book), column: uber(column) };
}

function dependency(name: string): Version {
  const [, machineName, major, minor] = UBER_NAME.exec(name) ?? [];
  return {
    machineName,
    majorVersion: Number(major),
    minorVersion: Number(minor)
  };
}

/** Whether a value is a plain JSON object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The converted `h5p.json` and `content.json` of a stock book, and how many
 * chapters moved. Pure; the same as the embedder's import conversion.
 */
export function convertBook(
  metadata: Record<string, unknown>,
  content: Record<string, unknown>,
  pair: BookRootPair
): {
  metadata: Record<string, unknown>;
  content: Record<string, unknown>;
  chapters: number;
} {
  const pairNames = new Set<unknown>([
    LEGACY_BOOK_ROOT,
    LEGACY_COLUMN,
    BOOK_ROOT,
    BOOK_COLUMN
  ]);
  const preloadedDependencies = [
    dependency(pair.book),
    dependency(pair.column),
    ...(Array.isArray(metadata.preloadedDependencies)
      ? metadata.preloadedDependencies.filter(
          (entry: unknown) =>
            !pairNames.has((entry as { machineName?: unknown })?.machineName)
        )
      : [])
  ];
  let moved = 0;
  const chapters = Array.isArray(content.chapters)
    ? content.chapters.map((chapter: unknown) => {
        const library = isObject(chapter) ? chapter.library : undefined;
        // Either spelling h5p-server reads (`Name 1.2`, `Name-1.2`).
        const name =
          typeof library === 'string'
            ? CHAPTER_LIBRARY.exec(library)?.[1]
            : undefined;
        if (name !== LEGACY_COLUMN && name !== BOOK_COLUMN) return chapter;
        if (library !== pair.column) moved += 1;
        return { ...(chapter as object), library: pair.column };
      })
    : content.chapters;
  return {
    metadata: { ...metadata, mainLibrary: BOOK_ROOT, preloadedDependencies },
    content: Array.isArray(content.chapters)
      ? { ...content, chapters }
      : content,
    chapters: moved
  };
}

/**
 * A file replaced through a temporary file in its own directory, with the
 * old file's mode, synced before and after the rename. The new file belongs
 * to whoever runs this: the command refuses any user but the owner of the
 * data (scripts/migrate-root-to-vmb.mjs), so it stays the host's.
 */
async function replaceFile(file: string, text: string): Promise<void> {
  const before = await fs.stat(file);
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${crypto.randomUUID()}.migrate`
  );
  try {
    const handle = await fs.open(temp, 'wx', before.mode & 0o777);
    try {
      await handle.writeFile(text);
      await handle.chmod(before.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  // As the host's own writes do: a filesystem that cannot sync a directory
  // is not an error (durable-write.ts).
  await syncDirectory(path.dirname(file));
}

/** One line of the run's journal: ids and outcomes, never content. */
export interface JournalEntry {
  tenant: string;
  contentId: string;
  action: 'would-convert' | 'converted' | 'skipped-preview' | 'failed';
  /** Chapters moved to the column (a conversion). */
  chapters?: number;
  /** Why a book failed: a fixed reason, never its text. */
  reason?: string;
}

export interface MigrationOptions {
  /** The host's data directory (`H5P_HOST_DATA_DIR`): `tenants/` is in it. */
  dataDir: string;
  /** The installed libraries (`H5P_LIBRARIES_DIR`). */
  librariesDir: string;
  /** Write; otherwise only list what would change. */
  apply: boolean;
  /** Where the copies of each changed book's two files go (apply only). */
  backupDir?: string;
  /** Books left as they are: the embedder's preview copies. */
  skip?: (tenant: string, contentId: string) => boolean;
  journal: (entry: JournalEntry) => void;
}

export interface MigrationReport {
  pair: BookRootPair;
  /** Books on the stock root, preview copies and failures included. */
  candidates: number;
  /** Converted — or, on a dry run, to be converted. */
  converted: number;
  skipped: number;
  failed: number;
}

/** Sorted directory names, or none when the directory does not exist. */
async function names(directory: string): Promise<string[]> {
  try {
    return (await fs.readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('A directory of the data cannot be read.', {
      cause: error
    });
  }
}

class BookError extends Error {}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The lock settings the content lock reads, checked before the first book
 * rather than failing every one of them; the message names the settings,
 * not their values. The command calls it before it creates anything.
 */
export function assertLockSettings(): void {
  try {
    // The wait and the journal's retention (a recovery under the lock
    // prunes the journal), then the lock files' own settings.
    assertContentJournalConfig();
    assertProcessLockConfig();
  } catch (error) {
    throw new Error(
      'A content lock setting of the environment is malformed ' +
        '(H5P_HOST_MUTATION_WAIT_MS, H5P_HOST_OPERATION_RETENTION_MS, ' +
        'H5P_HOST_LOCK_*).',
      { cause: error }
    );
  }
}

/** What became of one book under the lock. */
type Outcome =
  | { kind: 'none' }
  | { kind: 'skipped' }
  | { kind: 'converted'; chapters: number };

/**
 * Runs the migration over every tenant of `dataDir`. The pair is resolved
 * first, so a host without it writes nothing. A book that cannot be read or
 * converted is journalled as `failed` and the run goes on with the others.
 */
export async function migrateBookRoots(
  options: MigrationOptions
): Promise<MigrationReport> {
  const pair = await resolveBookRootPair(options.librariesDir);
  if (options.apply) {
    if (!options.backupDir) {
      throw new Error('A backup directory is required to apply.');
    }
    assertLockSettings();
  }
  const report: MigrationReport = {
    pair,
    candidates: 0,
    converted: 0,
    skipped: 0,
    failed: 0
  };
  const tenantsRoot = path.join(options.dataDir, 'tenants');
  for (const tenant of await names(tenantsRoot)) {
    const contentRoot = path.join(tenantsRoot, tenant, 'content');
    // In numeric order, so the journal reads like the ids. An apply lists
    // them under the tenant's lock: a save the host publishes moves the
    // book's directory aside and back with two renames, and a listing
    // between them would miss the book altogether.
    let ids: string[];
    try {
      const list = async (): Promise<string[]> =>
        (await names(contentRoot))
          .filter((name) => numericContentId.test(name))
          .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
      ids = options.apply
        ? await withContentLock(contentRoot, list, { mode: 'shared' })
        : await list();
    } catch (error) {
      // This tenant only: the others go on.
      report.failed += 1;
      options.journal({
        tenant,
        contentId: '-',
        action: 'failed',
        reason:
          (error as { code?: unknown })?.code === 'content-locked'
            ? 'content-locked'
            : 'content-directory-unreadable'
      });
      continue;
    }
    for (const contentId of ids) {
      const directory = path.join(contentRoot, contentId);
      const fail = (reason: string): void => {
        report.failed += 1;
        options.journal({ tenant, contentId, action: 'failed', reason });
      };
      // A first look without the lock, to pick the candidates; a candidate
      // is read again under the lock before anything is written. A missing
      // `h5p.json` may be a book the host is deleting, or publishing a save
      // of right now: an apply looks again under the lock, which waits for
      // either, and a book gone by then is no book.
      let stock: boolean | 'unknown';
      try {
        let metadata;
        try {
          metadata = await readJson(path.join(directory, 'h5p.json'));
        } catch (error) {
          // A dry run takes no lock: it looks once more after the host's
          // publication would be over, and a book gone by then is no book.
          if (
            options.apply ||
            (error as NodeJS.ErrnoException).code !== 'ENOENT'
          ) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (!(await exists(directory))) continue;
          metadata = await readJson(path.join(directory, 'h5p.json'));
        }
        const mainLibrary = isObject(metadata)
          ? metadata.mainLibrary
          : undefined;
        // Not a book's metadata at all: reported, not passed over.
        if (typeof mainLibrary !== 'string') {
          fail('h5p-json-invalid');
          continue;
        }
        stock = mainLibrary === LEGACY_BOOK_ROOT;
      } catch (error) {
        if (
          !options.apply ||
          (error as NodeJS.ErrnoException).code !== 'ENOENT'
        ) {
          fail(
            error instanceof SyntaxError
              ? 'h5p-json-invalid'
              : 'h5p-json-unreadable'
          );
          continue;
        }
        stock = 'unknown';
      }
      if (!stock) continue;
      // A stock book the first look saw counts, whatever happens to it next
      // (a failure included) unless the second look finds it gone or
      // changed; one the first look missed counts once the second sees it.
      if (stock === true) report.candidates += 1;
      const skip = (): boolean => options.skip?.(tenant, contentId) ?? false;
      if (stock === true && skip()) {
        report.skipped += 1;
        options.journal({ tenant, contentId, action: 'skipped-preview' });
        continue;
      }
      const uncount = (): Outcome => {
        if (stock === true) report.candidates -= 1;
        return { kind: 'none' };
      };
      const convert = async (): Promise<Outcome> => {
        const read = async (name: string): Promise<Record<string, unknown>> => {
          let value: unknown;
          try {
            value = await readJson(path.join(directory, name));
          } catch (error) {
            throw new BookError(
              `${name.replace('.', '-')}-${error instanceof SyntaxError ? 'invalid' : 'unreadable'}`
            );
          }
          if (!isObject(value)) {
            throw new BookError(`${name.replace('.', '-')}-invalid`);
          }
          return value;
        };
        // Deleted since the first look.
        try {
          await fs.stat(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return uncount();
          }
          throw error;
        }
        const metadata = await read('h5p.json');
        // Converted or changed since the first look.
        if (metadata.mainLibrary !== LEGACY_BOOK_ROOT) return uncount();
        if (stock === 'unknown') {
          report.candidates += 1;
          if (skip()) return { kind: 'skipped' };
        }
        const content = await read('content.json');
        const converted = convertBook(metadata, content, pair);
        if (!options.apply) {
          return { kind: 'converted', chapters: converted.chapters };
        }
        // The copies are on the disk before the book changes: they stand in
        // for a transaction's backup.
        const backup = path.join(options.backupDir!, tenant, contentId);
        await makeDirectory(backup);
        for (const name of ['h5p.json', 'content.json']) {
          await fs.copyFile(
            path.join(directory, name),
            path.join(backup, name),
            fs.constants.COPYFILE_EXCL
          );
        }
        await syncTree(backup);
        await replaceFile(
          path.join(directory, 'content.json'),
          JSON.stringify(converted.content)
        );
        await replaceFile(
          path.join(directory, 'h5p.json'),
          JSON.stringify(converted.metadata)
        );
        return { kind: 'converted', chapters: converted.chapters };
      };
      try {
        const outcome = options.apply
          ? await withContentLock(contentRoot, convert)
          : await convert();
        if (outcome.kind === 'skipped') {
          report.skipped += 1;
          options.journal({ tenant, contentId, action: 'skipped-preview' });
        } else if (outcome.kind === 'converted') {
          report.converted += 1;
          options.journal({
            tenant,
            contentId,
            action: options.apply ? 'converted' : 'would-convert',
            chapters: outcome.chapters
          });
        }
      } catch (error) {
        fail(
          error instanceof BookError
            ? error.message
            : (error as { code?: unknown })?.code === 'content-locked'
              ? 'content-locked'
              : 'write-failed'
        );
      }
    }
  }
  return report;
}
