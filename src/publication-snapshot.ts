import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import type { H5PEditor, ILibraryName, IUser } from '@lumieducation/h5p-server';
import { LibraryName } from '@lumieducation/h5p-server';
import DependencyGetter from '@lumieducation/h5p-server/build/src/DependencyGetter';
import { ContentFileScanner } from '@lumieducation/h5p-server/build/src/ContentFileScanner';
import FilenameGenerator from '@lumieducation/h5p-server/build/src/helpers/FilenameGenerator';
import { generalizedSanitizeFilename } from '@lumieducation/h5p-server/build/src/implementation/utils';

import HostError from './errors';
import {
  CONTENT_JSON_ENTRY,
  FingerprintBuilder,
  H5P_JSON_ENTRY,
  MAX_H5P_JSON_BYTES,
  PackageFingerprintError
} from './archive-fingerprint';
import { uninstalledLibraries } from './library-resolution';

/**
 * The publication snapshot of one stored content: what a catalogue
 * publication is pinned to between the embedder's preflight and the export it
 * sends on (docs/USAGE.md, "Publication snapshot").
 *
 * The content `revision` covers `h5p.json` and `content.json` alone, so a
 * media file replaced under the same parameters — or a library whose bytes
 * changed while its version did not — would slip past it: the preflight would
 * have measured one package and the export would send another. The source
 * snapshot token closes that gap. It hashes everything the export reads:
 * both JSON files, every file h5p-server's content storage lists for the
 * content (the media, files kept for an encrypted exam) and every file of
 * every library the export packs, chosen exactly as h5p-server's exporter
 * chooses them — and the versions of this host and of h5p-server, whose code
 * turns those files into the package. It is computed from those inputs
 * rather than from an exported archive because the export is not
 * byte-stable: h5p-server gives a referenced content path of 255 characters
 * or more a random short name on every export.
 *
 * Every caller holds the content lock (shared) while computing it and while
 * exporting, so the two read one stored state. Libraries have no lock: this
 * host never installs or updates one while it runs (src/h5p/editor.ts), and a
 * replacement provisioned with the host stopped changes the token.
 *
 * Policy 2 (2026-11-14) added the versions line; policy 1 tokens were never
 * stored anywhere, so nothing reads them any more.
 */
export const SNAPSHOT_POLICY_VERSION = 2;

/** The shape of a source snapshot token of this policy version. */
export const snapshotTokenPattern = /^sst2:[0-9a-f]{64}$/;

const h5pServer = path.dirname(
  require.resolve('@lumieducation/h5p-server/package.json')
);

export function versionIn(directory: string): string {
  const file = path.join(directory, 'package.json');
  try {
    const { version } = JSON.parse(fsSync.readFileSync(file, 'utf8')) as {
      version?: unknown;
    };
    if (typeof version === 'string' && version) return version;
  } catch (error) {
    throw new Error(
      `The publication snapshot cannot read the version in ${file}: ` +
        `${(error as Error).message}`,
      { cause: error }
    );
  }
  throw new Error(`${file} names no version.`);
}

/**
 * The manifest line of the code that writes the package: an upgrade of this
 * host or of h5p-server between a preflight and its export may write other
 * bytes from the same files, so it is part of the snapshot. `build/src` →
 * the repository root.
 */
export const exporterVersionsLine = JSON.stringify([
  'exporter',
  `h5p-editor-host@${versionIn(path.join(__dirname, '..', '..'))}`,
  `h5p-server@${versionIn(h5pServer)}`
]);

/** One file of the snapshot, by its name in the package. */
export interface SnapshotEntry {
  /**
   * `h5p.json`, `content/<file>` for a content file (`content/content.json`
   * included) or `<Library-M.m>/<file>` for a library file — the name the
   * exporter gives it, except for a content path it renames (a referenced
   * one of 255 characters or more, given a random short name on every
   * export).
   */
  name: string;
  /** The stored file's size and SHA-256 (hex). */
  size: number;
  sha256: string;
}

export interface SourceSnapshot {
  /** `sst2:` + SHA-256 of the sorted manifest of content and library files. */
  token: string;
  /** SHA-256 (hex) of the library half of that manifest alone. */
  libraryManifestHash: string;
  /** The files the token covers, sorted by name. */
  entries: SnapshotEntry[];
  /** Their names, sorted. */
  paths: string[];
  /** Bytes of all those files together. */
  inputBytes: number;
}

/**
 * What a source save (stage H) learns of one stored state: answered by a
 * mutation asked for it and by `GET /api/v1/content/:id/source-snapshot`
 * (docs/USAGE.md, "Source snapshot").
 */
export interface SourceSnapshotDescription {
  contentId: string;
  /** The content revision of that state. */
  revision: string;
  /** Its book id (book-id.ts), `null` when missing or not valid. */
  bookId: string | null;
  title: string | null;
  mainLibrary: string | null;
  /** The content directory's size, as a save's `savedBytes` measures it. */
  contentBytes: number;
  sourceSnapshotToken: string;
  snapshotPolicyVersion: number;
  libraryManifestHash: string;
  /** The version of `libraryManifestHash`: that of the snapshot policy. */
  libraryManifestVersion: number;
  /** An upper bound of the pinned download's size (its exact one: its `Content-Length`). */
  exportSizeBound: number;
}

/**
 * A safe upper bound of a ZIP of `inflatedBytes` in entries named `names`:
 * the input bytes (deflate never grows them by more than a small fraction)
 * and per entry its local and central headers, a data descriptor, ZIP64
 * extras and the name twice.
 */
function packageSizeBound(inflatedBytes: number, names: string[]): number {
  const entries = names.reduce(
    (sum, name) => sum + 256 + 2 * Buffer.byteLength(name),
    0
  );
  return inflatedBytes + Math.ceil(inflatedBytes / 500) + entries;
}

/**
 * A safe upper bound of the ZIP an export of `snapshot` writes, with a margin
 * for `h5p.json` and `content.json`, which the exporter writes re-serialized
 * rather than copied (`JSON.stringify` writes `1e5` as `100000`).
 */
export function exportSizeBound(snapshot: SourceSnapshot): number {
  return (
    packageSizeBound(snapshot.inputBytes, snapshot.paths) + 4 * 1024 * 1024
  );
}

/** The size and SHA-256 of a stream's bytes. */
class Measure extends Writable {
  public size = 0;

  private readonly hash = crypto.createHash('sha256');

  public _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.size += chunk.length;
    this.hash.update(chunk);
    callback();
  }

  public sha256(): string {
    return this.hash.digest('hex');
  }
}

async function measure(
  source: NodeJS.ReadableStream,
  signal?: AbortSignal
): Promise<{ size: number; sha256: string }> {
  const sink = new Measure();
  await pipeline(source, sink, { signal });
  return { size: sink.size, sha256: sink.sha256() };
}

/** The dependency lists of a parsed `h5p.json`, as the exporter reads them. */
function exportedDependencies(metadata: unknown): ILibraryName[] {
  const record =
    metadata !== null && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)
      : {};
  const list = (value: unknown) =>
    Array.isArray(value) ? (value as ILibraryName[]) : [];
  return [
    ...list(record.preloadedDependencies),
    ...list(record.editorDependencies),
    ...list(record.dynamicDependencies)
  ];
}

/**
 * A file name the package cannot carry as it is: h5p-server's ZIP writer
 * turns a backslash into a `/`, so `a\b.png` would be published as
 * `a/b.png` — another file than the snapshot names, and a duplicate when
 * both exist. Refused rather than mirrored.
 */
function assertPackageName(name: string): void {
  if (name.includes('\\')) {
    throw new PackageFingerprintError(
      'A file of the book has a backslash in its name, which the package ' +
        'cannot carry. Rename or remove the file.'
    );
  }
}

/**
 * The source snapshot of `<contentRoot>/<contentId>`. The caller holds the
 * content lock and has read the content through h5p-server already, which
 * answers unknown content and JSON it cannot parse; an `h5p.json` that is not
 * JSON is refused here all the same. The content files are the ones
 * h5p-server's content storage lists — exactly those its exporter packs.
 */
export async function sourceSnapshot(
  editor: Pick<H5PEditor, 'libraryManager' | 'contentStorage'>,
  contentRoot: string,
  contentId: string,
  signal?: AbortSignal,
  user?: IUser
): Promise<SourceSnapshot> {
  const directory = path.join(contentRoot, contentId);
  const lines: string[] = [];
  const entries: SnapshotEntry[] = [];
  let inputBytes = 0;
  // The file storage reads no user; the exporter passes its own.
  const listed = await editor.contentStorage.listFiles(
    contentId,
    user as IUser
  );
  for (const file of [H5P_JSON_ENTRY, 'content.json', ...listed]) {
    assertPackageName(file);
    signal?.throwIfAborted();
    const { size, sha256 } = await measure(
      fsSync.createReadStream(path.join(directory, file)),
      signal
    );
    lines.push(JSON.stringify(['content', file, size, sha256]));
    inputBytes += size;
    entries.push({
      name: file === H5P_JSON_ENTRY ? file : `content/${file}`,
      size,
      sha256
    });
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(
      await fs.readFile(path.join(directory, H5P_JSON_ENTRY), 'utf8')
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new PackageFingerprintError('h5p.json is not valid JSON.');
    }
    throw error;
  }
  // The libraries h5p-server's PackageExporter packs (`addLibraryFiles`): the
  // tree under all three dependency lists, editor and preloaded alike. It
  // skips a library that is not installed; the caller refuses the ones the
  // content itself names first (`assertPublishableLibraries`).
  const libraries = await new DependencyGetter(
    editor.libraryManager.libraryStorage
  ).getDependentLibraries(exportedDependencies(metadata), {
    editor: true,
    preloaded: true
  });
  const libraryLines: string[] = [];
  for (const library of libraries) {
    const name = LibraryName.toUberName(library);
    for (const file of await editor.libraryManager.listFiles(library)) {
      assertPackageName(file);
      signal?.throwIfAborted();
      const { size, sha256 } = await measure(
        await editor.libraryManager.getFileStream(library, file),
        signal
      );
      libraryLines.push(JSON.stringify(['library', name, file, size, sha256]));
      inputBytes += size;
      entries.push({ name: `${name}/${file}`, size, sha256 });
    }
  }
  const digest = (manifest: string[]) =>
    crypto
      .createHash('sha256')
      .update(
        manifest
          .sort()
          .map((line) => `${line}\n`)
          .join('')
      )
      .digest('hex');
  entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  return {
    token: `sst2:${digest([...lines, ...libraryLines, exporterVersionsLine])}`,
    libraryManifestHash: digest(libraryLines),
    entries,
    paths: entries.map((entry) => entry.name),
    inputBytes
  };
}

/** What the exporter reads of `h5p.json`. */
interface ExportedMetadata {
  mainLibrary?: string;
  preloadedDependencies?: ILibraryName[];
}

/**
 * Whether h5p-server accepts `value`, as it is, as a library name everywhere
 * the export uses it: its dependency walk builds a `LibraryName` of every
 * entry (which validates the machine name and that the versions are numbers,
 * numeric strings allowed), and the uber names it and this host write of an
 * entry must match their own pattern (`Name-1.2`, `Name 1.2`: whole,
 * non-negative versions). Anything either refuses would fail the export
 * with a bare error.
 */
function isLibraryName(value: unknown): value is ILibraryName {
  if (value === null || typeof value !== 'object') return false;
  const name = value as ILibraryName;
  if (typeof name.machineName !== 'string') return false;
  try {
    void new LibraryName(
      name.machineName,
      name.majorVersion,
      name.minorVersion
    );
    LibraryName.toUberName(name);
    LibraryName.toUberName(name, { useWhitespace: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The main library's entry among the preloaded dependencies, as h5p-server's
 * exporter looks it up — after `assertPublishableLibraries` has checked the
 * shape it relies on.
 */
function mainDependencyOf(metadata: ExportedMetadata): ILibraryName {
  return (metadata.preloadedDependencies ?? []).find(
    (dependency) => dependency.machineName === metadata.mainLibrary
  )!;
}

/**
 * Refuses a publication of content whose `h5p.json` is not what h5p-server's
 * exporter can work with (`422 publication-package-invalid`): not an object,
 * a dependency list that is not a list of library names (it walks all
 * three), or a main library missing from the preloaded dependencies (it
 * scans the parameters with that library). Then refuses one whose main
 * library or a library nested in its parameters is not installed (`422
 * library-missing`: the exporter cannot read its semantics and would fail
 * with a bare 404, which reads as "content not found").
 */
export async function assertPublishableLibraries(
  editor: H5PEditor,
  metadata: unknown,
  parameters: unknown
): Promise<void> {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    throw new PackageFingerprintError("The book's h5p.json is not an object.");
  }
  const record = metadata as Record<string, unknown>;
  for (const key of [
    'preloadedDependencies',
    'editorDependencies',
    'dynamicDependencies'
  ]) {
    const list = record[key];
    if (key !== 'preloadedDependencies' && list === undefined) continue;
    if (!Array.isArray(list) || !list.every(isLibraryName)) {
      throw new PackageFingerprintError(
        `The book's h5p.json has a ${key} that is not a list of libraries.`
      );
    }
  }
  const main = mainDependencyOf(metadata as ExportedMetadata);
  if (!main) {
    throw new PackageFingerprintError(
      "The book's h5p.json does not list its main library among its " +
        'dependencies.'
    );
  }
  const missing = await uninstalledLibraries(
    editor,
    LibraryName.toUberName(main, { useWhitespace: true }),
    parameters
  );
  if (missing.length === 0) return;
  throw new HostError(
    'The book uses libraries that are not installed on this host: ' +
      `${missing.map((entry) => entry.library).join(', ')}. It cannot be ` +
      'published until they are.',
    422,
    { code: 'library-missing' }
  );
}

/**
 * The outer-package limits of the catalogue's `ArchiveReadPolicy` version 1
 * (provisional values, fixed there by its corpus dry-run). Advisory here: the
 * catalogue measures every package itself and is the authority; the preflight
 * names a limit the export already exceeds so the embedder need not send it.
 * Raw archives (`vmbraw`) are not unpacked here, so the total is a lower bound.
 */
export const archiveReadPolicy = {
  version: 1,
  maxEntries: 20_000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalInflatedBytes: 2 * 1024 * 1024 * 1024,
  maxContentJsonBytes: 20 * 1024 * 1024,
  maxPathDepth: 32,
  maxPathLength: 512,
  maxTotalPathLength: 4 * 1024 * 1024
};

/**
 * The names of the `ArchiveReadPolicy` limits a package of these file entries
 * exceeds (a ZIP the host writes has no directory entries).
 */
function exceededLimitsOf(
  files: { name: string; size: number }[],
  contentJsonBytes: number
): string[] {
  const policy = archiveReadPolicy;
  const exceeded = new Set<string>();
  let inflated = 0;
  let totalPathLength = 0;
  for (const { name, size } of files) {
    inflated += size;
    totalPathLength += name.length;
    if (size > policy.maxEntryBytes) exceeded.add('MaxEntryBytes');
    if (name.split('/').length > policy.maxPathDepth) {
      exceeded.add('MaxPathDepth');
    }
    if (name.length > policy.maxPathLength) exceeded.add('MaxPathLength');
  }
  if (files.length > policy.maxEntries) exceeded.add('MaxEntries');
  if (inflated > policy.maxTotalInflatedBytes) {
    exceeded.add('MaxTotalInflatedBytes');
  }
  if (contentJsonBytes > policy.maxContentJsonBytes) {
    exceeded.add('MaxContentJsonBytes');
  }
  if (totalPathLength > policy.maxTotalPathLength) {
    exceeded.add('MaxTotalPathLength');
  }
  return [...exceeded].sort();
}

/**
 * Whether the parameters have a root `vmbExam` key: an encrypted exam, which
 * the catalogue refuses to publish (it is a copy of a published exam book)
 * and which keeps a publication from being content-only.
 */
function hasRootVmbExam(parameters: unknown): boolean {
  return (
    parameters !== null &&
    typeof parameters === 'object' &&
    !Array.isArray(parameters) &&
    Object.prototype.hasOwnProperty.call(parameters, 'vmbExam')
  );
}

export interface SnapshotAnalysis {
  /**
   * The archive fingerprint (archive-fingerprint.ts) the export of the
   * snapshot has, `null` when the export renames a file of it (then each
   * export has another one).
   */
  sourceArchiveFingerprint: string | null;
  /** Whether the export keeps every file of the snapshot under its name. */
  fingerprintStable: boolean;
  /** An upper bound of the package's size, in bytes. */
  exportSizeBound: number;
  entryCount: number;
  inflatedBytes: number;
  /**
   * `content/content.json` as the export writes it, byte for byte:
   * h5p-server's exporter (`createContentFileStream`) writes
   * `JSON.stringify` of the parameters its content storage parsed, after
   * its `shortenFilenames` changed them. The content JSON route answers
   * these bytes without building a package;
   * test/publication-snapshot.test.js compares them with the entry of a
   * real export. Where the export renames a referenced path, each export
   * writes another random name there and so do these bytes: a file of the
   * snapshot renamed so leaves the route nothing to answer (no stable
   * fingerprint), a reference to a path that is no file does not.
   */
  contentJson: Buffer;
  contentJsonBytes: number;
  rootVmbExam: boolean;
  /** Names of the `ArchiveReadPolicy` limits the package exceeds. */
  exceededLimits: string[];
}

/**
 * What the export of `snapshot` would be — its archive fingerprint, entries,
 * sizes and the catalogue limits it exceeds — without building it. The
 * exporter (h5p-server's PackageExporter) writes `h5p.json` and
 * `content/content.json` as `JSON.stringify` of the parsed stored files
 * (`metadata`, `parameters`: as its content storage parses them), copies
 * every other content and library file byte for byte under the name the
 * snapshot gives it, and adds no directory entries — so the fingerprint
 * follows from the snapshot's per-file hashes and the canonical form of that
 * re-serialized `h5p.json`. The one exception: a content path the parameters
 * reference with `exportMaxContentPathLength` (255) characters or more gets a
 * new name on every export (`shortenFilenames`), and the parameters point to
 * it. Those are renamed here with h5p-server's own functions, so the names,
 * their lengths and `content.json` are the export's — only the random 8
 * characters of each new name differ, and with them the fingerprint, which is
 * then not offered. `parameters` is changed as the exporter changes it, and
 * serialized after that. Tests pin all this against the real exporter
 * (test/publication-snapshot.test.js). The caller has passed `metadata`
 * through `assertPublishableLibraries`.
 */
export async function analyzeSnapshot(
  editor: Pick<H5PEditor, 'libraryManager'> & {
    config?: { exportMaxContentPathLength?: number };
  },
  snapshot: SourceSnapshot,
  metadata: ExportedMetadata,
  parameters: unknown
): Promise<SnapshotAnalysis> {
  const exportedH5pJson = Buffer.from(JSON.stringify(metadata), 'utf8');
  if (exportedH5pJson.length > MAX_H5P_JSON_BYTES) {
    throw new PackageFingerprintError(
      'h5p.json is larger than the catalogue reads (1 MiB).'
    );
  }
  // The exporter's `shortenFilenames`: the references at or over its limit,
  // found by the same scanner from the same library, renamed the same way
  // (the random part has a fixed length), the parameters pointed to the new
  // name; for a path referenced twice the last name wins, as there.
  const maxPathLength = editor.config?.exportMaxContentPathLength ?? 255;
  const references = await new ContentFileScanner(
    editor.libraryManager
  ).scanForFiles(parameters, mainDependencyOf(metadata));
  const renamedTo = new Map<string, string>();
  for (const reference of references) {
    if (reference.filePath.length < maxPathLength) continue;
    const renamed = await FilenameGenerator(
      reference.filePath,
      (name) =>
        generalizedSanitizeFilename(name, new RegExp(''), maxPathLength - 17),
      async () => false
    );
    renamedTo.set(`content/${reference.filePath}`, `content/${renamed}`);
    reference.context.params.path = renamed;
  }
  const contentJson = Buffer.from(JSON.stringify(parameters), 'utf8');
  const contentJsonBytes = contentJson.length;
  const builder = new FingerprintBuilder();
  const files: { name: string; size: number }[] = [];
  for (const entry of snapshot.entries) {
    if (entry.name === H5P_JSON_ENTRY) {
      builder.addH5pJson(exportedH5pJson);
      files.push({ name: entry.name, size: exportedH5pJson.length });
    } else if (entry.name === CONTENT_JSON_ENTRY) {
      files.push({ name: entry.name, size: contentJsonBytes });
    } else {
      builder.add(entry.name, entry.size, entry.sha256);
      files.push({
        name: renamedTo.get(entry.name) ?? entry.name,
        size: entry.size
      });
    }
  }
  // Stable when no file of the package is renamed (a renamed reference to a
  // path that is no file changes only content.json, which does not count).
  const fingerprintStable = !snapshot.entries.some((entry) =>
    renamedTo.has(entry.name)
  );
  const inflatedBytes = files.reduce((sum, file) => sum + file.size, 0);
  return {
    sourceArchiveFingerprint: fingerprintStable ? builder.build() : null,
    fingerprintStable,
    exportSizeBound: packageSizeBound(
      inflatedBytes,
      files.map((file) => file.name)
    ),
    entryCount: files.length,
    inflatedBytes,
    contentJson,
    contentJsonBytes,
    rootVmbExam: hasRootVmbExam(parameters),
    exceededLimits: exceededLimitsOf(files, contentJsonBytes)
  };
}
