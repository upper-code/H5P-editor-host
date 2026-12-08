import path from 'path';
import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import { finished, pipeline } from 'stream/promises';
import type { Logger } from 'pino';
import express, { NextFunction, Request, Response } from 'express';
import type { IContentMetadata } from '@lumieducation/h5p-server';
import fileUpload, { UploadedFile } from 'express-fileupload';
import { bookSizeLimits } from './book-size';
import { requestLanguageFromUrl } from './language';
import { checkMediaSize } from './media-size';

import {
  GENERATION_REASON,
  mutateContent,
  contentRevision,
  withContentLock,
  readOperation,
  acknowledgeOperation,
  pendingOperations,
  listContent,
  storedBookId,
  type MutationResult
} from './content-transactions';
import envNumber, {
  editorMaxUploadBytes,
  envTimerMs,
  exportMinimumFreeBytes,
  mutationWaitMs as readMutationWaitMs,
  publicationExportSlots,
  publicationExportTimeoutMs
} from './env';
import HostError, {
  ContentLockTimeout,
  contentNotFound,
  mapContentNotFound,
  maskedServerErrorMessage
} from './errors';
import TenantManager, {
  HostTenant,
  distributorIdPattern
} from './tenant-manager';
import resolveLibraries, { containerLibraries } from './library-resolution';
import { directorySize, TempReservations } from './temp-storage';
import {
  assertUploadedImagesSafe,
  assertTemporaryUploadAllowed,
  assertUploadAllowed,
  mayDisplayInline
} from './upload-guard';
import {
  numericContentId,
  assertContentId,
  isSafeH5pSubPath
} from './content-id';
import getUbernameFromH5pJson from './h5p/ubername';
import { contentUserDataStub } from './h5p/user-data-stub';
import {
  legacyLibraryList,
  rejectRemoteCatalogueActions
} from './h5p/offline-ajax';
import maskRouterServerErrors from './h5p/router-errors';
import {
  editContent,
  saveBookId,
  saveEditorContent,
  saveOutdatedPackage
} from './routes/content';
import { parsePasteSourcesHeader } from './paste-sources';
import {
  bookIdHeader,
  bookIdMode,
  bookIdOf,
  bookIdOfMetadata
} from './book-id';
import {
  hiddenContentEntries,
  packageImport,
  type PackageImport
} from './h5p/whole-package';
import { keepOutdatedHeader, keepOutdatedValue } from './h5p/outdated-package';
import {
  RawArchives,
  rawArchiveLimits,
  removeRawArchives
} from './raw-archives';
import renderContent from './routes/player-html';
import { h5pHostRoutePrefix } from './route-prefix';
import { createLicensesHandler } from './licenses';
import { savePayload } from './save-payload';
import {
  FINGERPRINT_POLICY_VERSION,
  PackageFingerprintError,
  fingerprintPattern
} from './archive-fingerprint';
import {
  SNAPSHOT_POLICY_VERSION,
  type SnapshotAnalysis,
  type SourceSnapshot,
  type SourceSnapshotDescription,
  analyzeSnapshot,
  archiveReadPolicy,
  assertPublishableLibraries,
  exportSizeBound,
  snapshotTokenPattern,
  sourceSnapshot
} from './publication-snapshot';
import { ExportReads, guardExportReads } from './export-reads';
import {
  ensureExportDirectory,
  exportDirectoryOf,
  exportFileName,
  isOutOfSpace,
  sweepExportFiles
} from './export-files';
import ckeditorSource from '../sources/ckeditor5-source.json';

interface HostRequest<P = Request['params']> extends Request<P> {
  tenant: HostTenant;
  ctx: HostTenant['context'];
  user: HostTenant['user'];
  language: string;
  languages: string[];
  log: Logger;
  /**
   * Epoch ms after which this mutating request gives up, set when it arrived at
   * the per-tenant queue (`tenantLock`). One budget covers the whole wait: the
   * queue and the content lock inside `mutateContent` share it, so a save
   * answers within `H5P_HOST_MUTATION_WAIT_MS` instead of waiting that long in
   * each in turn.
   *
   * The mutating routes consume it: those that go on to `mutateContent`, and
   * `ack`, which takes the content lock too so a prune cannot delete a receipt
   * it is settling. Both thread the remaining budget on so the whole wait stays
   * within `H5P_HOST_MUTATION_WAIT_MS`.
   */
  mutationDeadline?: number;
}

function uploadedFile(req: Request): UploadedFile {
  const candidate = req.files?.file;
  if (!candidate || Array.isArray(candidate)) {
    throw new HostError('Exactly one file is required.', 400);
  }
  return candidate;
}

function uploadedFiles(req: Request): UploadedFile[] {
  return Object.values(
    (req.files || {}) as Record<string, UploadedFile | UploadedFile[]>
  ).flat();
}

/**
 * Runs `done` once the answer is written or the connection is gone, whichever
 * happens first: `close` fires when the response completes and when the socket
 * is dropped, while the wrapped `end` releases as soon as the answer is
 * written, without waiting for the socket. Both fire on a normal response, so
 * the call is made once — which is what lets a caller hand in something that
 * is not a promise resolve.
 */
function whenResponseSettled(res: Response, done: () => void): void {
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    done();
  };
  res.once('close', settle);
  const originalEnd = res.end;
  res.end = function (this: Response, ...args: Parameters<typeof originalEnd>) {
    try {
      return originalEnd.apply(this, args);
    } finally {
      settle();
    }
  } as typeof res.end;
}

function cleanupUpload(req: Request): void {
  const files = uploadedFiles(req);
  files.forEach((file) => {
    if (file.tempFilePath) {
      fs.rm(file.tempFilePath, { force: true }).catch(() => undefined);
    }
  });
}

// The embedder's correlation id, when it sends one; echoed on the response
// and carried by every log line of the request.
const requestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;

function requestIdOf(req: Request): string | undefined {
  const value = req.headers['x-request-id'];
  return typeof value === 'string' && requestIdPattern.test(value)
    ? value
    : undefined;
}

/**
 * The usage reasons an embedder may declare on a mutating request
 * (`X-Usage-Reason`). The value is stored on the operation record and decides
 * how the embedder's own accounting treats the delta, so it is an allowlist,
 * not free text.
 */
const usageReasons = new Set(['rollback']);

/**
 * The error codes of a connection the client closed: Express's `sendFile`
 * and body-parser's truncated body (`ECONNABORTED`), a write into a reset
 * socket (`ECONNRESET`, `EPIPE`) and a `pipeline` into a response whose
 * socket closed first (`ERR_STREAM_PREMATURE_CLOSE`).
 */
const clientGoneCodes = new Set([
  'ECONNABORTED',
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE'
]);

/**
 * Whether `error` is the client hanging up rather than a refusal or a
 * failure of the host: body-parser's `request aborted` (the client stopped
 * sending the body it announced), or one of the codes above on a request
 * whose socket is gone. The socket check keeps a reset the host met on some
 * other stream from passing for a client that left.
 */
function isClientGone(
  error: { code?: string; type?: string },
  req: Request,
  res: Response
): boolean {
  if (error.type === 'request.aborted') return true;
  return (
    clientGoneCodes.has(error.code ?? '') &&
    (res.destroyed || req.socket?.destroyed === true)
  );
}

/**
 * The level an error answer is logged at, so that `error` keeps meaning "the
 * host failed": a client that left is `info` — routine (a closed tab, a
 * cancelled download or upload, an embedder that timed out) and nothing to
 * act on, yet still a line to match with a report of a broken download — a
 * 4xx refusal `warn` (the caller's request was wrong or came too late), and a
 * 5xx `error`.
 */
function errorLogLevel(
  status: number,
  clientGone: boolean
): 'info' | 'warn' | 'error' {
  if (clientGone) return 'info';
  return status < 500 ? 'warn' : 'error';
}

function createErrorHandler(baseLog: Logger) {
  return (
    error: Error & {
      statusCode?: number;
      httpStatusCode?: number;
      code?: string;
      type?: string;
      retryAfterSeconds?: number;
    },
    req: Request,
    res: Response,
    next: NextFunction
  ): void => {
    const status = error.statusCode || error.httpStatusCode || 500;
    // A request rejected before its tenant was resolved (bad credentials, a
    // malformed path) has no request logger yet; it is still worth a line.
    const log = (req as HostRequest).log ?? baseLog;
    const clientGone = isClientGone(error, req, res);
    log[errorLogLevel(status, clientGone)](
      { err: error, path: req.path, status, requestId: requestIdOf(req) },
      clientGone
        ? 'Editor service request abandoned by the client'
        : 'Editor service request failed'
    );
    if (res.headersSent) {
      // Express's final handler would only destroy the socket, which the
      // client already closed, and print the stack to stderr as a failure.
      if (clientGone) {
        res.destroy();
        return;
      }
      next(error);
      return;
    }
    // Node's own system errors also have a `code` field (`ENOENT`, `EACCES`,
    // ...), often together with an absolute filesystem path in `message`.
    // Only HostError codes are part of the public embedding contract; treating
    // an arbitrary Error.code as public would turn an internal 500 into an
    // information disclosure.
    const publicCode = error instanceof HostError ? error.code : undefined;
    const retryAfterSeconds =
      error instanceof HostError ? error.retryAfterSeconds : undefined;
    if (retryAfterSeconds !== undefined) {
      res.setHeader(
        'Retry-After',
        String(Math.max(0, Math.ceil(retryAfterSeconds)))
      );
    }
    // `code` only appears on error classes whose message was written to be
    // read by an embedder (content-locked, tenant-busy, …), so those stay
    // unmasked even at 5xx; every other 5xx keeps the generic text.
    const exposeMessage = status < 500 || publicCode !== undefined;
    res.status(status).json({
      error: exposeMessage ? error.message : maskedServerErrorMessage,
      code: publicCode,
      detail:
        process.env.NODE_ENV === 'development' || exposeMessage
          ? error.message
          : undefined
    });
  };
}

export { isSafeH5pSubPath };

/**
 * A page that echoes `parentOrigin` back as its postMessage target lets the
 * caller decide who receives its messages. With no allowlist configured the
 * deployment is the same-origin proxied one and `frame-ancestors 'self'`
 * already prevents a foreign page from framing it; when an allowlist IS
 * configured, the requested parent must be on it.
 */
function assertAllowedParentOrigin(
  requested: unknown,
  allowedParentOrigins: ReadonlySet<string>
): void {
  if (requested === undefined || allowedParentOrigins.size === 0) {
    return;
  }
  // A repeated `?parentOrigin=` arrives as an array, while the page reads
  // the first value: refuse it rather than check nothing.
  if (typeof requested !== 'string') {
    throw new HostError('Parent origin is not allowed.', 400);
  }
  let origin: string;
  try {
    origin = new URL(requested).origin;
  } catch (error) {
    origin = '';
  }
  if (!allowedParentOrigins.has(origin)) {
    throw new HostError('Parent origin is not allowed.', 400);
  }
}

/**
 * The version of the embedding contract this service implements: the flat
 * save-body shape, the postMessage DTOs, the `X-Distributor-Id` /
 * `X-H5P-Host-Secret` headers, the browser-facing route set and the shape of
 * `/ready`. Reported on `/ready` so an embedder built against another version
 * can refuse to go live instead of failing on the first save.
 */
export const EMBEDDING_CONTRACT_VERSION = 12;
// History: 1 — flat save body, ready/saving/saved/error DTOs; 2 (2026-09-07) —
// the bridge also posts `changed` once the editor has unsaved input, and
// `/ready` reports the provisioned library `bundle`; 3 (2026-09-08) — content
// mutations became journalled transactions with an at-most-once contract:
// request headers `Idempotency-Key`, `If-Match` (the revision),
// `X-Max-Delta-Bytes` and `X-Usage-Reason`; the save/delete responses carry
// `operationId` (and `revision` for a save); `GET …/edit` carries the current
// `revision`; new routes `GET /api/v1/operations/:id`,
// `POST /api/v1/operations/:id/ack` and `GET /api/v1/pending-usage`; the
// browser bridge's `saved` DTO carries `operationId`; 4 (2026-09-11) — locked
// reconciliation, the 502/504 transport split and job-owned acknowledgement
// of generation writes; 5 (2026-09-22) — `ready` means the editor form is
// usable, the iframe receives `saveTimeoutMs`, corresponding-source routes are
// browser-reachable, safe failures carry stable `code`/`Retry-After` metadata,
// and request ids correlate proxy, JSON, upload and background host calls;
// 6 (2026-10-06) — `POST /api/v1/import/h5p/:contentId` imports a package
// over an existing content (same id, signed `deltaBytes`, `If-Match` honoured)
// and `GET /api/v1/content/:contentId/metadata` answers a few `h5p.json`
// fields without exporting the package;
// 7 (2026-10-07) — ready/saved DTOs include the authored revision, and
// download checks If-Match while holding the shared export lock;
// 8 (2026-10-09) — any present If-Match conditions mutations of existing
// content too: an empty value now mismatches (409), as on download (412);
// 9 (2026-10-17) — every item of `GET /api/v1/contents` carries `bookId`
// (`string | null`), which the embedder needs to tell which books can take a
// new version, and an editor save gives a stored book without an id one;
// 10 (2026-10-18) — the book id is one parser everywhere (book-id.ts: a single
// `@id=<uuid>;`, not the zero UUID, lower-cased; `bookId` is that id or
// `null` for a missing or invalid declaration, `GET /api/v1/contents`
// included) and is written in its canonical form by every save and import;
// new route `POST /api/v1/content/:contentId/book-id` `{ bookId: <uuid> |
// "new" }`; the import routes take `X-Book-Id: keep | new | <uuid>` (`keep`,
// the default, keeps version 9's operation fingerprint; additive, 2026-10-19:
// a UUID also replays an import recorded under that fingerprint when its
// recorded metadata and the content now stored both carry that id, and a key
// reused for a different write is `409 operation-id-reused`, the text
// unchanged);
// `GET …/metadata` adds `revision` and `bookId`; the `ready`/`saved` DTOs and
// the save/import answers carry `bookId`;
// 11 (2026-11-06) — a save copies media referenced as pasted from another
// content (`../content/<id>/<file>`, `../<id>/<file>`) only from the sources the
// embedder names in `X-H5P-Paste-Sources` on `PATCH /api/v1/content/:contentId`;
// any other such reference, on any save or import, is refused with
// `422 paste-source-refused`, and `check-media-size` no longer reads or counts
// another book's file.
// 12 (2026-11-15) — stage H's source save: a mutation (save, generation,
// import, book id) with `X-Source-Snapshot: want` also answers
// `sourceSnapshot` — the source snapshot of the state it left, taken under its
// own exclusive lock — or `sourceSnapshot: null` with `sourceSnapshotError`
// (always for a replayed key); new route
// `GET /api/v1/content/:contentId/source-snapshot`; `/ready` carries
// `source`; and the editor page reads an embedder's save answer that is an
// `application/x-ndjson` progress stream (`progress`, `saved`, a final
// `success` or `error`), posting `save-progress` and a `saved` DTO with
// `sourceSave`. Bumped with Shelf's `H5P_HOST_CONTRACT_VERSION` (plan §12): the
// two are deployed together.
// Additive changes an older embedder cannot trip over do not bump it.
// Also additive (2026-10-12): a package with a root `vmbExam` is stored whole
// (same route, headers and answer; other packages unchanged).
// Also additive (2026-10-13): a save that brings a `vmbExam` other than the
// stored one without an import is refused with
// `422 exam-import-required`, one whose `vmbExam.media` files are not stored
// with `422 exam-media-missing`.
// Also additive (2026-10-15): the import routes take an opt-in
// `x-import-outdated-libraries: keep`, which stores a package on library
// versions that are not installed (each with a newer installed one) as it is,
// or refuses it with `422 library-missing`; without the header the answer
// is unchanged.
// Also additive (2026-10-15): the editor's `error` DTO with
// `library-missing` carries `notInstalled` (whether the player and the
// download fail too); an embedder reads its absence as `true`.

/**
 * The request header a mutation asks for its source snapshot with (`want`).
 */
const sourceSnapshotHeader = 'x-source-snapshot';

/**
 * The version of the streamed save answer the editor page reads
 * (`web/editor-host.js`, docs/USAGE.md "Source snapshot"), reported on
 * `/ready` as `source.saveStreamVersion`.
 */
const SAVE_STREAM_VERSION = 1;

export default function createHostApp(
  appRoot: string,
  log: Logger,
  tenants: TenantManager
): express.Express {
  const app = express();
  const root = express.Router();
  const routePrefix = h5pHostRoutePrefix();
  const sharedSecret =
    process.env.H5P_HOST_SHARED_SECRET ||
    (process.env.NODE_ENV === 'development' ? 'dev-secret' : '');
  if (!sharedSecret) {
    throw new Error(
      'H5P_HOST_SHARED_SECRET is required unless NODE_ENV=development.'
    );
  }
  // The secret is compared below byte for byte with the raw header value the
  // proxy sent. A header value cannot carry a code point above 255 (Node's
  // fetch and http.request refuse to send one) and loses the spaces at its
  // ends in transit, so such a secret never matches: every request would look
  // like a 401 or an unreachable host instead of the configuration error it
  // is. Printable ASCII without spaces is the one simple rule that excludes
  // every such value (and inner spaces with them).
  if (!/^[\x21-\x7e]+$/.test(sharedSecret)) {
    throw new Error(
      'H5P_HOST_SHARED_SECRET must be printable ASCII without spaces: it ' +
        'travels as the X-H5P-Host-Secret header value.'
    );
  }
  // The per-tenant staging budget; 0 disables it.
  const maxTempBytes = envNumber('H5P_HOST_MAX_TEMP_BYTES', 1024 * 1024 * 1024);
  // Validate even on a fresh host, before any tenant or save exists.
  bookSizeLimits();
  const tempReservations = new TempReservations();
  const uploadTmp = tenants.uploadStagingDirectory;

  // Coarse admission for a whole multipart request, above the per-file
  // `EDITOR_MAX_UPLOAD_BYTES` and the per-tenant `H5P_HOST_MAX_TEMP_BYTES`
  // budget. `H5P_HOST_MAX_MULTIPART_BYTES` (0 disables) is checked from
  // Content-Length before anything is written to `tmp/`, so an over-large
  // request is refused without staging any of it; a chunked request that sends
  // no length is bounded only by the per-file limit and must be capped by the
  // reverse proxy. `H5P_HOST_MAX_UPLOAD_FILES` bounds how many files one
  // request may carry — under both byte caps a burst of tiny files still
  // cannot fill the staging directory; H5P uploads one file per request.
  const maxMultipartBytes = envNumber(
    'H5P_HOST_MAX_MULTIPART_BYTES',
    1024 * 1024 * 1024
  );
  const maxUploadFiles = envNumber('H5P_HOST_MAX_UPLOAD_FILES', 64, {
    min: 1
  });
  const rawArchives = new RawArchives(rawArchiveLimits());

  app.disable('x-powered-by');
  // This service is framed by an embedder, so `frame-ancestors` (not
  // X-Frame-Options, which cannot express an allowlist) decides who may embed
  // it. Default 'self' covers the reverse-proxied, same-origin deployment;
  // point H5P_HOST_ALLOWED_PARENTS at the embedder's origin when the host runs
  // on an origin of its own.
  const allowedParents = (process.env.H5P_HOST_ALLOWED_PARENTS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  // CSP and postMessage share one set of normalized HTTP(S) origins: a raw
  // entry could add a wildcard or whitespace-separated CSP source that the
  // postMessage check can never match. An entry that does not normalize stops
  // the start, like a malformed numeric setting: dropping it would leave the
  // allowlist empty, and an empty allowlist means "unconfigured" — every
  // parentOrigin accepted — which is the opposite of what the operator set.
  const allowedParentOrigins = new Set<string>();
  for (const entry of allowedParents) {
    let origin: string | undefined;
    try {
      const url = new URL(entry);
      if (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.hostname.includes('*')
      ) {
        origin = url.origin;
      }
    } catch (error) {
      origin = undefined;
    }
    if (!origin) {
      throw new Error(
        `H5P_HOST_ALLOWED_PARENTS: "${entry}" is not an HTTP(S) URL ` +
          'without a wildcard host.'
      );
    }
    allowedParentOrigins.add(origin);
  }
  const frameAncestors = allowedParentOrigins.size
    ? [...allowedParentOrigins].join(' ')
    : "'self'";
  // `base-uri` and `object-src` take two tools from markup injected into the
  // editor or player page: rebasing its relative script URLs onto another
  // origin and loading a plugin. `base-uri` is `'self'`, not `'none'`: the
  // core's jQuery 3.5 `parseHTML` (called by the editor's group summaries and
  // by content types) parses into a scratch document whose `<base href>` it
  // sets to the page's own URL, and `'none'` turns every such call into a
  // console violation — about 1700 on one editor session of a large book.
  // `'self'` is the origin the browser loaded the page from (the embedder's,
  // when its proxy serves the host) and still refuses a base on any other.
  // No page needs a plugin. A `script-src` would also have to allow the
  // CDN_BASE origin and the core's inline scripts, so the pages go without
  // one.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      `frame-ancestors ${frameAncestors}; base-uri 'self'; object-src 'none'`
    );
    next();
  });

  // Echoes the embedder's correlation id (if any) on every response, including
  // ones rejected before a tenant is resolved — the secret-gate 401 and the
  // path-validator 400 below both used to answer with no id, which is exactly
  // when an operator most needs one to find the matching browser request.
  app.use((req, res, next) => {
    const requestId = requestIdOf(req);
    if (requestId) {
      res.setHeader('X-Request-Id', requestId);
    }
    next();
  });

  // The readiness answer, in the one shape both routes below give it: the
  // probe's own fields plus the contract version, and 503 while the service
  // cannot actually edit anything.
  async function answerReadiness(res: Response): Promise<void> {
    const { ready, libraryCount, storageWritable, bundle } =
      await tenants.readiness();
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not-ready',
      contractVersion: EMBEDDING_CONTRACT_VERSION,
      libraryCount,
      storageWritable,
      bundle,
      // The origins this service will let frame its editor, so an embedder on
      // a sibling origin can check at boot that it is actually on the list
      // rather than discover the mismatch as a silent handshake timeout in the
      // browser. Already public: every response carries them in
      // `Content-Security-Policy: frame-ancestors`. Empty means `'self'` only.
      allowedParents: [...allowedParentOrigins],
      // The publication snapshot routes and the policy versions they speak
      // (docs/USAGE.md, "Publication snapshot"). Additive: an embedder that
      // finds no such field publishes the legacy way.
      publication: {
        snapshotPolicyVersion: SNAPSHOT_POLICY_VERSION,
        fingerprintPolicyVersion: FINGERPRINT_POLICY_VERSION,
        archiveReadPolicyVersion: archiveReadPolicy.version,
        // How long one publication export may take here, so the embedder
        // sizes its own waits on these routes from it.
        exportTimeoutMs: publicationExportTimeout
      },
      // What a source save (stage H) relies on (docs/USAGE.md, "Source
      // snapshot"): mutations answer their source snapshot on request,
      // `GET …/source-snapshot` answers the current one, and the editor
      // page reads a streamed save answer of this version.
      source: {
        snapshotPolicyVersion: SNAPSHOT_POLICY_VERSION,
        libraryManifestVersion: SNAPSHOT_POLICY_VERSION,
        saveStreamVersion: SAVE_STREAM_VERSION,
        // The cancellation budget of one source snapshot: past it a mutation
        // that asked for one answers without it (a file read that never
        // returns is not cut short, as in the mutation itself).
        snapshotTimeoutMs: publicationExportTimeout
      }
    });
  }

  // Liveness: the process is up. Readiness additionally requires provisioned
  // libraries and writable storage — an editor without libraries can answer
  // requests but cannot edit anything.
  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/ready', async (req, res, next) => {
    try {
      await answerReadiness(res);
    } catch (error) {
      next(error);
    }
  });

  // Reject separators before a content id reaches H5P's filesystem storage.
  app.use((req, res, next) => {
    const rawPath = req.originalUrl.split('?')[0];
    if (
      /%2f|%5c|%00|\\/i.test(rawPath) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)
    ) {
      next(new HostError('Invalid request path.', 400));
      return;
    }
    next();
  });

  const expectedSecret = Buffer.from(sharedSecret);
  root.use((req, res, next) => {
    // Dynamic URLs identify content only within the tenant selected by headers.
    // Express routes are case-insensitive, so this policy must be as well.
    if (
      /^\/(?:api(?:\/|$)|editor(?:\/|$)|h5p\/(?:content|temp-files|params|download)(?:\/|$))/i.test(
        req.path
      )
    ) {
      res.setHeader('Cache-Control', 'private, no-store');
    }
    const presented = Buffer.from(
      String(req.headers['x-h5p-host-secret'] || '')
    );
    // timingSafeEqual throws on buffers of different lengths, so the length
    // is compared first; it reveals only the secret's length.
    if (
      presented.length !== expectedSecret.length ||
      !crypto.timingSafeEqual(presented, expectedSecret)
    ) {
      next(new HostError('Invalid host credentials.', 401));
      return;
    }
    next();
  });
  // The authenticated twin of `/ready`, answering from the same projection.
  root.get('/api/v1/readiness', async (req, res, next) => {
    try {
      await answerReadiness(res);
    } catch (error) {
      next(error);
    }
  });
  // Writes this service completed but whose result the embedder may never have
  // seen (its request died in flight). Acknowledging one removes it from this
  // list; see `pruneOperations` for how long records are kept afterwards.
  //
  // `?distributorId=` narrows the answer to one tenant. The embedder settles
  // its own pending writes before admitting a save, and that call should
  // neither walk nor download every other tenant's journal; omitting it keeps
  // the cross-tenant answer the background reconciler wants.
  root.get('/api/v1/pending-usage', async (req, res, next) => {
    try {
      const distributorId = req.query.distributorId;
      if (
        distributorId !== undefined &&
        (typeof distributorId !== 'string' ||
          !distributorIdPattern.test(distributorId))
      ) {
        throw new HostError('Invalid distributor id.', 400);
      }
      // On a case-insensitive data directory another spelling of the id
      // would read that other tenant's journal.
      const pending =
        distributorId === undefined ||
        (await tenants.ownsTenantDirectory(distributorId))
          ? await pendingOperations(tenants.dataDirectory, distributorId)
          : [];
      res.json({ pending });
    } catch (error) {
      next(error);
    }
  });
  root.use(async (req, res, next) => {
    try {
      const distributorId = String(req.headers['x-distributor-id'] || '');
      if (!distributorIdPattern.test(distributorId)) {
        throw new HostError('Invalid distributor id.', 400);
      }
      const tenant = await tenants.get(distributorId);
      const hostReq = req as HostRequest;
      hostReq.tenant = tenant;
      hostReq.ctx = tenant.context;
      hostReq.user = tenant.user;
      hostReq.language = requestLanguageFromUrl(req.originalUrl);
      hostReq.languages = [...new Set([hostReq.language, 'en'])];
      // Tag every log line for this request with its tenant (and the
      // embedder's request id, when it sent one — already echoed on the
      // response by the app-level middleware above) so multi-tenant logs can
      // be correlated back to one distributor and one browser action.
      const requestId = requestIdOf(req);
      hostReq.log = log.child(
        requestId ? { distributorId, requestId } : { distributorId }
      );
      next();
    } catch (error) {
      next(error);
    }
  });
  // Refuse an over-large multipart request before express-fileupload streams
  // any part of it to the staging directory. Only the total request size is
  // knowable this early (from Content-Length); the per-file size limit and the
  // per-tenant temp budget are enforced once parsing begins. A request with no
  // Content-Length (chunked) cannot be measured here — the reverse proxy must
  // cap the body in that case.
  root.use((req, res, next) => {
    if (maxMultipartBytes > 0) {
      const type = String(req.headers['content-type'] || '').toLowerCase();
      if (type.startsWith('multipart/')) {
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxMultipartBytes) {
          next(new HostError('Upload is too large.', 413));
          return;
        }
      }
    }
    next();
  });
  root.use(
    fileUpload({
      useTempFiles: true,
      tempFileDir: uploadTmp,
      limits: { fileSize: editorMaxUploadBytes() },
      abortOnLimit: true
    })
  );
  root.use((req, res, next) => {
    if (req.files) {
      // 'close' fires once the response is complete as well as on a dropped
      // connection (Node >= 16), so this runs per request on keep-alive
      // connections too; the janitor only covers what a crash leaves behind.
      res.once('close', () => cleanupUpload(req));
    }
    next();
  });
  root.use(express.json({ limit: '64mb' }));
  root.use(express.urlencoded({ extended: true, limit: '64mb' }));

  // Reads that span more than one file take the content lock *shared*: the
  // revision is `h5p.json` plus `content.json`, and an export walks the whole
  // directory, so either could otherwise straddle the rename that publishes a
  // save and answer with a mixture of two revisions. Shared holders run
  // concurrently with one another, so the assets of one book are not queued
  // one behind the next; a write waits for them, but only for
  // `H5P_HOST_MUTATION_WAIT_MS`, after which it is answered 503 instead of
  // hanging for as long as a slow client keeps its socket open.
  //
  // Single-file reads under `/h5p/...` deliberately take no lock at all: an
  // open descriptor survives the rename, so a streamed file is consistent on
  // its own, and locking them would serialize every image of a book. The one
  // exception there is `GET /h5p/params/:id`: the GPL router answers it from
  // `H5PEditor.getContent`, which reads `h5p.json` and `content.json` as two
  // separate files, so it is a two-file read like `.../metadata` and takes the
  // same shared lock. Nothing of ours calls it (the bridge gets the parameters
  // inline from `GET /api/v1/content/:id/edit`), but it is reachable through
  // the embedder's proxy.
  //
  // The `.../download` export is excluded here and takes its own shared lock
  // (see the route): holding this one for the whole response would keep the
  // lock for as long as the client's download, and a slow client would then
  // block every save of the tenant. The route builds the package under the
  // lock but streams it out from a temp file with the lock already released.
  // The publication preflight, the content JSON and the source snapshot take
  // the lock only while they read the stored files, so they take their own
  // too (either path, with or without a trailing slash).
  root.use((req, res, next) => {
    if (
      !['GET', 'HEAD'].includes(req.method) ||
      !/^\/(?:api\/v1\/content|h5p\/params)\//i.test(req.path) ||
      /^\/api\/v1\/content\/[^/]+\/(?:download|publication-preflight|content-json|source-snapshot)\/?$/i.test(
        req.path
      )
    ) {
      next();
      return;
    }
    void withContentLock(
      (req as HostRequest).ctx.paths.content,
      () =>
        new Promise<void>((resolve) => {
          if (res.destroyed) {
            resolve();
            return;
          }
          whenResponseSettled(res, resolve);
          next();
        }),
      { mode: 'shared' }
    ).catch(next);
  });
  // One tenant's *mutating* requests run one at a time and in arrival order:
  // the content transaction journal assumes a single writer per tenant
  // (`mutateContent`). This queue is the HTTP-level half of that; the content
  // lock inside `mutateContent` is the half that also excludes the shared
  // readers above and the recovery pass after a crash.
  //
  // The two halves share one deadline: it is set here, when the request
  // arrives, and `mutationOptions` hands the *remaining* budget on to
  // `mutateContent`. Without that a request could wait the whole
  // `H5P_HOST_MUTATION_WAIT_MS` in this queue and then the whole of it again on
  // the lock file — twice as late as the budget names.
  const mutationWaitMs = readMutationWaitMs();
  // Read once, before the port opens, like every numeric setting.
  const publicationExportSlotCount = publicationExportSlots();
  const exportMinFreeBytes = exportMinimumFreeBytes();
  const publicationExportTimeout = publicationExportTimeoutMs();
  const tails = new Map<string, Promise<void>>();
  function tenantLock(req: Request, res: Response, next: NextFunction): void {
    (req as HostRequest).mutationDeadline = Date.now() + mutationWaitMs;
    const key = (req as HostRequest).tenant.distributorId;
    const previous = tails.get(key) || Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => done);
    tails.set(key, tail);
    void tail.finally(() => {
      if (tails.get(key) === tail) {
        tails.delete(key);
      }
    });
    // A queue that never drains must not turn into a hanging request: give up
    // the turn after the bounded wait and let the embedder retry.
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), mutationWaitMs);
      timer.unref?.();
    });
    void Promise.race([previous.then(() => 'turn' as const), waited])
      .then((outcome) => {
        clearTimeout(timer);
        if (outcome === 'timeout') {
          // Releasing keeps the queue moving: the requests behind this one
          // still wait for the holder, not for the request that gave up.
          release();
          next(new ContentLockTimeout());
          return;
        }
        whenResponseSettled(res, release);
        next();
      })
      .catch(next);
  }
  root.get('/api/v1/operations/:operationId', async (req, res, next) => {
    try {
      const record = await readOperation(
        (req as HostRequest<{ operationId: string }>).ctx.paths.content,
        req.params.operationId
      );
      if (!record || record.state !== 'done') {
        throw new HostError('Operation not found.', 404);
      }
      res.json(record.result);
    } catch (error) {
      next(error);
    }
  });
  root.post(
    '/api/v1/operations/:operationId/ack',
    tenantLock,
    async (req, res, next) => {
      try {
        const hostReq = req as HostRequest;
        const content = hostReq.ctx.paths.content;
        // The read and the acknowledgement run under the content lock — the one
        // the journal janitor prunes settled receipts under. A completed
        // generation write expires by age (see `pruneOperations`), so without
        // the lock a prune could delete the directory in the window between this
        // call reading the record, rewriting it as acknowledged and moving it
        // into `acked/`: the ack would answer `ok` with the receipt gone, and a
        // replayed idempotency key would then write the content a second time.
        // The queue and the lock draw on one budget, as a save does — see
        // `mutationDeadline`; a budget already spent is a 503, not the "no
        // limit" a non-positive `waitMs` would mean to `withContentLock`.
        const remaining =
          hostReq.mutationDeadline === undefined
            ? undefined
            : hostReq.mutationDeadline - Date.now();
        if (remaining !== undefined && remaining <= 0) {
          throw new ContentLockTimeout();
        }
        await withContentLock(
          content,
          async () => {
            const record = await readOperation(content, req.params.operationId);
            // Mirrors the read route: a record that is still `prepared` has not
            // been completed, so there is nothing an embedder could have
            // accounted for yet.
            if (!record || record.state !== 'done') {
              throw new HostError('Operation not found.', 404);
            }
            await acknowledgeOperation(
              content,
              req.params.operationId,
              record,
              hostReq.log
            );
          },
          { waitMs: remaining }
        );
        res.json({ ok: true });
      } catch (error) {
        next(error);
      }
    }
  );
  /**
   * The revision an `If-Match` header pins a request to, as a save (409) and
   * a download (412) compare it: the bare `revision` of a `saved` DTO, with
   * the quotes an HTTP client may add stripped. The host issues no ETags, so
   * weak validators and `*` are not understood. Preserve an empty value:
   * only an absent header means there is no revision condition.
   */
  function ifMatchRevision(req: Request): string | undefined {
    return req.get('if-match')?.replace(/^"|"$/g, '');
  }

  function mutationOptions(req: Request, reason: string) {
    const rawLimit = req.get('x-max-delta-bytes');
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new HostError('Invalid byte allowance.', 400);
    }
    // What is left of the budget `tenantLock` started when the request
    // arrived. `mutateContent` treats a value that has already run out as an
    // immediate 503, so the whole acquisition stays inside one wait.
    const deadline = (req as HostRequest).mutationDeadline;
    return {
      root: (req as HostRequest).ctx.paths.content,
      reason,
      operationId: req.get('idempotency-key'),
      revision: ifMatchRevision(req),
      maxDeltaBytes: limit,
      waitMs: deadline === undefined ? undefined : deadline - Date.now(),
      // Not in the fingerprint either: it asks what to answer, not what to
      // write, so a retry may add or drop it and still replay the record.
      ...(sourceSnapshotWanted(req)
        ? {
            inspect: (
              result: MutationResult,
              { replayed }: { replayed: boolean }
            ) => mutationSourceSnapshot(req as HostRequest, result, replayed)
          }
        : {})
    };
  }

  /**
   * Whether a mutation asks for the source snapshot of the state it leaves
   * (`X-Source-Snapshot: want`, docs/USAGE.md "Source snapshot"). Hashing the
   * whole book and its libraries under the exclusive lock costs a save time,
   * so only an embedder that sends the book's source on asks; any other value
   * is refused rather than ignored.
   */
  function sourceSnapshotWanted(req: Request): boolean {
    const raw = req.get(sourceSnapshotHeader);
    if (raw === undefined) return false;
    if (raw !== 'want') {
      throw new HostError('Invalid source snapshot request.', 400, {
        code: 'invalid-source-snapshot-request'
      });
    }
    return true;
  }

  /** The declared usage reason of a mutating request, validated. */
  function usageReason(req: Request): string | undefined {
    const raw = req.get('x-usage-reason');
    if (raw === undefined) {
      return undefined;
    }
    if (!usageReasons.has(raw)) {
      throw new HostError('Unknown usage reason.', 400);
    }
    return raw;
  }

  // Include API uploads as well as the editor AJAX route. Reserve incoming
  // bytes before measuring so concurrent requests cannot all use the same free
  // space; the budget is fixed at reservation time (see TempReservations), so
  // a later arrival never counts against an earlier request. The directory is
  // measured only while no upload is in flight: an earlier upload is counted
  // by its reservation alone, whether its bytes are still on their way to
  // `tmp/` or already there, never by both. This remains a burst guard: H5P
  // adds metadata and may unpack files.
  root.use(
    ['/h5p', '/api/v1/temporary-files', '/api/v1/import/h5p'],
    async (req, res, next) => {
      const files = uploadedFiles(req);
      // A file count is not in the request headers, so this is enforced after
      // parsing — but under the byte caps above, so the staging a rejected
      // request occupies is bounded, and the staged files are removed when the
      // response closes (the cleanup handler registered above).
      if (files.length > maxUploadFiles) {
        next(
          new HostError(
            `A request may carry at most ${maxUploadFiles} file${
              maxUploadFiles === 1 ? '' : 's'
            }.`,
            413
          )
        );
        return;
      }
      if (maxTempBytes <= 0 || files.length === 0) {
        next();
        return;
      }
      const hostReq = req as HostRequest;
      const incoming = files.reduce((total, file) => total + file.size, 0);
      const reservation = tempReservations.reserve(
        hostReq.tenant.distributorId,
        incoming
      );
      res.once('finish', reservation.release);
      res.once('close', reservation.release);
      try {
        const used = await tempReservations.used(
          hostReq.tenant.distributorId,
          () => directorySize(hostReq.ctx.paths.tmp)
        );
        if (used + reservation.budget > maxTempBytes) {
          throw new HostError(
            'Temporary storage is full. Save or discard the current draft and try again.',
            413
          );
        }
        // A client gone mid-scan has already released; do not start H5P work
        // for it.
        if (!res.destroyed) next();
      } catch (error) {
        reservation.release();
        next(error);
      }
    }
  );

  root.get('/editor/:contentId', (req, res, next) => {
    try {
      assertContentId(req.params.contentId, { creatable: true });
      assertAllowedParentOrigin(req.query.parentOrigin, allowedParentOrigins);
    } catch (error) {
      next(error);
      return;
    }
    res.sendFile(path.join(appRoot, 'web/editor-host.html'));
  });
  // The notices the editor UI links to: what GPL code this page ships to the
  // browser, at which version, and where its corresponding source is. HTML
  // for people, the Markdown source on request (`?format=md`).
  root.get('/licenses', createLicensesHandler(appRoot));
  // Only explicitly pinned source files are exposed. A developer running npm
  // inside sources/ must not accidentally publish node_modules or build output.
  // One route over a fixed set rather than one route per file: the set decides
  // what is served, so a name in the manifest can never widen the surface.
  const sourceDocuments = new Set([
    'COPYING',
    'docs/CKEDITOR_SOURCE.md',
    'docs/VMB_PERMISSIONS.md',
    'sources/ckeditor5-source.json',
    ...Object.keys(ckeditorSource.sourceFiles).map(
      (name) => `sources/ckeditor5/${name}`
    )
  ]);
  root.get(/^\/(COPYING|docs\/.+|sources\/.+)$/, (req, res, next) => {
    const file = req.path.slice(1);
    if (!sourceDocuments.has(file)) {
      next(new HostError('Not found.', 404));
      return;
    }
    // The corresponding source is an obligation, so a deployment that shipped
    // without it has to say so rather than answer with a stack trace.
    res.type('text/plain').sendFile(path.join(appRoot, file), (error) => {
      if (!error) return;
      next(
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? new HostError(
              `${file} is not present in this deployment. Ship the repository's ` +
                'COPYING, docs/ and sources/ directories alongside build/.',
              404
            )
          : error
      );
    });
  });
  root.use('/web', express.static(path.join(appRoot, 'web')));

  root.get('/api/v1/contents', async (req, res, next) => {
    try {
      const contentRoot = (req as HostRequest).ctx.paths.content;
      res.json({
        content: await withContentLock(
          contentRoot,
          () => listContent(contentRoot),
          {
            mode: 'shared'
          }
        )
      });
    } catch (error) {
      next(error);
    }
  });

  root.post('/api/v1/libraries/resolve', async (req, res, next) => {
    try {
      const machineNames = Array.isArray(req.body?.machineNames)
        ? req.body.machineNames.filter(
            (name: unknown) => typeof name === 'string'
          )
        : [];
      if (machineNames.length === 0 || machineNames.length > 256) {
        throw new HostError('machineNames must be a non-empty array.', 400);
      }
      const hostReq = req as HostRequest;
      res.json({
        libraries: await resolveLibraries(
          hostReq.ctx.h5pEditor,
          machineNames as string[]
        )
      });
    } catch (error) {
      next(error);
    }
  });

  root.post('/api/v1/libraries/capabilities', async (req, res, next) => {
    try {
      if (typeof req.body?.library !== 'string') {
        throw new HostError('Library is required.', 400);
      }
      res.json({
        allowed: await containerLibraries(
          (req as HostRequest).ctx.h5pEditor,
          req.body.library
        )
      });
    } catch (error) {
      next(error);
    }
  });

  root.post(
    '/api/v1/content/:contentId/check-media-size',
    async (req, res, next) => {
      try {
        const hostReq = req as HostRequest<{ contentId: string }>;
        const result = await withContentLock(
          hostReq.ctx.paths.content,
          () =>
            checkMediaSize(
              hostReq.ctx,
              hostReq.user,
              req.params.contentId,
              req.body
            ),
          { mode: 'shared' }
        );
        res.json(result);
      } catch (error) {
        next(error);
      }
    }
  );

  root.post('/api/v1/temporary-files', async (req, res, next) => {
    try {
      const file = uploadedFile(req);
      assertTemporaryUploadAllowed(file);
      const hostReq = req as HostRequest;
      // The upload middleware runs with `useTempFiles`, so every file is on
      // disk and `file.data` is empty; `addFile` takes a stream, not a buffer.
      const stored = await hostReq.ctx.h5pEditor.temporaryFileManager.addFile(
        path.basename(file.name),
        fsSync.createReadStream(file.tempFilePath),
        hostReq.user
      );
      res.status(201).json({ path: `${stored}#tmp` });
    } catch (error) {
      next(error);
    }
  });

  // A generated book: new content, so on the book root only (root-library.ts).
  root.post('/api/v1/generated-content', tenantLock, async (req, res, next) => {
    try {
      const hostReq = req as HostRequest;
      usageReason(req);
      // Before the transaction serializes the body into its fingerprint: a
      // body deep enough to be refused can overflow that first.
      savePayload(req.body);
      const result = await mutateContent({
        ...mutationOptions(req, GENERATION_REASON),
        fingerprint: req.body,
        save: () =>
          saveEditorContent(hostReq.ctx, hostReq.user, 'new', req.body, {
            bookId: 'keep',
            bookRoot: true
          })
      });
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  // A backstop for the package import below: unpacking runs inside the
  // tenant's content lock, and an unpacking step that never settles (see
  // zip-stream-patch.ts for the two known ways) would hold that lock until the
  // process restarts, because its heartbeat keeps it fresh. Past this budget
  // the import fails and the lock is released. The abandoned import is not
  // cancelled (`Promise.race` still listens to it, so a late rejection is
  // handled, not unhandled): should it ever finish, it still copies the package's files into
  // the tenant's temporary file storage, as any upload does, where they expire
  // unused (a package's staged copy is removed once it settles). It
  // never reaches the content directory or the journal — those are written
  // only by the save that follows it here, which no longer runs.
  const importTimeoutMs = envTimerMs('H5P_HOST_IMPORT_TIMEOUT_MS', 300_000, {
    min: 1
  });

  // A package import: `POST /api/v1/import/h5p` creates new content,
  // `POST /api/v1/import/h5p/:contentId` replaces an existing content with the
  // package under the same id — a new version of the same book. The
  // replacement is an ordinary content transaction like an editor save: it
  // measures the signed `deltaBytes`, honours `If-Match`, and leaves the
  // stored content untouched when the package cannot be unpacked or saved.
  // h5p-server's update path copies the package's media in under fresh names
  // and removes the files the new parameters no longer reference. A package
  // whose parameters carry an encrypted exam (a root `vmbExam`) is instead
  // stored whole: every `content/` file under its own name, the declared
  // dependencies kept (src/h5p/exam-package.ts). With
  // `x-import-outdated-libraries: keep`, a package on library versions that
  // are not installed, each with a newer installed one, is stored as it is
  // for the editor to upgrade (src/h5p/outdated-package.ts); without it such
  // a package is refused as before. `X-Book-Id` (book-id.ts) says what the
  // import does with the package's book id: `keep` (the default) writes it
  // in its canonical form — for a package without one, the stored book's id
  // when importing over one, a fresh one otherwise — `new` replaces it with a
  // fresh one and a UUID with that one.
  const importPackage = async (
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    try {
      const target =
        req.params.contentId === undefined
          ? undefined
          : assertContentId(req.params.contentId);
      const file = uploadedFile(req);
      if (!/\.h5p$/i.test(file.name)) {
        throw new HostError('Only .h5p files are accepted.', 415);
      }
      const hostReq = req as HostRequest;
      usageReason(req);
      const bookId = bookIdMode(req.get(bookIdHeader) ?? 'keep');
      const hash = crypto.createHash('sha256');
      if (file.tempFilePath) {
        for await (const chunk of fsSync.createReadStream(file.tempFilePath)) {
          hash.update(chunk);
        }
      } else {
        hash.update(file.data);
      }
      const digest = hash.digest('hex');
      const result = await mutateContent({
        ...mutationOptions(
          req,
          target === undefined ? 'h5p-import' : 'h5p-version-import'
        ),
        id: target,
        // The mode is part of the request: a replay under another one is a
        // different import, not the same one repeated. `keep` — what an
        // import without the header always did — keeps the fingerprint of
        // contract version 9, so an import completed before an upgrade still
        // replays its recorded answer instead of a 409.
        fingerprint: bookId === 'keep' ? digest : [digest, bookId],
        // An embedder that upgraded to sending a UUID retries an import its
        // earlier release completed without the header — same file, key,
        // target and `If-Match`, so the record carries version 9's
        // fingerprint (`digest` alone). That import kept the package's own
        // id, so the recorded operation is this one only if the metadata it
        // recorded (version 9's answers carried the saved `h5p.json`
        // metadata, `authorComments` included, but no `bookId` field — hence
        // not `recorded.bookId`) declares the id this request names — and the
        // content under the record's `contentId` (the target, or the id a new
        // import drew; the staged copy while the record is still `prepared`)
        // still carries it, so an id changed since is not taken for this one.
        // Then its answer replays, with no second write and the record
        // unchanged. Anything else — another id, a package that declared no
        // id (even if the book got this one later), the content since
        // deleted, an unreadable `h5p.json` — stays
        // `409 operation-id-reused`; a retry without the header still
        // replays such a record. `new` has no such equivalent: a `keep`
        // import never drew an id for a package that declared one, so it
        // keeps the plain 409.
        ...(bookId === 'keep' || bookId === 'new'
          ? {}
          : {
              legacy: {
                fingerprint: digest,
                sameOperation: async (recorded, contentRoot) =>
                  bookIdOfMetadata(recorded.metadata) === bookId &&
                  (await storedBookId(contentRoot, recorded.contentId)) ===
                    bookId
              }
            }),
        save: async () => {
          // The import's state (src/h5p/whole-package.ts) for this one
          // upload: the archive's hidden `content/` entries are listed first,
          // and the package storer stages an exam package's `content/` in
          // `staged`, or an outdated package's when the caller asked to keep
          // one.
          const staged: PackageImport = {
            hidden: [],
            keepOutdated: req.get(keepOutdatedHeader) === keepOutdatedValue
          };
          const upload = (async () => {
            staged.hidden = await hiddenContentEntries(
              file.data?.length ? file.data : file.tempFilePath
            );
            return packageImport.run(staged, () =>
              hostReq.ctx.h5pEditor.uploadPackage(
                file.data?.length ? file.data : file.tempFilePath,
                hostReq.user
              )
            );
          })();
          // `Promise.race` does not tell whether `upload` settled; this does.
          let uploadSettled = false;
          const tracked = upload.finally(() => {
            uploadSettled = true;
          });
          const removeStaged = () =>
            staged.staging
              ? fs.rm(staged.staging, { recursive: true, force: true })
              : Promise.resolve();
          let timer: NodeJS.Timeout | undefined;
          try {
            const { metadata, parameters } = await Promise.race([
              tracked,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new HostError(
                        'The package could not be unpacked in time.',
                        504,
                        { code: 'import-timeout' }
                      )
                    ),
                  importTimeoutMs
                );
                // A backstop only: it must not keep a stopping process alive.
                timer.unref();
              })
            ]).finally(() => clearTimeout(timer));
            const library = metadata ? getUbernameFromH5pJson(metadata) : '';
            if (!metadata || !library) {
              throw new HostError(
                'The uploaded package does not declare a resolvable main library.',
                400
              );
            }
            // Awaited here, so `finally` removes the staged tree only once
            // the save has read it.
            if (staged.outdated && staged.content) {
              return await saveOutdatedPackage(
                hostReq.ctx,
                hostReq.user,
                target ?? 'new',
                { library, params: parameters, metadata },
                staged.content,
                bookId
              );
            }
            return await saveEditorContent(
              hostReq.ctx,
              hostReq.user,
              target ?? 'new',
              { library, params: parameters, metadata },
              {
                bookId,
                // A new version of a stored book under `keep` keeps the
                // stored book's id when the package names none, as an
                // editor save does: the book stays the book it was.
                keepStoredBookId: target !== undefined,
                ...(staged.content
                  ? {
                      packageContent: staged.content,
                      declaredDependencies: metadata.preloadedDependencies
                    }
                  : {})
              }
            );
          } finally {
            if (uploadSettled) {
              // Before the answer, so no staged tree outlives the request.
              await removeStaged().catch((error) =>
                hostReq.log.warn(
                  { err: error },
                  'Could not remove a staged package'
                )
              );
            } else {
              // A timed-out import may still stage its tree; it is removed
              // once the abandoned upload settles, without holding the
              // request or the content lock until then.
              void upload
                .then(removeStaged, removeStaged)
                .catch((error) =>
                  hostReq.log.warn(
                    { err: error },
                    'Could not remove a staged package'
                  )
                );
            }
          }
        }
      });
      res.status(target === undefined ? 201 : 200).json(result);
    } catch (error) {
      next(error);
    }
  };
  root.post('/api/v1/import/h5p', tenantLock, importPackage);
  root.post('/api/v1/import/h5p/:contentId', tenantLock, importPackage);

  // A few `h5p.json` fields of one stored content, for an embedder that has to
  // compare them with a package before importing it over that content, with
  // the content's `revision` and `bookId` (book-id.ts) — what the embedder
  // presents as `If-Match` to the write it decides on, so the pair it read
  // cannot belong to two revisions. Read
  // under the middleware's shared content lock, so a save being published is
  // never seen half-written. Do not acquire it again here: a queued writer
  // would wait on the outer read while the inner read waits on that writer.
  root.get('/api/v1/content/:contentId/metadata', async (req, res, next) => {
    try {
      const contentId = assertContentId(req.params.contentId);
      const contentRoot = (req as HostRequest<{ contentId: string }>).ctx.paths
        .content;
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          await fs.readFile(
            path.join(contentRoot, contentId, 'h5p.json'),
            'utf8'
          )
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw contentNotFound();
        }
        throw error;
      }
      // Valid JSON without fields answers nulls; malformed JSON is a 500,
      // since the caller is about to decide an import by what it reads here.
      const metadata =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const text = (value: unknown) =>
        typeof value === 'string' ? value : null;
      let revision: string;
      try {
        revision = await contentRevision(contentRoot, contentId);
      } catch (error) {
        // A directory without `content.json` is no stored content either.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw contentNotFound();
        }
        throw error;
      }
      res.json({
        contentId,
        title: text(metadata.title),
        mainLibrary: text(metadata.mainLibrary),
        authorComments: text(metadata.authorComments),
        revision,
        bookId: bookIdOf(metadata.authorComments) ?? null
      });
    } catch (error) {
      next(error);
    }
  });

  // Publication exports — the preflight, the source snapshot, the content
  // JSON and a download pinned to a source snapshot — are admitted only within
  // `H5P_HOST_PUBLICATION_EXPORT_SLOTS` for the process and one per tenant:
  // each reads a whole book, and the pinned download holds its package in a
  // temp file (hundreds of megabytes for a large book). Over either the
  // answer is `503 editor-staging-busy` with `Retry-After`, before anything
  // is read: the embedder holds its own user's lock meanwhile, so waiting
  // here would only stretch its deadline. A slot is held until the work it
  // admitted has ended — the route waits for it —, and a pinned download's
  // until its body has been read. A plain download keeps its old behaviour
  // and takes no slot.
  let publicationExportsInFlight = 0;
  const publicationExportsByTenant = new Map<string, number>();
  const stagingBusy = (message: string, retryAfterSeconds = 30) =>
    new HostError(message, 503, {
      code: 'editor-staging-busy',
      // A large book's export takes tens of seconds to minutes.
      retryAfterSeconds
    });
  // Space comes back when other work ends or an operator frees it, not when
  // a slot does.
  const shortOfSpace = () =>
    stagingBusy(
      'The editor service is short of temporary disk space. Try again later.',
      120
    );
  /**
   * A full volume or an exhausted quota met while writing an export is the
   * same condition the check before it refuses up front: `503
   * editor-staging-busy`, not a masked 500.
   */
  const outOfSpaceAsBusy = (error: unknown) =>
    isOutOfSpace(error) ? shortOfSpace() : error;
  /**
   * Refuses a publication package of at most `bound` bytes that would leave
   * the export volume less than `H5P_HOST_EXPORT_MIN_FREE_BYTES` free. One
   * look at the volume before the package is written: what other exports
   * are still writing is not counted (docs/DESIGN_DECISIONS.md), and a
   * volume that fills up all the same answers the same `503` from the write.
   */
  async function assertExportRoom(bound: number): Promise<void> {
    if (exportMinFreeBytes <= 0) return;
    const volume = await fs.statfs(exportDirectory);
    if (volume.bavail * volume.bsize - bound < exportMinFreeBytes) {
      throw shortOfSpace();
    }
  }

  interface PublicationSlot {
    release(): void;
  }

  function takePublicationExportSlot(tenantId: string): PublicationSlot {
    if (publicationExportsInFlight >= publicationExportSlotCount) {
      throw stagingBusy(
        'Another publication export is running. Try again shortly.'
      );
    }
    if ((publicationExportsByTenant.get(tenantId) ?? 0) >= 1) {
      throw stagingBusy(
        'Another publication export of this account is running. Try again ' +
          'shortly.'
      );
    }
    publicationExportsInFlight += 1;
    publicationExportsByTenant.set(tenantId, 1);
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        publicationExportsInFlight -= 1;
        publicationExportsByTenant.delete(tenantId);
      }
    };
  }

  // Every export of this instance is written to a directory of its own
  // (src/export-files.ts). A start removes what a process that died (a crash,
  // a kill past the shutdown grace) left there, and nothing of a live one.
  const exportDirectory = exportDirectoryOf(tenants.uploadStagingDirectory);
  void sweepExportFiles(exportDirectory).catch((error) =>
    log.warn(
      { err: error },
      'Could not sweep the export files a dead process left behind'
    )
  );

  /**
   * The cancellation of one publication export: the client hanging up before
   * the answer is complete (also before this was called), or
   * `H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS` passing. The signal stops the
   * hashing and the export between files and within one; the route still
   * waits for the work to end before it answers, and frees its slot and the
   * content lock then. `done` ends the watch.
   */
  function publicationExportSignal(res: Response): {
    signal: AbortSignal;
    done(): void;
  } {
    const controller = new AbortController();
    // A code `isClientGone` knows: the client's own leaving is logged as
    // that, not as a failure of the host.
    const gone = () =>
      Object.assign(new Error('The client closed the request.'), {
        code: 'ECONNABORTED'
      });
    const onClose = () => {
      if (!res.writableEnded) controller.abort(gone());
    };
    res.once('close', onClose);
    if (res.destroyed || res.req.socket?.destroyed) controller.abort(gone());
    const timer = setTimeout(() => {
      // Logged now, not with the answer: the answer waits for the work to
      // stop, and work on a volume that stopped answering never does — this
      // line is then the host's only trace of it.
      (res.req as HostRequest).log?.error(
        { path: res.req.path },
        'Publication export passed its deadline; its answer waits for its ' +
          'work to stop'
      );
      controller.abort(
        new HostError(
          'The publication export took too long. Try again later.',
          503,
          { code: 'publication-export-timeout', retryAfterSeconds: 30 }
        )
      );
    }, publicationExportTimeout);
    timer.unref?.();
    return {
      signal: controller.signal,
      done() {
        clearTimeout(timer);
        res.off('close', onClose);
      }
    };
  }

  /** What a cancelled publication export answers: why it was cancelled. */
  function cancellationOr(signal: AbortSignal | undefined, error: unknown) {
    return signal?.aborted && signal.reason instanceof Error
      ? signal.reason
      : error;
  }

  /**
   * The source snapshot token a request pins its export to
   * (`X-Source-Snapshot-Token`), validated; `undefined` when absent. Like
   * `If-Match`, a present header always conditions the request.
   */
  function expectedSnapshotToken(req: Request): string | undefined {
    const raw = req.get('x-source-snapshot-token');
    if (raw === undefined) return undefined;
    if (!snapshotTokenPattern.test(raw)) {
      throw new HostError('Invalid source snapshot token.', 400, {
        code: 'invalid-snapshot-token'
      });
    }
    return raw;
  }

  /**
   * Reads stored JSON through h5p-server for a publication: its storage
   * parses without catching, and JSON it cannot parse (or one behind a byte
   * order mark) is a package the catalogue would refuse.
   */
  async function readForPublication<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new PackageFingerprintError(
          'The stored h5p.json or content.json is not valid JSON.'
        );
      }
      throw error;
    }
  }

  /** The stored state of one content as a publication reads it. */
  interface PublicationSource {
    /** `h5p.json` and `content.json`, parsed as the exporter parses them. */
    metadata: IContentMetadata;
    parameters: unknown;
    revision: string;
    snapshot: SourceSnapshot;
  }

  /**
   * Reads the state every publication route works from, the one way they
   * all read it: the stored JSON as the exporter reads it (its content
   * storage, parsed and nothing else — h5p-server's `getContent` would fail
   * on a malformed dependency list with a bare TypeError first), the
   * revision, the checks of a publication export (`422
   * publication-package-invalid`, `422 library-missing`) and the source
   * snapshot. The caller holds the content lock — shared, or exclusive right
   * after a mutation — so all of it describes one stored state, and the pins
   * are checked against that state: `pin.revision` (an `If-Match`, or the
   * revision a mutation answered; `412 ContentRevisionMismatch` with
   * `changed`) before anything is hashed, `pin.token` (a source snapshot
   * token; `412 SourceSnapshotMismatch`) after. A check outside the lock
   * could accept one state and work on another.
   *
   * The signal is checked between the phases and stops the hashing within a
   * file; a read of the stored JSON or of the directory that never returns
   * is not cut short.
   */
  async function readPublicationSource(
    hostReq: HostRequest,
    contentId: string,
    signal: AbortSignal,
    pin: { revision?: string; token?: string },
    changed = 'The content changed before it could be exported.'
  ): Promise<PublicationSource> {
    const contentRoot = hostReq.ctx.paths.content;
    const editor = hostReq.ctx.h5pEditor;
    signal.throwIfAborted();
    const metadata = await readForPublication(() =>
      editor.contentStorage.getMetadata(contentId, hostReq.user)
    );
    const parameters: unknown = await readForPublication(() =>
      editor.contentStorage.getParameters(contentId, hostReq.user)
    );
    const revision = await contentRevision(contentRoot, contentId);
    if (pin.revision !== undefined && pin.revision !== revision) {
      throw new HostError(changed, 412, { code: 'ContentRevisionMismatch' });
    }
    signal.throwIfAborted();
    await assertPublishableLibraries(editor, metadata, parameters);
    signal.throwIfAborted();
    const snapshot = await sourceSnapshot(
      editor,
      contentRoot,
      contentId,
      signal,
      hostReq.user
    );
    if (pin.token !== undefined && pin.token !== snapshot.token) {
      throw new HostError(
        'The content, its media or its libraries changed since the ' +
          'publication was prepared.',
        412,
        { code: 'SourceSnapshotMismatch' }
      );
    }
    return { metadata, parameters, revision, snapshot };
  }

  /**
   * The source snapshot of one stored content as the embedder's source save
   * (stage H, docs/USAGE.md "Source snapshot") stores it next to the package
   * it sends on: the token the pinned download of that package must present,
   * the library manifest, and the `h5p.json` fields and content size the
   * catalogue's source registry keeps. The caller holds the content lock —
   * exclusive right after a mutation, shared otherwise — so the token, the
   * revision and the fields describe one stored state
   * (`readPublicationSource`, whose checks run first: a token the pinned
   * download would refuse to export is no use). `expected.revision` (an
   * `If-Match`, or the revision a mutation answered) is checked under that
   * lock (`412 ContentRevisionMismatch`); `expected.contentBytes` is the size
   * a mutation already measured, so the directory is not walked twice.
   */
  async function describeSource(
    hostReq: HostRequest,
    contentId: string,
    signal: AbortSignal,
    expected: { revision?: string; contentBytes?: number } = {}
  ): Promise<SourceSnapshotDescription> {
    const contentRoot = hostReq.ctx.paths.content;
    const { metadata, revision, snapshot } = await readPublicationSource(
      hostReq,
      contentId,
      signal,
      { revision: expected.revision },
      'The content changed before its source snapshot was taken.'
    );
    // The measure a save reports as `savedBytes` and the embedder charges to
    // its quota: the content directory, not the package.
    const contentBytes =
      expected.contentBytes ??
      (await directorySize(path.join(contentRoot, contentId)));
    // A deadline passed during the last phase still answers the timeout.
    signal.throwIfAborted();
    const text = (value: unknown) =>
      typeof value === 'string' && value ? value : null;
    return {
      contentId,
      revision,
      bookId: bookIdOfMetadata(metadata) ?? null,
      title: text(metadata.title),
      mainLibrary: text(metadata.mainLibrary),
      contentBytes,
      sourceSnapshotToken: snapshot.token,
      snapshotPolicyVersion: SNAPSHOT_POLICY_VERSION,
      libraryManifestHash: snapshot.libraryManifestHash,
      libraryManifestVersion: SNAPSHOT_POLICY_VERSION,
      exportSizeBound: exportSizeBound(snapshot)
    };
  }

  /**
   * The source snapshot a mutation answers when the embedder asked for it
   * (`X-Source-Snapshot: want`): taken under the mutation's own exclusive
   * lock, so it is exactly the state this write left. A replayed key answers
   * none (`source-snapshot-replayed`): its write may lie behind a later one
   * that replaced media under the same revision, which the content no longer
   * tells apart, so the embedder takes the current snapshot as an action of
   * its own (`GET …/source-snapshot`). The write is published before this
   * runs, so a snapshot that cannot be taken never fails the answer: it says
   * why in `sourceSnapshotError` instead, with `sourceSnapshot: null`.
   */
  async function mutationSourceSnapshot(
    hostReq: HostRequest,
    result: MutationResult,
    replayed: boolean
  ): Promise<{
    sourceSnapshot?: SourceSnapshotDescription | null;
    sourceSnapshotError?: {
      code: string;
      message: string;
      retryAfterSeconds?: number;
    };
  }> {
    // A deletion leaves nothing to describe.
    if (result.revision === undefined) return {};
    if (replayed) {
      return {
        sourceSnapshot: null,
        sourceSnapshotError: {
          code: 'source-snapshot-replayed',
          message:
            'This answer repeats an earlier save, so it carries no source ' +
            'snapshot of its own. Read the current one.'
        }
      };
    }
    let watch: ReturnType<typeof publicationExportSignal> | undefined;
    try {
      watch = publicationExportSignal(hostReq.res as Response);
      return {
        sourceSnapshot: await describeSource(
          hostReq,
          result.contentId,
          watch.signal,
          { revision: result.revision, contentBytes: result.savedBytes }
        )
      };
    } catch (error) {
      const reason = cancellationOr(watch?.signal, error);
      // A coded HostError was written to be read by the embedder (the 412,
      // the 422s, the timeout); anything else is this host's failure.
      if (reason instanceof HostError && reason.code) {
        return {
          sourceSnapshot: null,
          sourceSnapshotError: {
            code: reason.code,
            message: reason.message,
            ...(reason.retryAfterSeconds === undefined
              ? {}
              : { retryAfterSeconds: reason.retryAfterSeconds })
          }
        };
      }
      if (!watch?.signal.aborted) {
        hostReq.log.error(
          { err: reason, contentId: result.contentId },
          'Could not take the source snapshot of a saved content'
        );
      }
      return {
        sourceSnapshot: null,
        sourceSnapshotError: {
          code: 'source-snapshot-failed',
          message:
            'The source snapshot of the saved content could not be taken.'
        }
      };
    } finally {
      watch?.done();
    }
  }

  interface BuiltExport {
    /** The package, a private temp file the caller now owns. */
    file: string;
    filename: string;
    /** The revision the package was built from. */
    revision: string;
    bookId: string | null;
    snapshot?: SourceSnapshot;
  }

  /**
   * Builds the `.h5p` export of one content into a private temp file under a
   * *shared* content lock — an export walks the whole content directory, so it
   * must not straddle the rename that publishes a save — held only for as
   * long as the bytes take to reach the file, never for as long as a client
   * takes to download them. `exportContent` resolves before its pipe
   * finishes (see PackageExporter), so the write stream's `finish` is the
   * true end of the build, and the lock is held until then.
   *
   * `pin.revision` (an `If-Match`) is checked against the same locked state
   * the export then reads: a check outside the lock could accept one state
   * and export another. A mismatch is a `412` before anything is exported.
   *
   * Every file the exporter opens is tracked (export-reads.ts): a read error
   * fails the export rather than the process, and a failure of any kind
   * closes what it opened and refuses what it asks for next, so h5p-server's
   * exporter — which offers no way to stop it — ends promptly. The content
   * lock is held until it has: a save must not replace files the exporter is
   * still opening.
   *
   * A publication export (`publication`) is pinned to a source snapshot
   * token too, checked under the same lock (`readPublicationSource`), looks
   * for room for its size bound on the export volume before it writes, and
   * stops on its signal.
   */
  async function buildExport(
    hostReq: HostRequest<{ contentId: string }>,
    contentId: string,
    pin: { revision?: string },
    publication?: { token: string; signal: AbortSignal }
  ): Promise<BuiltExport> {
    const contentRoot = hostReq.ctx.paths.content;
    const editor = hostReq.ctx.h5pEditor;
    const file = path.join(
      exportDirectory,
      exportFileName(publication ? 'publication' : 'export')
    );
    try {
      publication?.signal.throwIfAborted();
      await ensureExportDirectory(exportDirectory);
      return await withContentLock(
        contentRoot,
        async () => {
          let metadata: IContentMetadata;
          let revision = '';
          let snapshot: SourceSnapshot | undefined;
          if (publication) {
            ({ metadata, revision, snapshot } = await readPublicationSource(
              hostReq,
              contentId,
              publication.signal,
              { revision: pin.revision, token: publication.token }
            ));
            await assertExportRoom(exportSizeBound(snapshot));
            publication.signal.throwIfAborted();
          } else {
            metadata = (await editor.getContent(contentId, hostReq.user)).h5p;
            if (pin.revision !== undefined) {
              revision = await contentRevision(contentRoot, contentId);
              if (pin.revision !== revision) {
                throw new HostError(
                  'The content changed before it could be exported.',
                  412,
                  { code: 'ContentRevisionMismatch' }
                );
              }
            }
          }
          // The package is one tenant's whole content, so it is created
          // private, and `wx` refuses a name that is somehow taken already.
          const out = fsSync.createWriteStream(file, {
            flags: 'wx',
            mode: 0o600
          });
          const written = new Promise<void>((resolve, reject) => {
            out.once('finish', resolve);
            out.on('error', reject);
          });
          // Disk errors can arrive while exportContent is still adding files.
          // Observe them now; awaiting the original promise below still fails.
          written.catch(() => undefined);
          const reads = new ExportReads((reason) => out.destroy(reason));
          out.on('error', (error) => reads.fail(error));
          const onAbort = () => {
            const reason = publication!.signal.reason;
            reads.fail(
              reason instanceof Error ? reason : new Error(String(reason))
            );
          };
          publication?.signal.addEventListener('abort', onAbort, {
            once: true
          });
          guardExportReads(editor.contentStorage);
          guardExportReads(editor.libraryManager);
          try {
            try {
              await reads.run(() =>
                editor.exportContent(contentId, out, hostReq.user)
              );
            } catch (error) {
              // The exporter failed and will never end its output: close what
              // it opened, and the file.
              reads.fail(
                error instanceof Error ? error : new Error(String(error))
              );
              throw error;
            }
            await written;
          } catch (error) {
            out.destroy();
            // A file destroyed before it was opened is still created once
            // the open completes: remove it after the stream closed.
            await finished(out).catch(() => undefined);
            await fs.rm(file, { force: true }).catch(() => undefined);
            // The first failure is the cause; what the torn-down streams
            // raised after it is not.
            throw reads.reason ?? error;
          } finally {
            publication?.signal.removeEventListener('abort', onAbort);
          }
          return {
            file,
            filename: `${String(metadata.title || 'interactive-book')
              .replace(/[^A-Za-z0-9._-]+/g, '-')
              .slice(0, 100)}.h5p`,
            revision,
            bookId: bookIdOfMetadata(metadata) ?? null,
            snapshot
          };
        },
        { mode: 'shared' }
      );
    } catch (error) {
      await fs.rm(file, { force: true }).catch(() => undefined);
      // A cancelled publication export answers with the reason it was
      // cancelled for, not with whatever the torn-down stream raised.
      throw outOfSpaceAsBusy(cancellationOr(publication?.signal, error));
    }
  }

  /**
   * What the export of one content would be, for the routes that describe it
   * without building it — the preflight and the content JSON, which must
   * agree on the fingerprint of one snapshot (the embedder takes the base of
   * a content-only publication from the first and the catalogue checks it
   * against the second's). The state is read under the shared content lock,
   * pinned as `readPublicationSource` pins it; the analysis runs with the lock
   * given back, from the hashes and the parsed JSON alone (it reads library
   * semantics, which change only with the host stopped). The caller holds a
   * publication slot. A deadline passed during the analysis, which no signal
   * stops, still answers the timeout.
   */
  async function analyzePublication(
    hostReq: HostRequest,
    contentId: string,
    signal: AbortSignal,
    pin: { revision?: string; token?: string }
  ): Promise<PublicationSource & { analysis: SnapshotAnalysis }> {
    const source = await withContentLock(
      hostReq.ctx.paths.content,
      () => readPublicationSource(hostReq, contentId, signal, pin),
      { mode: 'shared' }
    );
    const analysis = await analyzeSnapshot(
      hostReq.ctx.h5pEditor,
      source.snapshot,
      source.metadata,
      source.parameters
    );
    signal.throwIfAborted();
    return { ...source, analysis };
  }

  root.get('/api/v1/content/:contentId/download', async (req, res, next) => {
    const hostReq = req as HostRequest<{ contentId: string }>;
    let file: string | undefined;
    let slot: PublicationSlot | undefined;
    let watch: ReturnType<typeof publicationExportSignal> | undefined;
    try {
      assertContentId(req.params.contentId);
      const contentId = req.params.contentId;
      // A publication pins its export to the source snapshot its preflight
      // answered, together with the revision (docs/USAGE.md, "Publication
      // snapshot"); without the header this is the plain download.
      const token = expectedSnapshotToken(req);
      const revision = ifMatchRevision(req);
      if (token !== undefined && revision === undefined) {
        throw new HostError(
          'An export pinned to a source snapshot needs If-Match too.',
          428,
          { code: 'publication-precondition-required' }
        );
      }
      if (token !== undefined) {
        slot = takePublicationExportSlot(hostReq.tenant.distributorId);
        watch = publicationExportSignal(res);
      }
      const built = await buildExport(
        hostReq,
        contentId,
        { revision },
        token !== undefined && watch
          ? { token, signal: watch.signal }
          : undefined
      );
      file = built.file;
      // A deadline that passed, or a client that left, while the lock was
      // given back is still that: the package is removed below.
      watch?.signal.throwIfAborted();
      watch?.done();
      // The lock is gone; the file is streamed out and removed below, once
      // the download completes or the client drops — also when it dropped
      // while the package was being built. A pinned download keeps its slot
      // (and so its share of the export volume) until then: the embedder
      // reads it while it uploads it on.
      if (built.snapshot) {
        res.setHeader('X-Source-Snapshot-Token', built.snapshot.token);
        res.setHeader('X-Content-Revision', built.revision);
      }
      res.attachment(built.filename);
      res.setHeader('Content-Length', (await fs.stat(file)).size);
      await pipeline(fsSync.createReadStream(file), res);
    } catch (error) {
      next(mapContentNotFound(error));
    } finally {
      watch?.done();
      if (file) await fs.rm(file, { force: true }).catch(() => undefined);
      slot?.release();
    }
  });

  // The publication preflight (docs/USAGE.md, "Publication snapshot"): what
  // the embedder needs before it sends anything — the source snapshot token
  // to pin the export to, the archive fingerprint that tells a patch from a
  // minor, an upper bound of the size, and the catalogue limits the export
  // would exceed. It builds no package: under the shared content lock it
  // hashes the files the export would pack (the token), and from those
  // hashes and the stored JSON it derives what that export would be
  // (`analyzeSnapshot`). `If-Match`, when sent, is checked under the same
  // lock (412).
  root.get(
    '/api/v1/content/:contentId/publication-preflight',
    async (req, res, next) => {
      const hostReq = req as HostRequest<{ contentId: string }>;
      let slot: PublicationSlot | undefined;
      let watch: ReturnType<typeof publicationExportSignal> | undefined;
      try {
        assertContentId(req.params.contentId);
        const contentId = req.params.contentId;
        const pinned = ifMatchRevision(req);
        slot = takePublicationExportSlot(hostReq.tenant.distributorId);
        watch = publicationExportSignal(res);
        const { analysis, ...state } = await analyzePublication(
          hostReq,
          contentId,
          watch.signal,
          { revision: pinned }
        );
        res.json({
          contentId,
          revision: state.revision,
          bookId: bookIdOfMetadata(state.metadata) ?? null,
          sourceSnapshotToken: state.snapshot.token,
          snapshotPolicyVersion: SNAPSHOT_POLICY_VERSION,
          libraryManifestHash: state.snapshot.libraryManifestHash,
          sourceArchiveFingerprint: analysis.sourceArchiveFingerprint,
          fingerprintPolicyVersion: FINGERPRINT_POLICY_VERSION,
          fingerprintStable: analysis.fingerprintStable,
          exportSizeBound: analysis.exportSizeBound,
          entryCount: analysis.entryCount,
          inflatedBytes: analysis.inflatedBytes,
          contentJsonBytes: analysis.contentJsonBytes,
          rootVmbExam: analysis.rootVmbExam,
          archiveReadPolicy: {
            version: archiveReadPolicy.version,
            exceededLimits: analysis.exceededLimits
          }
        });
      } catch (error) {
        next(mapContentNotFound(cancellationOr(watch?.signal, error)));
      } finally {
        watch?.done();
        slot?.release();
      }
    }
  );

  // The current source snapshot of one content (stage H, docs/USAGE.md
  // "Source snapshot"): what a source save that follows no mutation of its
  // own pins its export to, and what the embedder compares with the source
  // the catalogue holds to tell whether the working copy is the one stored
  // there. Builds no package; under the shared content lock it hashes the
  // files the export would pack, as the preflight does, within a publication
  // slot. `If-Match`, when sent, is checked under the same lock (412).
  root.get(
    '/api/v1/content/:contentId/source-snapshot',
    async (req, res, next) => {
      const hostReq = req as HostRequest<{ contentId: string }>;
      let slot: PublicationSlot | undefined;
      let watch: ReturnType<typeof publicationExportSignal> | undefined;
      try {
        const contentId = assertContentId(req.params.contentId);
        const pinned = ifMatchRevision(req);
        slot = takePublicationExportSlot(hostReq.tenant.distributorId);
        watch = publicationExportSignal(res);
        const { signal } = watch;
        const description = await withContentLock(
          hostReq.ctx.paths.content,
          () =>
            describeSource(hostReq, contentId, signal, { revision: pinned }),
          { mode: 'shared' }
        );
        // A deadline that passed while the lock was given back is still one,
        // as in the pinned download.
        signal.throwIfAborted();
        res.json(description);
      } catch (error) {
        next(mapContentNotFound(cancellationOr(watch?.signal, error)));
      } finally {
        watch?.done();
        slot?.release();
      }
    }
  );

  // The parameters of a content-only publication — stage F's surface
  // (docs/USAGE.md, "Publication snapshot"): `content/content.json`
  // exactly as the export of the pinned snapshot writes it, given only while
  // the rest of that export still has the base fingerprint the caller names.
  // No package is built for it: like the preflight, the route derives what
  // the export would be from the files it hashes under the shared content
  // lock (`analyzePublication`, pinned against the real exporter by
  // test/publication-snapshot.test.js), and the export's `content.json` is
  // the parsed parameters written back (`SnapshotAnalysis.contentJson`).
  // The host cannot know what the catalogue holds: the caller names the base
  // (its `editor-links` value) and the catalogue checks it again. Everything is
  // required: `If-Match`, `X-Source-Snapshot-Token` and
  // `X-Expected-Archive-Fingerprint`. Another base is `409 archive-changed`:
  // the change has to be published as a whole package — also when the export
  // renames a file of the snapshot, which leaves it no fingerprint to compare.
  // A base of another fingerprint policy (a well-formed `fp1:` one too) is
  // malformed here, `400 invalid-archive-fingerprint`: it could never equal
  // this export's.
  root.get(
    '/api/v1/content/:contentId/content-json',
    async (req, res, next) => {
      const hostReq = req as HostRequest<{ contentId: string }>;
      let slot: PublicationSlot | undefined;
      let watch: ReturnType<typeof publicationExportSignal> | undefined;
      try {
        assertContentId(req.params.contentId);
        const contentId = req.params.contentId;
        const token = expectedSnapshotToken(req);
        const revision = ifMatchRevision(req);
        const base = req.get('x-expected-archive-fingerprint');
        if (
          token === undefined ||
          revision === undefined ||
          base === undefined
        ) {
          throw new HostError(
            'The content JSON of a publication needs If-Match, ' +
              'X-Source-Snapshot-Token and X-Expected-Archive-Fingerprint.',
            428,
            { code: 'publication-precondition-required' }
          );
        }
        if (!fingerprintPattern.test(base)) {
          throw new HostError('Invalid archive fingerprint.', 400, {
            code: 'invalid-archive-fingerprint'
          });
        }
        slot = takePublicationExportSlot(hostReq.tenant.distributorId);
        watch = publicationExportSignal(res);
        const { analysis, ...state } = await analyzePublication(
          hostReq,
          contentId,
          watch.signal,
          { revision, token }
        );
        if (analysis.sourceArchiveFingerprint !== base) {
          throw new HostError(
            'The book changed beyond its content: its files, media or ' +
              'libraries differ from the published base. Publish the whole ' +
              'package.',
            409,
            { code: 'archive-changed' }
          );
        }
        if (analysis.contentJsonBytes > archiveReadPolicy.maxContentJsonBytes) {
          throw new HostError(
            `The content JSON is larger than the catalogue accepts ` +
              `(${archiveReadPolicy.maxContentJsonBytes} bytes).`,
            413,
            { code: 'content-json-too-large' }
          );
        }
        res.setHeader('X-Source-Snapshot-Token', state.snapshot.token);
        res.setHeader('X-Content-Revision', state.revision);
        res.setHeader(
          'X-Source-Archive-Fingerprint',
          analysis.sourceArchiveFingerprint
        );
        res.type('application/json').send(analysis.contentJson);
      } catch (error) {
        next(mapContentNotFound(cancellationOr(watch?.signal, error)));
      } finally {
        watch?.done();
        slot?.release();
      }
    }
  );

  root.delete(
    '/api/v1/content/:contentId',
    tenantLock,
    async (req, res, next) => {
      try {
        assertContentId(req.params.contentId);
        // Undoing a generation the embedder is about to charge back is booked
        // against that generation, not as a separate deletion.
        const reason =
          usageReason(req) === 'rollback'
            ? GENERATION_REASON
            : 'content-delete';
        const result = await mutateContent({
          ...mutationOptions(req, reason),
          id: req.params.contentId,
          fingerprint: null,
          deleted: true,
          save: async () => ({ contentId: req.params.contentId })
        });
        // Derived data, outside the transaction: a failure costs disk only.
        await removeRawArchives(
          (req as HostRequest).ctx.paths.content,
          req.params.contentId
        ).catch((error) =>
          (req as HostRequest).log.warn(
            { err: error, contentId: req.params.contentId },
            'Could not remove the unpacked raw archives of deleted content'
          )
        );
        res.json(result);
      } catch (error) {
        next(mapContentNotFound(error));
      }
    }
  );

  root.use(editContent);
  // The editor save, with the size accounting the embedder charges to its
  // quota: the content directory is measured before and after the write and
  // the response carries `savedBytes` and the signed `deltaBytes`, alongside
  // the `operationId` and the new `revision` of contract version 3. Like a
  // generation, it gives a new book a book id, keeps the id of a stored book
  // and gives one to a stored book that has none, in its canonical form
  // (book-id.ts); the answer carries the saved `bookId`. A new content must
  // be a book, a stored one keeps its root or becomes one (root-library.ts).
  root.patch(
    '/api/v1/content/:contentId',
    tenantLock,
    async (req, res, next) => {
      try {
        assertContentId(req.params.contentId, { creatable: true });
        const hostReq = req as HostRequest;
        usageReason(req);
        // Not in the fingerprint: it says what this request may read, not
        // what it writes, and an embedder may recompute it for a retry.
        const pasteSources = parsePasteSourcesHeader(
          req.get('x-h5p-paste-sources')
        );
        // As for generated content: refuse before the fingerprint is taken.
        savePayload(req.body);
        const result = await mutateContent({
          ...mutationOptions(req, 'editor-save'),
          id: numericContentId.test(req.params.contentId)
            ? req.params.contentId
            : undefined,
          fingerprint: req.body,
          save: () =>
            saveEditorContent(
              hostReq.ctx,
              hostReq.user,
              req.params.contentId,
              req.body,
              {
                bookId: 'keep',
                keepStoredBookId: true,
                pasteSources,
                bookRoot: true
              }
            )
        });
        res.json(result);
      } catch (error) {
        next(mapContentNotFound(error));
      }
    }
  );
  // Sets the book id of a stored content (contract version 10): `{ bookId:
  // "new" }` draws a fresh one, `{ bookId: <uuid> }` restores a given one —
  // the embedder's answer to a package id another book already holds, or to
  // a stored id the catalogue does not know. A mutation like a save: the
  // same headers (`If-Match` conditions it), journalled and idempotent, the
  // answer carrying the usual fields and the `bookId` it wrote. Nothing but
  // `h5p.json`'s `authorComments` changes meaning (src/routes/content.ts).
  root.post(
    '/api/v1/content/:contentId/book-id',
    tenantLock,
    async (req, res, next) => {
      try {
        const contentId = assertContentId(req.params.contentId);
        const hostReq = req as HostRequest;
        usageReason(req);
        const requested = (req.body as { bookId?: unknown } | undefined)
          ?.bookId;
        // `keep` is an import's default, not something to set.
        const bookId = requested === 'keep' ? undefined : requested;
        const mode = bookIdMode(bookId);
        const result = await mutateContent({
          ...mutationOptions(req, 'book-id'),
          id: contentId,
          fingerprint: { bookId: mode },
          save: () => saveBookId(hostReq.ctx, hostReq.user, contentId, mode)
        });
        res.json(result);
      } catch (error) {
        next(mapContentNotFound(error));
      }
    }
  );
  // The preview bridge posts readiness and session messages to
  // `parentOrigin`, so it gets the editor's allowlist check. Without the
  // parameter a framed preview posts to its own origin.
  root.get('/api/v1/content/:contentId/render', (req, res, next) => {
    try {
      assertAllowedParentOrigin(req.query.parentOrigin, allowedParentOrigins);
    } catch (error) {
      next(error);
      return;
    }
    next();
  });
  root.use(renderContent);
  root.use('/h5p', (req, res, next) => {
    if (!isSafeH5pSubPath(req.path)) {
      next(new HostError('Invalid content id.', 400));
      return;
    }
    // These are user-controlled files, including files uploaded before the
    // current validation policy. Apply the same policy to full and Range
    // responses. Never apply this sandbox to the trusted editor/library JS.
    const file = /^\/(?:content\/\d+|temp-files)\/(.+)$/i.exec(req.path);
    if (file) {
      let filename: string;
      try {
        filename = decodeURIComponent(file[1]);
      } catch {
        next(new HostError('Invalid request path.', 400));
        return;
      }
      res.setHeader(
        'Content-Security-Policy',
        `sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors ${frameAncestors}`
      );
      if (!mayDisplayInline(filename)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    }
    next();
  });
  // h5p-server measures every image upload with `image-size`, whose ICNS,
  // JPEG XL and HEIF parsers can be looped forever by a crafted file (see
  // upload-guard.ts); refuse those before the GPL router ever sees them. The
  // editor's own uploads land here too, so they answer to the same rule about
  // HTML and scripts as `/api/v1/temporary-files`.
  root.use('/h5p', async (req, res, next) => {
    try {
      if (req.files) {
        const files = uploadedFiles(req);
        assertUploadAllowed(files);
        await assertUploadedImagesSafe(files);
      }
      next();
    } catch (error) {
      next(error);
    }
  });
  // Files of a raw content archive (`vmbraw`), unpacked on first request
  // (raw-archives.ts). After the sandbox above, which they need like every
  // content file, and before the GPL router, which knows only stored files and
  // gets every request this does not answer.
  root.get('/h5p/content/:contentId/*', (req, res, next) => {
    const hostReq = req as HostRequest<{ contentId: string }>;
    rawArchives
      .serve(
        {
          contentRoot: hostReq.ctx.paths.content,
          contentId: req.params.contentId,
          file: (req.params as Record<string, string>)[0],
          contentWhitelist: () => hostReq.ctx.h5pEditor.config.contentWhitelist,
          log: hostReq.log
        },
        req,
        res,
        next
      )
      .catch(next);
  });
  // No per-viewer state is kept, and h5p-express answers its state route with
  // an empty 403 in that case; the editor core asks anyway (user-data-stub.ts).
  root.use('/h5p/contentUserData', contentUserDataStub());
  // The offline policy at the AJAX endpoint (offline-ajax.ts): the actions
  // that would reach the remote catalogue are refused, and the library list
  // the editor core asks for with the catalogue off is answered here, since
  // the GPL router only knows the per-library variant of that action.
  root.use('/h5p', rejectRemoteCatalogueActions());
  root.use('/h5p', legacyLibraryList());
  root.use('/h5p', maskRouterServerErrors(log));
  root.use('/h5p', (req, res, next) => {
    (req as HostRequest).tenant.h5pRouter(req, res, next);
  });

  app.use(routePrefix, root);
  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use(createErrorHandler(log));
  return app;
}
