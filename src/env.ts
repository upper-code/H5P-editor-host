/**
 * Numeric configuration read from the environment.
 *
 * Every quantity read through here is a limit — a wait budget, a retention
 * window, an upload ceiling — so a value that is set but is not a number is a
 * deployment mistake, not something to paper over: falling back to the default
 * silently would turn a typo (`H5P_HOST_MUTATION_WAIT_MS=30_000`) into a
 * different limit that nobody notices until it matters. An unset or blank
 * variable takes the documented default; anything else fails the start, where
 * an operator is watching.
 *
 * `integer` is for the counts (cache sizes, file counts) where a fraction is
 * as much a typo as a word is. `max` is for a value with a hard ceiling of its
 * own, such as a timer delay, which Node cuts to 1 ms past 2^31 - 1.
 */
export default function envNumber(
  name: string,
  fallback: number,
  options: { min?: number; max?: number; integer?: boolean } = {}
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  const min = options.min ?? 0;
  const max = options.max ?? Infinity;
  const valid = options.integer
    ? Number.isInteger(value)
    : Number.isFinite(value);
  if (!valid || value < min || value > max) {
    throw new Error(
      `${name} must be ${options.integer ? 'a whole number' : 'a number'} of ` +
        `at least ${min}${max === Infinity ? '' : ` and at most ${max}`} ` +
        `(got '${raw}').`
    );
  }
  return value;
}

/** Larger delays are silently reduced to 1 ms by Node's timers. */
export const maxTimerMs = 2 ** 31 - 1;

/** Zero remains available to callers that use it to disable a timeout. */
export function envTimerMs(
  name: string,
  fallback: number,
  options: { min?: number } = {}
): number {
  return envNumber(name, fallback, { ...options, max: maxTimerMs });
}

/**
 * How long a tenant's content operation queues for its turn, in ms.
 *
 * Read in three places that must agree: the HTTP-level queue (`app.ts`), the
 * content lock (`content-transactions.ts`) and the `Retry-After` of the 503
 * that ends the wait (`errors.ts`). Zero is refused: the lock reads a
 * non-positive budget as "no limit", so a zero would have meant an immediate
 * 503 for a write and an unbounded wait for a read.
 */
export function mutationWaitMs(): number {
  return envTimerMs('H5P_HOST_MUTATION_WAIT_MS', 30_000, { min: 1 });
}

/**
 * The largest single upload the editor accepts, in bytes.
 *
 * Read in three places that must agree: express-fileupload's `limits.fileSize`,
 * which aborts the request, H5P's own `maxFileSize` for archive entries, and
 * the edit model's `maxFileBytes` for the browser's media check. Different
 * defaults would let the browser accept a file the transport then refuses.
 */
export function editorMaxUploadBytes(): number {
  return envNumber('EDITOR_MAX_UPLOAD_BYTES', 256 * 1024 * 1024);
}

/** Absolute size of one saved book, independent of the tenant's quota. */
export function maxBookBytes(): number {
  return envNumber('H5P_HOST_MAX_BOOK_BYTES', 500 * 1024 * 1024, {
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    integer: true
  });
}

/**
 * How many publication exports (preflight, source snapshot, content JSON, an
 * export pinned to a source snapshot) this process runs at once; a tenant
 * gets one of them. Each reads a whole book, and the pinned export also
 * holds its package in a temp file — hundreds of megabytes for a large book
 * — and keeps its slot until its body has been read. The count bounds
 * the disk, I/O and CPU a burst of publications can take; one over it is
 * answered `503 editor-staging-busy` with `Retry-After` instead of queuing.
 */
export function publicationExportSlots(): number {
  return envNumber('H5P_HOST_PUBLICATION_EXPORT_SLOTS', 2, {
    min: 1,
    max: 64,
    integer: true
  });
}

/**
 * The free space a publication export that builds a package (the pinned
 * download) must leave on the volume of the export directory
 * (`<upload staging>/exports`, src/export-files.ts) beside an upper bound of
 * its own package; one that does not fit is refused `503
 * editor-staging-busy` before it writes anything. The volume is read once,
 * then: what other exports are still writing is not counted. The
 * editor service shares its disk with its content and, often, with the
 * embedder and the catalogue, so a publication must not be what fills it.
 * 0 disables the check.
 */
export function exportMinimumFreeBytes(): number {
  return envNumber('H5P_HOST_EXPORT_MIN_FREE_BYTES', 1024 * 1024 * 1024, {
    max: Number.MAX_SAFE_INTEGER,
    integer: true
  });
}

/**
 * How long one publication export (preflight, source snapshot, content JSON,
 * pinned download) may take to hash the snapshot and build its package, in
 * ms; past it the export is told to stop (src/export-reads.ts) and, once it
 * has, the answer is `503 publication-export-timeout`. The embedder's whole
 * publication has its own deadline and sizes its waits on these routes from
 * this value, which `/ready` reports; this one bounds when an abandoned
 * export is told to stop. The answer, its content lock and its slot wait
 * until it has stopped — on a volume that stops answering, until its I/O
 * returns.
 */
export function publicationExportTimeoutMs(): number {
  return envTimerMs('H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS', 300_000, {
    min: 1
  });
}

/**
 * When the temporary-file janitor (src/temp-storage.ts) removes a file — one
 * not written to for `maxAgeMs` — and how often it looks, in ms. A zero in
 * either turns the janitor off.
 *
 * The janitor also sweeps the export directory, by modification time, and an
 * export that waits on a slow read writes nothing meanwhile. With a lifetime
 * below the publication export timeout it could therefore remove the package
 * of an export that is still running, which then answers `500` instead of the
 * package. A publication export stops at its timeout, so a lifetime of at
 * least that long cannot expire under one; a shorter one stops the start
 * while the janitor runs. A plain download has no deadline of its own: the
 * default lifetime of two hours is what covers it.
 */
export function temporaryFileSweep(): { maxAgeMs: number; intervalMs: number } {
  const maxAgeMs = envNumber('H5P_HOST_TEMP_FILE_LIFETIME_MS', 120 * 60 * 1000);
  const intervalMs = envTimerMs(
    'H5P_HOST_TEMP_SWEEP_INTERVAL_MS',
    15 * 60 * 1000
  );
  const exportTimeoutMs = publicationExportTimeoutMs();
  if (maxAgeMs > 0 && intervalMs > 0 && maxAgeMs < exportTimeoutMs) {
    throw new Error(
      `H5P_HOST_TEMP_FILE_LIFETIME_MS (${maxAgeMs}) must be at least ` +
        `H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS (${exportTimeoutMs}): the ` +
        'temporary-file janitor could remove the package of a publication ' +
        'export that is still running. Raise the lifetime or lower the ' +
        'timeout.'
    );
  }
  return { maxAgeMs, intervalMs };
}
