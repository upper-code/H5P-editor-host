import { AsyncLocalStorage } from 'async_hooks';

/**
 * The files one export has opened through h5p-server's storages, and the way
 * to stop them all when the export fails or is cancelled.
 *
 * h5p-server's exporter opens every content and library file with
 * `getFileStream` and hands the stream to its ZIP writer (yazl), which pipes
 * it without listening for `error`. A file that fails to read — a disk error,
 * or a file a save removed between `fileExists` and `open` — would then emit
 * an `error` nobody handles and bring the whole process down, and a stream it
 * has opened but not reached yet would keep its descriptor open for good once
 * the ZIP stalled. The exporter itself offers no way to stop it.
 *
 * `guardExportReads` wraps the `getFileStream` of an editor's content storage
 * and library manager once; the wrapper does nothing outside an export.
 * Inside `ExportReads.run` (an AsyncLocalStorage context, so concurrent
 * exports and other readers of the same shared objects are told apart), every
 * stream the exporter opens is tracked: an `error` on any of them fails the
 * export instead of the process, and a failure — that error, a cancellation,
 * the output's own error — destroys every stream still open and refuses any
 * the exporter asks for afterwards, so the exporter ends promptly and closes
 * nothing late. The caller keeps the content lock until it has ended.
 */
interface TrackedStream {
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  destroy(error?: Error): unknown;
}

interface StreamSource {
  getFileStream(...args: never[]): Promise<unknown>;
}

const current = new AsyncLocalStorage<ExportReads>();

export class ExportReads {
  private readonly open = new Set<TrackedStream>();

  private failure: Error | undefined;

  /** `onFail` runs once, on the first failure, after the streams are gone. */
  public constructor(private readonly onFail: (reason: Error) => void) {}

  /** Why the export failed, once it has. */
  public get reason(): Error | undefined {
    return this.failure;
  }

  /** Runs `work` (the exporter) with its file reads tracked by this. */
  public run<T>(work: () => Promise<T>): Promise<T> {
    return current.run(this, work);
  }

  /**
   * Fails the export: every stream it still has open is destroyed with
   * `reason` (so a reader that waits for its end, like h5p-server's
   * `streamToString`, is answered rather than left waiting), and the next
   * `getFileStream` throws it.
   */
  public fail(reason: Error): void {
    if (this.failure) return;
    this.failure = reason;
    const streams = [...this.open];
    this.open.clear();
    streams.forEach((stream) => stream.destroy(reason));
    this.onFail(reason);
  }

  public track<T extends TrackedStream>(stream: T): T {
    // Always a listener: an error after the failure, or one raised by the
    // destroy above, is observed here and never reaches the process.
    stream.on('error', (error) => this.fail(error));
    if (this.failure) {
      stream.destroy(this.failure);
      throw this.failure;
    }
    this.open.add(stream);
    stream.once('close', () => this.open.delete(stream));
    return stream;
  }
}

/** Marks the wrapper below on the function itself. */
const wrapper = Symbol('export-reads');

/**
 * Wraps `source.getFileStream` (a content storage or a library manager) so
 * that an export running in `ExportReads.run` tracks what it opens. Wraps
 * the method the object has now, unless that is this wrapper already; a
 * content storage is a Proxy without a `set` or `getOwnPropertyDescriptor`
 * trap (content-transactions.ts), so the wrapper lands on, and is found on,
 * its target. Outside an export the original runs untouched.
 */
export function guardExportReads(source: StreamSource | undefined): void {
  // An editor without a storage of its own (a stub) has nothing to guard.
  if (typeof source?.getFileStream !== 'function') return;
  const own = Object.getOwnPropertyDescriptor(source, 'getFileStream')
    ?.value as { [wrapper]?: true } | undefined;
  if (own?.[wrapper]) return;
  const original = source.getFileStream as (
    ...args: unknown[]
  ) => Promise<TrackedStream>;
  const wrapped = async function (this: unknown, ...args: unknown[]) {
    const reads = current.getStore();
    if (!reads) return original.apply(this, args);
    if (reads.reason) throw reads.reason;
    return reads.track(await original.apply(this, args));
  };
  Object.defineProperty(wrapped, wrapper, { value: true });
  (source as { getFileStream: unknown }).getFileStream = wrapped;
}
