import { mutationWaitMs } from './env';

export interface HostErrorOptions {
  /**
   * A stable, machine-readable label a caller can branch on without parsing
   * `message`. Set only on the error classes whose text is safe to relay to
   * an embedder even at 5xx (see `createErrorHandler` in `app.ts`) — an
   * ordinary internal 500 carries none, and stays masked.
   */
  code?: string;
  /** Seconds after which retrying is worth trying again; becomes `Retry-After`. */
  retryAfterSeconds?: number;
}

/**
 * What a 5xx answer says in place of an internal error's own text, which may
 * carry paths and other internals (see `createErrorHandler` in `app.ts`).
 */
export const maskedServerErrorMessage = 'Editor service request failed.';

export default class HostError extends Error {
  public statusCode: number;

  public code?: string;

  public retryAfterSeconds?: number;

  constructor(
    message: string,
    statusCode = 500,
    options: HostErrorOptions = {}
  ) {
    super(message);
    this.name = 'HostError';
    this.statusCode = statusCode;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * The answer to a caller that queued for a tenant's content lock for its whole
 * budget and never got it. A 503 rather than a 409: nothing is wrong with the
 * request, something else simply held the tenant for too long, and retrying is
 * the right thing to do.
 *
 * It lives here rather than beside the lock because both halves of the lock —
 * the in-process queue in `content-transactions` and the cross-process files
 * in `process-lock` — time out with it, and the latter must not import the
 * former.
 */
export class ContentLockTimeout extends HostError {
  public constructor() {
    super('Another change to this content is still running. Try again.', 503, {
      code: 'content-locked',
      // The same budget the queue and the lock file wait out, rounded up: a
      // caller that comes back once that has elapsed finds the holder gone
      // rather than retrying into the same wait.
      retryAfterSeconds: Math.ceil(mutationWaitMs() / 1000)
    });
  }
}

/**
 * The code of the `404` a content route answers for an id the tenant does not
 * hold. Contract: the embedder tells "the host has no such content" from
 * every other 404 — an unknown route answers one without a `code` — by it
 * (docs/USAGE.md, the `DELETE /api/v1/content/:contentId` item), so it
 * changes only together with the embedder.
 */
export const CONTENT_NOT_FOUND_CODE = 'content-not-found';

/**
 * The one "no such content" answer: `404`, `Content not found.` and the code
 * above — what `mutateContent` (content-transactions.ts, which is what a
 * delete of an unknown id answers), the routes of app.ts and
 * `mapContentNotFound` all throw.
 */
export function contentNotFound(): HostError {
  return new HostError('Content not found.', 404, {
    code: CONTENT_NOT_FOUND_CODE
  });
}

/**
 * Normalizes a "content missing" failure into a clean 404. h5p-server signals a
 * missing content id with an `H5pError` whose `.message` is a raw, unlocalized
 * error id (e.g. `content-file-missing (filename: h5p.json, contentId: 5)`) that
 * the error handler would otherwise echo to the client. Every content route that
 * can hit a missing id passes its error through here so the response is a uniform
 * `Content not found.` (`contentNotFound` above) instead of leaking h5p-server's
 * internal error ids.
 */
export function mapContentNotFound(error: unknown): unknown {
  if ((error as { httpStatusCode?: number })?.httpStatusCode === 404) {
    return contentNotFound();
  }
  return error;
}
