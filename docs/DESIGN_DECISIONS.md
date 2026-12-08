# Design decisions

Limits this host accepts on purpose, and behaviour that looks like a bug but
is not. Each decision names the condition under which it should be revisited:
before "fixing" one, check whether that condition holds. Facts about upstream
code were checked against the versions in `package-lock.json` and the
committed `assets/h5p`; re-check them after an upgrade.

## Accepted limits

### The number of tenants on disk is unbounded

Every new `X-Distributor-Id` creates a tenant directory (content, journal,
locks) and an editor/player pair (`src/tenant-manager.ts`). Built editors are
an LRU cache (`H5P_HOST_TENANT_CACHE_MAX`), concurrent constructions are
capped (`H5P_HOST_TENANT_INIT_MAX`, `503 tenant-busy` beyond it), and eviction
drops only the cache entry — the directory holds saved content and stays.
This is acceptable because every request needs the shared secret and an id
matching `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, and only the embedder's trusted
proxy reaches the host, so tenant creation is not open to anonymous callers.

**Revisit when** the host is reachable by anything other than one trusted
proxy, ids become attacker-influenced, or creating a tenant gets expensive.
Then add a tenant registry or a storage quota with its own retention policy
for directories — never tie deletion to cache eviction.

### One flat save body

Both save endpoints (`PATCH /api/v1/content/:id` and
`POST /api/v1/generated-content`) take `{ library, params, metadata }`, with
`params` holding the content parameters directly, never a nested
`params.params`. `src/save-payload.ts` checks the top-level shape (a library
string, `params` and `metadata` objects) and the nesting depth, and answers
`400` before h5p-server is called. It cannot reject a nested `params.params`
by itself: a content type may well have a field named `params`, so the
producers must keep that rule. Producers are the editor bridge
(`web/editor-host.js`) and the embedder's own content generator.

**Revisit when** a new producer or consumer appears. Any change to the shape
is a contract change (see [DEVELOPMENT.md](DEVELOPMENT.md#changing-the-embedding-contract)).

### Temporary storage is measured by walking the directory

`directorySize` (`src/temp-storage.ts`) is a recursive `O(files)` walk on hot
paths: temporary uploads under `H5P_HOST_MAX_TEMP_BYTES`, and the byte delta
of every content mutation (`src/content-transactions.ts`). Within one
process the count is consistent — incoming bytes are reserved
(`TempReservations`), the walk runs only with nothing in flight, and a file
vanishing mid-walk is skipped. What remains is by design: the reservations
live in that process's memory, so two processes accepting uploads for one
tenant on a shared volume do not see each other's in-flight bytes; the cap is
per tenant (N tenants may stage N × cap); and it is a burst guard rather than
a quota (multipart data is staged before the check; unpacking and metadata
add bytes after it).

**Revisit when** profiling shows the walk is hot, aggregate staging threatens
the disk, or several processes accept uploads for the same tenants at once
(the counter below would then need cross-process coordination too). Then
keep an in-memory per-tenant byte counter (added on upload, resynchronised by
the janitor sweep) and sum it for an aggregate cap.
Do not build incremental accounting into the content save itself: it would
couple to h5p-server's write internals. A directory-mtime cache does not work
(a growing file does not change its directory's mtime).

### Distributor ids are case-sensitive

The host keys tenants by the `X-Distributor-Id` string exactly as received.
The embedder passes through an id minted by its own identity source, and uses
the same string for its quota accounting, so lower-casing it here alone would
split one distributor's content from its quota.

A data directory on a case-insensitive filesystem would still resolve two
spellings of one id to one directory, so there the host serves an id only
under the spelling its directory was created with and answers `409` to the
other (`TenantManager.ownsTenantDirectory`).

**Revisit when** the id source stops producing case-stable ids. Normalise at
the source (the embedder's resolver), not only in the host; the host may then
additionally reject an unexpected case.

### The image-size DoS fix is maintained locally

h5p-server measures every image upload with `image-size`, whose ICNS
(GHSA-w3rx-r6r6-pgpr) and JXL/HEIF (GHSA-5p2g-fcmc-qvqq) parsers loop forever
on a crafted file. The host pins `image-size` 1.2.1 through `overrides`,
patches it in `postinstall` (`scripts/patch-image-size.mjs`), refuses to start
on an unpatched copy (`src/image-size-patch.ts`) and rejects the three
signatures with `415` before the upload reaches h5p-server
(`src/upload-guard.ts`). `npm run audit:ci` allows exactly these two
advisories until the expiry date in `scripts/audit-allowlist.mjs`.

`image-size` 2.0.3 fixes both advisories, but there is no fixed 1.x release,
and h5p-server (9.3.3, and 10.x as well) depends on `^1.0.2` and calls the
1.x default export synchronously with a buffer or a temporary file path. The
2.x API differs, so raising the override alone would break image uploads.

**Revisit when** a fixed 1.x release appears, h5p-server moves to 2.x, or a
compatibility adapter around 2.x is adopted — and before the allowlist
expires. Retirement steps are in
[DEVELOPMENT.md](DEVELOPMENT.md#the-image-size-fix).

### Missing translations fall back to English

The host accepts `?lang=en`, `ru`, `es` and `ka` independently for each
request. Missing, empty, unsupported or ambiguous `lang` values select
English,
independently of `EDITOR_LANGUAGE`. Installed content types supply their own semantics translations;
missing translations in them fall back to the originals. Host overlays add
Russian and Georgian offline player labels and a Georgian editor UI on top
of the vendored English file. Less common upstream strings retain English.
These overlays live outside the vendored runtime and do not change content.

**Revisit when** h5p-server and the editor runtime ship these translations:
remove the corresponding overlays once the upstream files cover them.

### Save, import and render are synchronous

Each endpoint answers within its own HTTP request; the host has no job or
polling API. Long-running work (generating a book) is queued by the embedder,
which calls the host only for the short final steps. The one host-side step
that can run long, unpacking an imported package, has a backstop:
`H5P_HOST_IMPORT_TIMEOUT_MS` bounds only the wait for h5p-server's
`uploadPackage`, so the request fails and the content lock is released. It
does not bound the whole request — hashing the upload comes before it, the
save after it — nor cancel the unpacking, which keeps running; should it
finish, its files land in the tenant's temporary storage and expire unused
(see the comment above `importTimeoutMs` in `src/app.ts`).

**Revisit when** a host operation itself outgrows the embedder's proxy
timeout (upgrading content types across a tenant, importing hundreds of
megabytes of media). Then add an explicit job endpoint for that operation,
not a general job system.

### Operation receipts outlive their requests

A completed mutation keeps its receipt (fingerprint and result) so that a
late retry or a recovered embedder job gets the first answer instead of
writing twice or losing a charge. Unacknowledged receipts are never removed
by age; acknowledged ones move to `operations/acked/` and are deleted after
`H5P_HOST_OPERATION_RETENTION_MS` (`pruneOperations` describes the one
exception, generation writes). Back up `tenants/*/operations/` consistently
with the embedder's own job and usage records, and watch its size.

### Indexed access is not checked by the compiler

`tsconfig.json` sets `strict` but not `noUncheckedIndexedAccess`. Checked
2026-10-10: each of its 27 reports in `src/` was an index that cannot be
missing — `split(...)[0]`, a bounds-checked loop, a group of a regular
expression that matched, a parameter the route itself declares — so the
flag would add assertions, not catch bugs.

**Revisit when** `src/` starts indexing data whose shape it does not control
(parsed packages, request bodies) without validating it first.

### Exam packages are kept whole

A package with a root `vmbExam` keeps every file of its `content/` and the
dependencies its `h5p.json` declares (`src/h5p/exam-package.ts`), although
the open parameters reference only part of them. The host cannot see what
the encrypted chapter references, so it keeps everything that chapter might
use. The cost is quota for files nothing uses, and every declared library's
whole tree loaded by the player page. A content upgrade does not rewrite the
ciphertext either: a conflict it causes is refused with
`exam-library-conflict`, and the backend re-publishes the exam. Only a
conflict between the open part and what the exam adds is refused; two
versions within either alone are ordinary H5P and stay.

The editor's "Upload" tab does not know this mode: it keeps only what the
open part references, as for any package. Whether the exam's files exist
cannot tell such a save apart — a new publication may reuse the old names
with new ciphertext — so a save that does not come from an import must carry
the stored `vmbExam` unchanged (`exam-import-required`), and the files of
`vmbExam.media` must be stored (`exam-media-missing`).

**Revisit when** the publisher sends an open manifest of the libraries and
files the exam chapter uses: then only those need keeping.

### Outdated packages are stored without a semantic media check

With `x-import-outdated-libraries: keep` a package on library versions this
host does not have is stored as it is (`src/h5p/outdated-package.ts`):
`h5p.json`, `content.json` and every `content/` file under its own name. The
semantics that say which fields hold files belong to the missing versions,
so the media check of an ordinary import cannot run: a `{ path, mime }`
object stands for a file reference instead, and a field that holds a file
without `mime`, or a text field shaped like one, is judged wrongly. Files
nothing references are kept and count towards the byte delta. Both are
corrected by the save after the upgrade in the editor, which scans the
upgraded parameters with the installed semantics (`media-missing`) and drops
unreferenced files (`src/h5p/missing-library-update.ts`). Until then the
content is on versions the host does not have, like content a library
update left behind: the player and the download fail. Only versions with a
newer installed one are accepted, so the editor can always offer the
upgrade; an exam package is refused, its ciphertext being written for the
declared versions.

**Revisit when** packages arrive on versions that are neither installed nor
upgradable, or content must play before an author opens it. Then the
upgrade has to run on the server (the core's upgrade scripts in a sandbox)
at import time.

### The host takes the embedder's word for which books may be pasted from

`X-H5P-Paste-Sources` grants a read inside the tenant, and the host checks only
its form (`src/paste-sources.ts`): it has no idea who may read what. So this
depends entirely on the embedder's proxy building the list and replacing a
value the browser sent, like the tenant header, whose trust rests on the same
shared secret. A signature over the list would add nothing against a proxy that
builds it wrongly.

**Revisit when** anything other than one trusted proxy can reach the host, or
the host gets a permission model of its own: then it decides this itself.

### Content stored on another root library keeps it

A new content is a book — `VMB.InteractiveBook` — and the save routes refuse
any other main library (`src/root-library.ts`), but a content stored before
the rule (a stock `H5P.InteractiveBook`) opens, upgrades and saves on its own
root, and may move to the book. Refusing its saves would lock such books
until they are migrated, which happens at the owner's choice: the embedder
converts a stock book when it is imported again, and
`npm run migrate:root-to-vmb` converts the stored ones in place (USAGE.md,
"Migrating stored books to the book root"). Nor does the
editor page's content-type list (`GET /h5p/ajax?action=libraries`) shrink
to the book: the page only hides the menu, because the vendored editor's
save upgrades the content to the newest version of its main library that
this list names (`getContent`), and a list without the stored root would
silently stop that upgrade for exactly these books. The import routes stay
unrestricted: the embedder stores its catalogue preview copies through them
as published, and converts an author's stock book itself.

**Revisit when** the stored content on other roots has been migrated, or
the owner decides such books may no longer be saved: then
`assertSaveRoot` drops the stored-root exception.

### The book-root migration writes outside `mutateContent`

`scripts/migrate-root-to-vmb.mjs` rewrites a stored book's `h5p.json` and
`content.json` under the tenant's exclusive content lock, each file through a
temporary file and a rename, instead of a journalled transaction. A
transaction would record an operation the embedder then accounts as usage,
for a change of a few bytes the author did not make; the lock is what keeps
the host's own readers and writers from meeting a half-written book, and the
order (`content.json`, then `h5p.json`, the candidate test reading
`h5p.json`) makes a crash between the two leave a book the next run converts
again. The copies in the run's backup directory replace the transaction's
backup.

**Revisit when** a migration has to change more than these two files, or
the embedder must learn of the change (then: a journalled mutation with its
own usage reason).

### The upload preflight does not count media pasted from another book

`check-media-size` answers `0` bytes for a reference to another book
(`src/media-size.ts`) and does not open its file, so near the limit the
preflight can admit an upload the save then refuses with `413
book-media-too-large`. Measuring it would need the file's size, which the
route must not read or answer: it is not told which books the caller may read
(`X-H5P-Paste-Sources` belongs to the save), and a size says that a file exists
and how large it is. The save measures the real result, so no limit is passed.

**Revisit when** the preflight is told the allowed sources too: then it can
count those, and only those.

### Only a save is repeated after a session renewal

When the frame's session lapses (`session-expired`, docs/USAGE.md), the
editor page repeats nothing but a save the expired session refused with
`401`, under its own key, on the parent's `session-renewed` — or one whose
save-time library upgrade the lapsed session stopped before anything was
sent, or one the editor did not answer while a request was refused with
`401`, which the renewal runs again from the editor (the page runs that
upgrade itself, so it sees what failed). The core's own
requests — a media upload, a library load or install — are not repeated: the
bridge sees their `401` only in `loadend`, after the core has already handled
the failure and shown its own message, and repeating them behind the core's
back would mean pretending a result the core has discarded. The author
repeats the action. A save that failed otherwise (a network failure, a 5xx,
the request deadline) is not repeated on renewal either: it stays pending as
before and goes out again with the author's next save. The player page
repeats nothing at all: the embedder reloads its frame. Elements report no
status, so their failures cost one probe request to the embedder each time,
one at a time — only under a parent on another origin. A frame on its
parent's origin shares the parent's session, whose lapse the parent sees in
its own requests, so the player page there watches nothing and posts no
`session-expired`; the editor page still posts it on a `401`, since it
already sees the status of its own requests and of the core's
XMLHttpRequests and the signal costs it no request (it has no probe, so a
failed element tells it nothing — except a script of its own content upgrade,
whose URL it fetches once more after the failure to learn the status: one
request after a failure (two when a `2xx` there led to a reload that failed
again), not one per view, and to the same URL, which every deployment
answers).

**Revisit when** the core exposes a hook that lets a request be retried
before it reports a failure, when an embedder needs a pending save
repeated on renewal whatever refused it, or when an embedder gives a frame
on its own origin a session apart from its own (a cookie scoped to the
host's prefix): the player page would then not notice that session lapse.

### Raw archive markup is trusted like the parameters

`VMB.SyncLesson` inserts the HTML and XML articles of its raw archive
(`src/raw-archives.ts`) into the player page. They never pass h5p-server's
`SemanticsEnforcer`, which filters the HTML of the parameters by their
semantics: the archive is one opaque `file` field to it. The player page has
no `script-src` (see the CSP comment in `src/app.ts`), so an inline handler in
such an article runs on the player's origin — the embedder's, when its proxy
serves the host. The host serves the files under the sandbox policy of every
content file, which keeps a direct visit inert but cannot reach markup a
library fetches and inserts itself. Whoever may store a package is already
trusted with its content; the archive adds no new author.

**Revisit when** packages come from authors the embedder does not trust with
the player origin: then the articles need sanitizing where they are inserted
(a patched library), or the player page a `script-src` without
`'unsafe-inline'`.

### Unpacked raw archives are a cache outside the quota

The folder an archive unpacks to lives beside the content, not in it
(`tenants/<id>/raw-archives`), so the embedder's byte accounting and the
content's revision never include it: a lesson with a 40 MB archive costs about
twice that on disk. Unpacking into the content would be charged, but
h5p-server drops unreferenced files on every editor save and an export would
carry every file twice. The cache is rebuilt on demand and safe to delete.

**Revisit when** disk per tenant must be bounded: then the cache needs a size
cap with eviction, or its size added to the tenant's usage report.

### The source snapshot token is computed from the inputs of the export

A publication pins its export to a token over the stored files, the library
files the export packs and the versions of this host and of h5p-server
(`src/publication-snapshot.ts`), not over the exported archive. h5p-server
renames a referenced content path of 255 characters or more to a random
short name on every export, so a token over the archive would never match
twice for such a book. The archive fingerprint has to equal the catalogue's,
which fingerprints what it receives — so for such a book it differs from one
export to the next: the preflight answers `fingerprintStable: false` and no
fingerprint, the catalogue sees a changed base and requires a new minor, and
a content-only publication answers `409 archive-changed`. The book still
publishes, as a whole package.

The preflight builds no package: it derives the fingerprint, the entries and
the sizes from the snapshot's per-file hashes and from what h5p-server's
exporter does with them — it copies every file byte for byte and writes
`h5p.json` as `JSON.stringify` of the parsed stored file, which is why the
preflight canonicalizes that re-serialization and not the stored bytes (a
key named twice, `1e5`, escapes and indentation all come out of the export
changed). A referenced long path is renamed with h5p-server's own
functions, so the names and `content.json` the limits are judged by are the
export's but for the 8 random characters of each new name. The size is an
upper bound (`exportSizeBound`): the exact one is the pinned download's
`Content-Length`. The content JSON of a content-only publication
(`GET …/content-json`) is answered from the same derivation, without a
package either: the parsed stored parameters written back by
`JSON.stringify`, after the same renames, are byte for byte the export's
`content/content.json` — the catalogue publishes those bytes over the base
it holds, so they have to be. Where the export would rename a file of the
snapshot the route has nothing to answer (`409 archive-changed`); a renamed
reference to a path that is no file leaves the fingerprint stable, and the
answer then carries a random name of its own, as each export would. Tests
pin the derived fingerprint and the content JSON
against the real exporter (`test/publication-snapshot.test.js`); an
h5p-server upgrade that changes what it writes changes the token, so a
preflight never vouches for another exporter's package, and the catalogue —
which fingerprints what it receives — stays the authority either way. No
library lock exists: libraries change only with the host stopped
(`src/h5p/editor.ts`, `provision:libraries` under the instance lock), and a
replaced one changes the token.

A file name with a backslash is refused (`422 publication-package-invalid`)
rather than mirrored: h5p-server's ZIP writer turns it into a `/`, so the
package would carry another file than the snapshot names, or two files under
one name. The host's `h5p.json` parser accepts nesting up to the catalogue's
fingerprint depth (256, the root at level 1), the limit the catalogue uses
for every read of `h5p.json` — the document, each entry of `changes` it
re-parses while fingerprinting and its manifest reader. The shared fixture
pins the exact limit for the fingerprint on both sides: a document exactly
256 levels deep is read, one 257 levels deep is refused
(`422 publication-package-invalid`), and a document of depth 123 whose root
`changes` entry, parsed on its own, has depth 121 keeps the catalogue from
returning to the 64 it used for those entries before. The catalogue runs the
fixture through its fingerprint only, not through its manifest reader, so a
change of the limit is made on both sides and in the fixture together.

h5p-server's exporter offers no way to stop it. Every file it opens is
therefore tracked (`src/export-reads.ts`): a cancellation, a read error or a
write error destroys what it opened and makes it fail on the next file it
asks for, so it ends promptly. The route waits for that end before it
answers, and gives the shared content lock and the slot back with the
answer, so a save never replaces a file the exporter is about to open (S-02:
a cancellation waits for the local work it started). The answer is not
raced against the deadline: local IO that never returns — a volume that
stopped answering — keeps the request, its lock and its slot until it does,
and the embedder's own wait ends its side. Answering such a request at the
deadline while the work went on took a second bookkeeping of what the late
work still owned (its file, its slot, its lock); a volume in that state
needs an operator anyway, and the alerting sees it: the deadline is logged
at `error` when it passes ("Publication export passed its deadline …"),
not only with the answer, which then never comes. A file that fails to
read fails the export instead of crashing the process, in a plain download
as well.

**Revisit when** h5p-server's exporter becomes byte-stable for long paths,
writes `h5p.json` other than by `JSON.stringify`, can be cancelled, or
libraries can change while the host runs.

### A mutation's source snapshot is read after it, under its lock, and not journalled

A mutation asked for its source snapshot (`X-Source-Snapshot: want`, stage
H) reads it once the write is published, still under the mutation's own
exclusive content lock (`mutateContent`'s `inspect`), not from the
transaction's staged copy, and the journal does not record it. Under the
lock nothing can change the content between the write and the read, so the
snapshot is the write's own state; reading the live directory keeps
`sourceSnapshot()` the one function the preflight and the exports use, and
the journal's record format and operation fingerprints stay as they were — a
key replays whether or not a retry asks for the snapshot.

A key replayed from a completed record therefore answers no snapshot
(`source-snapshot-replayed`): the write it repeats may lie behind a later
one that replaced a media file under the same parameters — the one change
the revision does not see — and nothing on disk tells the two states apart
any more. The embedder reads the current snapshot as a step of its own
(`GET …/source-snapshot`), knowing it is the working copy as it is now, not
the replayed write's.

A crash does not change that in practice: the journal's recovery
(`recoverTransactions`, run at start and by the first lock taken after a
writer died or the on-disk repair flag was raised) publishes every
`prepared` record before any request runs, so the replay finds it `done`
and answers `source-snapshot-replayed` too. Only a record still `prepared` when the replay itself reaches it — no
recovery ran in between — is published by that replay and answers its
snapshot like a fresh write. The record kept by `GET /api/v1/operations/:id`
has no snapshot fields at all; an embedder reads their absence on a
non-deletion answer as `source-snapshot-replayed`.

The token also covers the versions of this host and of h5p-server and the
bytes of every library the export packs, so it changes with every host
release or library provisioning although the book did not. The content
`revision` narrows that down for an embedder comparing it with a stored
source's, but cannot settle it: the same revision with another token is
another host or library version — or a media file replaced since, which the
revision does not see. Sending the source again is the remedy for both.

The library half of the token is hashed again on every snapshot, under the
exclusive lock, although libraries change only with the host stopped: a
cache of library hashes by name would replace that evidence with trust in
the provisioning discipline, and one keyed by file identity needs the file
paths h5p-server's library storage keeps to itself. A book's libraries are
small next to its media, which are hashed in the same pass anyway.

The snapshot takes no publication slot. It writes nothing to disk, the
tenant's writes are serialized by the same lock, and the write before it
(directory walk, clone, fsync) is not bounded across tenants either; a slot
— one per tenant, held by a pinned download until its body is read — taken
before the write would refuse saves while the tenant publishes, and one
taken after it could not refuse anything. Its timeout is a cancellation
budget like the rest of the write: checked between phases and within the
hashing of a file, it does not cut short a file read that never returns.

The host has no switch for stage H: the snapshot is opt-in per request, and
an embedder that does not ask pays nothing.

**Revisit when** a replay has to answer exactly the recorded write's snapshot
(then record it in the journal at the write, from the staged copy), or the
hashing under the exclusive lock delays a tenant's other writes, or many
tenants' hashing at once strains the volume, in practice — measure the
library half before reaching for a cache of its hashes.

### Only the pinned download checks disk space, once, and reserves none

The pinned download — the one publication export that writes a package —
reads the free space of the export directory's volume once before it
writes and refuses when an upper bound of its package would leave less than
`H5P_HOST_EXPORT_MIN_FREE_BYTES`. Nothing is reserved: a package another
export is still writing is not counted against the next one, and the writer
is not stopped at its bound. The slots bound how many packages are written
at once (`H5P_HOST_PUBLICATION_EXPORT_SLOTS`, one per tenant), the margin is
sized for them, and a volume that fills up all the same answers `503
editor-staging-busy` with `Retry-After: 120` from the failed write, like the
check, instead of a masked `500` — the tracked reservations and the bounded
writer guarded a case the margin and that answer already cover. The plain
download, a package import (unpacked in the OS temp directory) and an editor
upload (staged under the per-tenant budget, `H5P_HOST_MAX_TEMP_BYTES`) check
nothing against the volume: a bound for them would cost a walk of the book
or of the package before every download or import, and they were never
admitted by volume space.

**Revisit when** concurrent pinned downloads, plain downloads or imports of
large books fill the volume in practice: then they need a cheap size bound
counted in shared reservations.

### The host's ArchiveReadPolicy check is advisory and partial

The preflight names the catalogue's `ArchiveReadPolicy` limits an export
already exceeds — entries, entry and total inflated bytes, `content.json`,
path depth and length — but does not unpack raw archives (`vmbraw`) or check
their limits, and refuses nothing for them. The catalogue measures every
package itself and is the authority; the host's copy of the provisional
values (`archiveReadPolicy` in `src/publication-snapshot.ts`) only spares an
upload the catalogue would refuse.

**Revisit when** the catalogue fixes the policy's values (a new policy
version): copy them, together with the version.

## Looks like a bug, is not

Host code — each has a comment at the spot:

- `TenantManager.get` cannot construct one tenant twice: nothing between the
  cache lookups and `pendingTenants.set` awaits.
- The secret check compares lengths before `crypto.timingSafeEqual`, which
  throws on unequal lengths; only the length is revealed.
- Browser requests carry neither `X-H5P-Host-Secret` nor `X-Distributor-Id`
  (`web/editor-host.js`): the embedder's proxy adds both, replacing any value
  a browser sent.
- Upload cleanup on `res.once('close')` runs per request on keep-alive
  connections too (`close` fires after every response, not only on a
  dropped connection).
- The `Promise.race` that bounds a package import handles a late rejection
  of the abandoned `uploadPackage`; the abandoned import keeps running on
  purpose.
- The `openReadStream` wrapper in `src/zip-stream-patch.ts` reports one
  `error`, not two: yauzl's own listeners drop the inner stream's error.
- The lock heartbeat (`fs.utimes`, `src/process-lock.ts`) is not fsynced:
  other users of the mount see the new mtime without it, a crashed owner's
  lock is meant to go stale, and a local owner is judged by its pid.
- `acquireShared` checks for a writer, marks itself, then checks again: that
  is the protocol ("mark first, then look again"), not a duplicate.
- Reads under `/api/v1/content/…` and `/h5p/params/…` hold the shared
  content lock in the middleware of `src/app.ts`; the download,
  publication-preflight, content-json and source-snapshot routes take their
  own.
- A content upgrade that loses its race against `UPGRADE_TIMEOUT_MS` (or
  the serialization watchdog for a save-time upgrade) keeps
  running unobserved; its result is discarded and the next click (the next
  save, for the save-time upgrade) starts a fresh run, which shares no
  request with it: it reuses only what runs that succeeded loaded
  (`upgradeLoads`), and the abandoned run, should it succeed later, adds
  what it loaded there too. Script dependencies are sequenced by awaiting
  each load, outside the browser's ordered script queue; overlapping loads
  of the same URL get distinct request URLs, so neither that queue nor a
  shared unfinished fetch can hold the fresh run behind the abandoned one.
- The player bridge's `player-error` check after document ready cannot fire
  early: `H5P.init` triggers `initialized` synchronously.
- `watchEditorInput` (`web/editor-host.js`) binds on every form-iframe
  load without an "already bound" mark: each load brings a document the
  bridge has not bound (a reload starts a new one; `document.open()` drops
  the listeners of the one it reuses). A doubled listener would only add
  two to `editVersion` within one dispatch, so a save's `submittedVersion`
  holds both increments or neither.
- The editor bridge has no deadline of its own before the form iframe loads
  (`bootstrap` in `web/editor-host.js`): a hung edit-model request or script
  leaves it `loading`, and a `save` is refused as not ready. The embedder
  needs a handshake timeout anyway — a host that is down sends no message at
  all — and that timeout covers this case.
- The media of an exam package keep their packaged names, and files no open
  parameter references stay stored (`src/h5p/exam-package.ts`): the
  encrypted chapter names them by those paths. An editor save of exam
  content deletes no files on purpose; only a new version of the package
  does.
- Under `x-import-outdated-libraries: keep` h5p-server's installation check
  of a package checks nothing (`deferInstallationCheck`,
  `src/h5p/outdated-package.ts`): the package storer repeats it once the
  parameters are read, and refuses or takes the usual path from there.
- The editor page's check that the upgrade left no listed version in place
  (`runUpgrade` in `web/editor-host.js`) skips `not-accepted` entries of
  `missingLibraries`: such a version may legitimately stay in another field
  of the container that still lists it, and the core's upgrade moves or
  refuses every occurrence in a field that does not — it enters each
  container that nests a library, the same-version ones included (patch
  0003).
- The notice offering a newer installed version (`offerNewerLibrary` in
  `web/editor-host.js`) names the main library only and is not shown for a
  book with a root `vmbExam` of any shape (`availableUpgrade` in
  `src/library-resolution.ts`), and a failed upgrade there posts no `error`
  to the parent: the upgrade is optional and the editor it leaves is the one
  the parent already had. Its Dismiss does not keep the content on the
  older version — the H5P editor's save upgrades it anyway (`getContent`,
  `ContentType.getPossibleUpgrade` over the content-type list, which holds
  the newest installed version) — and the notice says so.
- Provisioning refuses a replacement copy whose library field disappeared,
  was renamed or now stores its value elsewhere
  (`scripts/provision-libraries.mjs`), although the editor only stops
  showing what it no longer finds: the script cannot tell what stored
  content still holds under it, and `--allow-dropped-options` exists for a
  reviewed change.
- The pages' CSP says `base-uri 'self'`, not `'none'` (`src/app.ts`): the
  core's jQuery 3.5 `parseHTML` sets a `<base href>` with the page's own URL
  on its scratch document, and `'none'` logs a violation for every call
  (`test/browser/core-runtime.test.js` checks both). `'self'` still refuses
  a base on another origin. Revisit after a jQuery upgrade: that test fails
  once `'none'` no longer trips.

Upstream behaviour the host relies on:

- h5p-server's `ContentFileScanner` strips the `#tmp` suffix from file
  references, so a missing temporary file is reported by its plain name.
- h5p-server's ZIP writer (yazl 2.5) writes every entry name as UTF-8 bytes
  and sets the UTF-8 flag (general purpose bit 11) on every entry, in the
  local header and in the central directory, whatever the name. The
  catalogue refuses, as ambiguous, a package whose name outside ASCII has
  neither that flag nor an agreeing Unicode Path extra field, so every
  export — plain or pinned — depends on it
  (`test/publication-snapshot.test.js` pins both).
- The library storage is wrapped in h5p-server's `CachedLibraryStorage`
  (`src/h5p/editor.ts`), so installed-library listings on every edit page
  are cached, not read from disk.
- `H5P.ContentUpgradeProcess` parses the parameters with `JSON.parse` before
  `upgrade()` runs, so everything below works on objects, not strings, and
  the tree has no cycles.
- The core's `processField` walks `list` fields item by item, so a list of
  `library` fields is upgraded too.
- h5p-server's `getLibraryData` answers with `name` (the machine name), not
  `machineName`.
- i18next resolves `init` even when a translation file cannot be read, and
  the strings then render as bare keys; `src/h5p/i18n.ts` therefore refuses
  to start without the English files (`test/i18n.test.js`). h5p-server ships
  none for `library-metadata` on purpose: that namespace translates library
  titles out of English.
- Upstream h5p-php-library (master, checked 2026-10-09) still compares minor
  versions without the major in `processParams` and does not descend into a
  container whose version is unchanged; core patch `0003` stays until
  upstream fixes both.
