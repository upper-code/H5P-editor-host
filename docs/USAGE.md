# Using the H5P Editor Host

This guide covers how to embed the host, provision its libraries, configure it
and deploy it.

The host is meant to run behind a surrounding application that supplies
authentication, the user-facing interface and a reverse proxy in front of the
API. Throughout this repository that surrounding application is called
**Shelf** — a placeholder name used for illustration, not a real product.
Replace it with your own editor application.

## Interface language

Append `?lang=en`, `?lang=ru`, `?lang=es` or `?lang=ka` to the editor page
(`/editor/:contentId`), edit-model endpoint (`/api/v1/content/:contentId/edit`)
or player page (`/api/v1/content/:contentId/render`). The parameter selects
the interface language for that request only; an absent, unknown, empty or
non-scalar value falls back to English, independently of `EDITOR_LANGUAGE`.
Region suffixes are normalized
(e.g. `ru-RU` becomes `ru`). A cached tenant can serve different languages
concurrently. This optional parameter does not change the embedding contract
version.

The editor page forwards its language to API requests, and the edit model
carries it in the H5P AJAX URLs, so content-type lists and semantics load in
the same language. Embedders must preserve `lang` when opening or renewing an
editor/player frame. This selects interface and available semantics
translations; it does not rewrite saved content or its default language.
Missing content-type or upstream UI translations fall back to English.
Rich-text toolbar translations use the bundled Russian and Spanish CKEditor
dictionaries; Georgian uses its English fallback. The editing form follows
the interface language while rich-text content keeps the book language.

## Embedding the host in a Shelf

Shelf loads the editor page in an `<iframe>` and reverse-proxies the
`/h5p-editor-core/*` namespace to the host. The host manages the
H5P runtime and storage; Shelf provides authentication and the surrounding
interface:

- the H5P browser runtime is initialized by the editor page;
- the iframe and Shelf (the parent page) exchange `postMessage` events
  (`ready` / `changed` / `saving` / `save-progress` / `saved` / `error` /
  `session-expired` — `save-progress` only while Shelf streams a save's
  answer, "Source snapshot" below; and an inbound `save` and `session-renewed`; `changed` is posted once per dirty period when the editor holds unsaved
  input, so Shelf can warn before its page is left — it carries no content);
- `ready` (`{ contentId, revision, bookId }`, see below) means the editor form
  itself is usable, not just that its runtime scripts loaded: the content-type
  list has resolved and, for content that already names one, that type's
  semantics have too. `save()` refuses (an `error` DTO, not a
  `saving`/silence) before `ready` arrives, and `error` can itself arrive
  instead of `ready` — a content-type list or semantics load that fails, or
  one that simply never finishes within `EDITOR_READY_TIMEOUT_MS` (60 s after
  the editor's own internal iframe loads) — so a caller must not assume
  `ready` is coming just because nothing failed yet. Such a load failure's
  `error` carries the `revision` the page read for stored content, so the
  content can still be replaced by a version import conditioned on it, and
  — when the host refused the page's own request for the edit model (`GET
/api/v1/content/:contentId/edit` answered with an error status) — that
  answer's `status`, with its `code` when it had one
  (`rootLibraryUnavailable`, `content-not-found`, …), so that refusal can be
  told from other load failures; both are additive (no `contractVersion`
  bump). A runtime script that fails after the edit model loaded, or a
  content-type list or semantics load, carries no HTTP `status`/`code`: it
  names at most its HTTP status or reason in the message (the page's own
  codes, such as `library-missing` below, are another matter);
- stored content that names a library version this host does not have
  installed (its main library or a nested one) opens no editor: `GET
/api/v1/content/:contentId/edit` lists them as `missingLibraries` (`[{
library, upgrade, reason }]`, `upgrade` being the newest installed version
  of the same library, or `null` when only older ones are installed —
  content is never downgraded — and `reason` `"not-installed"`), and the
  page posts `error` with `code: "library-missing"`, the `revision` and
  `notInstalled: true` — the stored content cannot be played or downloaded
  either (the player page fails, the download answers `404`) until an
  upgraded save. The same goes for an installed nested version that the
  installed container no longer lists in the field holding it (`reason:
"not-accepted"`, `upgrade` being the version that field lists when it is
  newer and installed): a container patch replaced in place can drop or
  re-version such an option, and the editor would clear that part of the
  content, the next save losing it (provisioning refuses such a patch unless
  told otherwise, see "Runtime assets and libraries" below). When every
  listed version is of this kind, the `error` carries `notInstalled: false`:
  only the editor is blocked, the player and the download work as before.
  `notInstalled` is additive (it bumped no `contractVersion`): a host older than
  it sends none, which an embedder should read as `true`; only the
  `library-missing` error carries it, not `library-upgrade-failed`. The check reads
  the semantics of every installed library the content nests; when one
  cannot be read the
  edit model answers `500` rather than open an editor the check did not
  cover. The page opens a modal dialog listing each version with its
  `upgrade` (`H5P.Book 1.0 → H5P.Book 1.2`; a `not-accepted` one marked as
  such, one without an upgrade as having no newer version). These are the
  versions that keep the editor from opening the content; the upgrade itself
  moves a nested library to the version its container accepts, which may be
  an older installed one than listed, and may move installed nested versions
  as well.
  When every listed version has an upgrade, the dialog's **Upgrade** button
  runs the H5P core's own
  content upgrade in the browser (the installed versions' `upgrades.js`
  hooks for every step from the stored version; a library
  without one only has its version replaced; nested libraries go to the
  version their installed container's semantics name) and opens the result
  in the editor unsaved — `ready`, then `changed` — so nothing is written
  until the author saves. A failed upgrade posts `error` with `code:
"library-upgrade-failed"` — without the code when the frame's session
  lapsed (see below; its `session-expired` has gone out unless a renewal
  came while the upgrade ran): that is no verdict on the content — shows
  the reason in the dialog and leaves the button available. Otherwise the
  dialog only explains. Escape or **Close** (not while an upgrade runs)
  closes it without an editor; the page keeps the message and, for content
  that can be upgraded, a button that opens the dialog again. Such content
  can be overwritten at all — by that save or by a version import over its
  id — because an update whose stored parameters cannot be scanned for
  their media (h5p-server reads the stored library's semantics for that)
  takes the files actually stored with the content instead: those the new
  parameters reference stay, the rest are removed as unreferenced
  (`src/h5p/missing-library-update.ts`) — except in a book with an encrypted
  exam, which keeps them (see the package import below);
- stored content the editor can open as it is (`missingLibraries` empty) but
  whose main library has a newer installed version carries `availableUpgrade:
{ library, upgrade }` in the edit model — the stored main library and the
  newest installed newer `major.minor` of it, chosen like the `upgrade` of
  `missingLibraries` — and `availableUpgrade: null` otherwise: no newer
  version, blocked content (the dialog above covers it), a main library not
  spelled `Name major.minor`, or a root `vmbExam` in the parameters (the
  upgrade cannot see into the encrypted chapter). Only the main library is
  named: the upgrade moves nested libraries to the versions the new
  container's semantics name. The field is additive (it bumped no
  `contractVersion`). The page opens the editor as usual and shows a notice above it,
  not modal, naming both versions, with **Upgrade** and **Dismiss**.
  **Upgrade** runs the same content upgrade as the dialog on what the editor
  holds — the state a save would send, unsaved input included — with the
  editor inert meanwhile, and rebuilds the editor on the result, unsaved. It
  waits while the editor has a request running (an upload writes its file
  into the content only once it completes) and is cancelled when the
  content changes or the editor starts a request while it runs.
  The parent gets `changed` (unless the frame already reported unsaved
  input) and no second `ready`; a `save` sent while the upgrade runs or the
  editor is rebuilt is refused with an `error` (no `code`) and can simply be
  repeated. A failed upgrade is shown in the notice only — the parent gets
  no `error`, the editor stays as it was — and so is an upgraded editor that
  fails to load (before it is usable in the sense of `ready`), which is
  rebuilt from the state the upgrade started from.
  A save already held for session renewal still resumes on the rebuilt
  editor (see below); the notice explains that no new Save click is needed
  for that pending request.
  **Dismiss** only hides the notice: the H5P editor's own save still
  upgrades content to the newest installed version of its main library
  before sending it (`getContent` in the vendored editor; the page has it
  run the same content upgrade as the notice), so declining keeps
  the older version's form until the save, not the older version;
- the host creates books only: `VMB.InteractiveBook` is the one main
  ("root") library a new content may have (`src/root-library.ts`).
  `GET /api/v1/content/new/edit` opens new content on the newest installed
  version (`h5p.library`, `Name major.minor`), whatever
  `EDITOR_DEFAULT_LIBRARY` says (it is no longer read), and answers `503`
  with `code: "rootLibraryUnavailable"` when none is installed — the page
  shows that as a load failure, worded in its language, and its `error`
  carries the `status` and `code` (above). The editor page hides the
  choice of the main library: the content-type menu
  (`select[name=h5peditor-library]`), its tutorial/example links (taken out
  of the page) and its copy/paste buttons, which replace the whole content;
  copy/paste of nested content stays. The menu's list
  (`GET /h5p/ajax?action=libraries`) is unchanged, as it drives the
  editor's save-time upgrade. `PATCH /api/v1/content/new` and
  `POST /api/v1/generated-content` refuse a body whose `library` is not
  `VMB.InteractiveBook <major>.<minor>` with `422` and `code:
"rootLibraryNotAllowed"`; a save of stored content accepts the book or
  the root it is stored with (the machine name of its `h5p.json`
  `mainLibrary`, read under the save's content lock), so content stored on
  another root before the rule — a stock `H5P.InteractiveBook` — opens,
  upgrades and saves as before and may move to the book, never to a third
  library. A refusal writes nothing and keeps no receipt, so the same
  `Idempotency-Key` can retry. The import routes are not restricted: Shelf
  converts an author's stock book before importing it and imports its
  catalogue preview copies as published. The two codes are the ones Shelf
  uses for the same refusals, which it words for the author. None of this
  bumped `contractVersion`: Shelf at 12 refuses the same roots itself (since
  its release with the rule) and works with the page with or without the
  menu; an older Shelf at 12 that still creates other roots gets these
  refusals;
- Shelf authenticates each proxied request with an `X-Distributor-Id`
  tenant header and the shared `X-H5P-Host-Secret`. The proxy sets both
  itself and never forwards a value the browser sent under either name: the
  host takes the tenant id as it arrives, creating the tenant if it is new.
  Ids are case-sensitive; on a data directory that ignores case (the macOS
  and Windows default) an id that differs only in letter case from an
  existing tenant's is refused with `409` rather than given that tenant's
  directory.
  Neither header is CORS-safelisted, but `/h5p-editor-core/*` is same-origin
  for Shelf's own pages, so any script there can send them without a
  preflight; a proxy that passed a client's `X-Distributor-Id` through would
  let it read and write another tenant's content;
- media pasted from another book reaches the host as a reference in the
  parameters, `../content/<id>/<file>` or `../<id>/<file>` (H5P's clipboard
  writes both), and the save copies that file into the book. The host knows
  nothing about who may read which book, so since contract version 11 it
  refuses every such reference by default: an editor save
  (`PATCH /api/v1/content/:contentId`) copies only from the sources Shelf
  names in `X-H5P-Paste-Sources`, numeric content ids separated by commas
  with no spaces (`12,34`). An absent or empty header names none; any other
  form is refused with `400`, on every save whether it pastes or not, so the
  proxy sends the header once and builds the list exactly. Shelf's proxy sets
  the header itself from what the user may read and never forwards a value the
  browser sent under that name: the host cannot tell them apart, so a proxy that
  passed a client's value through would let an author copy from any book of the
  tenant. A paste within one book is a reference too (`../<its id>/<file>`), so
  the book being saved is named like any other source. A reference that starts
  with `../` and is not of that form, or whose id is not named, refuses the
  whole save with `422 paste-source-refused`: nothing is stored, the message
  names no path and no receipt is kept, so the same `Idempotency-Key` can
  retry. The header is not part of the operation: a replay answers the recorded
  result whatever it names. No other write reads the header:
  `POST /api/v1/generated-content` and both import routes refuse any such
  reference, a package stored under `X-Import-Outdated-Libraries: keep`
  included. A package the editor's "Upload" tab loads into a form is judged when
  that form is saved, like any editor save. Deploy Host and Shelf together at version 11;
- `GET /ready` reports `contractVersion` (the number of this save-body /
  DTO / header / route contract, currently **12** — "Source snapshot" below
  for what 12 added; deploy Host and Shelf together at 12) so a Shelf built against
  another version can refuse to go live instead of failing on the first save,
  and `bundle` — the version and checksum of the library bundle the runtime
  directory was provisioned from (`null` for a plain-directory install);
- every content mutation is a journalled transaction. Shelf may send an
  `Idempotency-Key` — a UUID in lower case (`8-4-4-4-12` hex digits; any
  other form is refused with `400`, an empty value counts as none); a
  replay returns the first answer instead of writing again — an `If-Match`
  revision (a save over content changed elsewhere is refused with `409`) and
  an `X-Max-Delta-Bytes` allowance (`413` when the write would exceed it).
  A key reused for a different write — another body, target, `If-Match` or
  import mode — is refused with `409 operation-id-reused` (the `error` text,
  which older embedders match, is unchanged). The answer carries an
  `operationId` — quoted back to `POST /api/v1/operations/:id/ack` once
  Shelf has accounted for the byte delta — and, for a save, the content's
  new `revision`; the `saved` DTO carries the `operationId` too. `GET /api/v1/operations/:id` answers the
  recorded result of a completed operation (`404` otherwise) for as long as
  its record is kept: an unacknowledged record until it is acknowledged, then
  for `H5P_HOST_OPERATION_RETENTION_MS`; a generation write's record
  (`docx-generation`) is removed once that window has passed whether or not
  it was acknowledged. Completed writes nobody acknowledged are listed by
  `GET /api/v1/pending-usage`. Since contract version 8, a present
  `If-Match` always conditions a mutation of existing content: an empty value,
  `""` after unquoting, or whitespace trimmed by HTTP mismatches and is refused
  with `409`, just as a download refuses it with `412`. Only an absent header
  permits an unconditional operation. Version 7 treated empty values as no
  condition on mutations; embedders must now preserve them when forwarding.
  Deploy Host and Shelf together at version 8. Creating new content has no prior
  revision to compare; idempotent replays still return the recorded result of
  an already completed operation;
- `DELETE /api/v1/content/:contentId` deletes a content, as a mutation like
  a save (`Idempotency-Key`, `If-Match`). Shelf settles a deletion by two
  parts of the answer — whether to close the book's source in the catalogue
  and to return the quota — so they are contract and change only together
  with Shelf: a deletion made answers a JSON object with a numeric
  `removedBytes` (the size of what was deleted, `0` or more), which a replay
  of its `Idempotency-Key` repeats; an id the host does not hold answers
  `404` with `code` `content-not-found` (and `error` `Content not found.`),
  which Shelf takes for a deletion already made — it branches on the `code`,
  not on the text. Every content route answers an id the tenant does not
  hold this way. A path that is no route of the host answers `404` with
  `error` `Not found.` and no `code`, which Shelf does not take for one: the
  code must stay off that answer;
- `GET /api/v1/contents` lists the tenant's content, newest first, as
  `{ content: [{ id, title, mainLibrary, bookId, updatedAt }] }`: `bookId` is
  the book id in `h5p.json`'s `authorComments` ("Book id" below), `null` when
  there is none or an invalid one — such a book cannot take a new version
  until it has a valid id, so Shelf offers the version import only for items
  with a `bookId`; `updatedAt` is the time of the last save. `bookId` is new
  in contract version 9; since version 10 it is the validated, lower-cased
  UUID (version 9 answered the first declaration's raw text, whatever it
  was): deploy Host and Shelf together at version 10;
- a package is imported as new content with `POST /api/v1/import/h5p` (`201`)
  or over an existing content — a new version of it, under the same id — with
  `POST /api/v1/import/h5p/:contentId` (`200`; `404` for an unknown id, `400`
  for one that is not numeric, `new` included). Both answer `415` to a file
  not named `*.h5p`. The replacement is a mutation like a save: same headers,
  a signed `deltaBytes`, and the stored content stays as it was if the package
  cannot be unpacked or saved. Both import routes reject a package missing
  referenced local media with `422 media-missing`, before H5P can discard the
  references, and a `path` that starts with `../` with `422
paste-source-refused`, exam packages included; a replacement leaves the
  previous content and media intact.
  `GET /api/v1/content/:contentId/metadata`
  answers `title`, `mainLibrary` and `authorComments` from the stored
  `h5p.json` (each `null` when absent; `400`/`404` as above), so a caller can
  compare them with a package before importing it over that content, and —
  since contract version 10 — the content's `revision` and `bookId` (below),
  read under one shared lock: the pair belongs to one stored revision, and
  the `revision` is what the write the caller decides on presents as
  `If-Match`. A content directory without `content.json` (no stored revision)
  answers `404` like an unknown id;
- a package naming library versions this host does not have is refused by
  both import routes with `400` (`install-missing-libraries`, h5p-server's
  own error) — unless the request carries
  `X-Import-Outdated-Libraries: keep` (that exact value; any other is
  ignored). Then, when every version the content names — its main library
  in `h5p.json` and every nested `{ library, params }` in `content.json` —
  that is not installed has a newer installed version of the same library
  (the `missingLibraries` rule above), the package is stored as it is: its
  `h5p.json` and `content.json` unchanged and every `content/` file under
  its own name, in the same transaction as any import (`If-Match`,
  `X-Max-Delta-Bytes`, `Idempotency-Key`, a signed `deltaBytes`; a
  replacement removes the stored files the package does not have). The
  answer has the usual shape, `metadata` being the package's `h5p.json`.
  Opened in the editor, such content gets the upgrade dialog above, and the
  author's save after the upgrade stores it on the installed versions. Until
  then it is stored on versions the host does not have: its player page
  fails (`500`) and its download answers `404`, as for any content left
  behind by a library update. Versions only `h5p.json` declares (dependencies of the
  named ones where the package was made) do not count: content naming only
  installed versions is imported the usual way, and its dependencies are
  recomputed from the installed libraries. Refusals: a named version without
  a newer installed one — `422 library-missing`, the message listing those
  versions; a referenced media file the package lacks — `422 media-missing`;
  a `path` that starts with `../` — `422 paste-source-refused`;
  a `content/` file whose name starts with `.` or `_` (other than
  `.DS_Store`), a file name holding `#`, `?`, `%` or a control character, a
  path of 255 characters or more, a reference to `content.json`/`h5p.json`
  or to a `#tmp` file — `400`; an exam package (below) on a missing version —
  `422 exam-library-missing`, as without the header. Without the semantics
  of the missing versions the host cannot tell which fields hold files: a
  `{ path, mime }` object counts as a file reference (HTTP(S) URLs, YouTube
  and legacy video references excepted, as in an ordinary import; a `data:`
  URI is a missing file), and the file must be in the package. The save after
  the upgrade checks the media with the installed semantics (`422
media-missing`) and drops the files the upgraded parameters no longer
  reference. The header is additive (it bumped no `contractVersion`): a host
  without it refuses as before;
- a package whose `content.json` carries a root `vmbExam` (a book published
  with an encrypted exam) is stored whole by both import routes: every file
  of its `content/` under the name it has in the package, including files the
  open parameters never mention, and the `preloadedDependencies` its
  `h5p.json` declares, merged with those the open parameters need. The host
  cannot read the encrypted chapter, so it keeps everything that chapter may
  use. A new version replaces both the files and the dependencies with the new
  package's own. The host decrypts nothing; `vmbExam` is stored as published.
  On top of the usual package checks such an import is refused with `400` for
  a file name holding `#`, `?`, `%` or a control character (the player joins
  names into URLs unencoded), a path of 255 characters or more under
  `content/` (the export would rename it), a `vmbExam.media` path the package
  does not have, a reference to `content.json`/`h5p.json` or to a `#tmp`
  file, and any `content/` file whose name starts with `.` or `_` other than
  `.DS_Store` (h5p-server does not unpack those, and only the ciphertext
  could name them). Every declared library and its whole dependency tree must
  be installed: a missing library named in `h5p.json` is refused with `400`
  as for any package, a missing or unreadable one further down the tree with
  `422 exam-library-missing`. A library the exam adds in another version
  than the open part uses, also further down either tree
  (`H5P.newRunnable` cannot tell them apart), is refused with
  `422 exam-library-conflict`; two versions within the open part alone, or
  within what the exam adds alone, are accepted as in any book
  (`H5P.AdvancedBlanks 1.2` and `H5P.MultiChoice 1.16` need `H5P.Question`
  1.4 and 1.5). Both codes mean "re-publish the exam book".
  The whole `content/` counts towards `X-Max-Delta-Bytes` and the reported
  byte delta, files the open part does not mention included, and the package
  must fit `EDITOR_MAX_UPLOAD_BYTES` as a whole — libraries and open media
  included; a backend's own limit on exam media does not ensure that. An
  editor save of such a book keeps its files and its stored dependencies (and
  is refused with the same `422` codes when they no longer resolve). The
  editor's "Upload" tab imports any package the usual way, which keeps only
  what the open part references, so an exam book is imported through the
  import routes only: an editor save (or `POST /api/v1/generated-content`)
  whose `vmbExam` is not the one stored with the content is refused with
  `422 exam-import-required`, and an editor save of exam content whose
  `vmbExam.media` files are not all stored with it (as an older host may
  have imported it) with `422 exam-media-missing`. A version without
  `vmbExam` over an exam book is an ordinary import: dependencies are
  recomputed, and the old exam's files stay as unreferenced files;
- every save and import writes the book id in its canonical form and
  answers it as `bookId` (see "Book id" below);
- a save the host refused posts `error` with the HTTP `status` it answered
  (`409` for content changed elsewhere, when Shelf should offer a reload
  before the next save) and, when the host's error body named one, its
  `code` (`422 exam-import-required`, `exam-media-missing`,
  `author-comments-too-long`, `media-missing`, `paste-source-refused`, …). Both are optional and
  additive (they bumped no `contractVersion`): a transport failure, a timed-out
  request or an unreadable `2xx` carries the `message` alone, and a load
  failure keeps its `revision`/`code` as described above. A save held for a
  lapsed session before anything was sent (below) carries `status: 401`
  without an answer of the host's to it. A refusal that named when to try
  again (`Retry-After` in seconds, or a streamed `retryAfterSeconds`) also
  carries `retryAfterSeconds`; and the error of a streamed save that the
  embedder reports stored without its answer carries `localSaved: true` and,
  as its `code`, the embedder's code for the book's source, not a host code
  ("Source snapshot" below) — all additive;
- a Shelf that serves the host on an origin of its own may authorize the
  frame with a session of its own, which its proxy answers with `401` once it
  has lapsed or lost to another tab's cookie. On a `401` to any request of the
  page — the edit model, a save, the data a content upgrade loads, and the
  editor core's own XMLHttpRequests to the host's prefix (media uploads,
  library loads) — the page posts `{ type: 'session-expired' }`, once per
  series; it sends no request of its own for that (the lookup below aside),
  so it does so under a parent on its own origin too. A script of a content
  upgrade (the core's `h5p-version.js` and `h5p-content-upgrade-process.js`,
  a library's `upgrades.js`) shows no status when its `<script>` fails, so
  the page asks that URL once more with `fetch` (only after such a failure,
  only under the host's prefix, the body not read) and treats its `401` the
  same way; a `2xx` there (the session came back in between) loads the
  script once more, and a failure of that load is asked about once again.
  The series ends with an inbound
  `{ source: 'editor-embedder', type: 'session-renewed' }` (taken from the
  parent window at `parentOrigin` only — the page's own origin by default —
  like `save`): it starts a new epoch, and a `401` to a request sent before it is not reported. For the
  editor it is also the command to repeat a save the expired session refused:
  the page sends it again exactly as before — target, `Idempotency-Key`,
  `If-Match`, body, grant — and posts `saving`, then `saved` or `error`, so a
  write that did commit is answered from the journal instead of being made
  twice. Input made after that save is not sent with it and is reported with
  `changed` after `saved`. A save still running when the renewal arrives is
  repeated once its own `401` comes in, and one still being serialized by
  the editor once that attempt has ended. A save whose save-time upgrade (a
  newer installed version of the content's library, see the notice above)
  failed on such a `401` sent nothing: it posts `error` with `status: 401`
  and no `code`, is held, and the renewal runs it again from the editor —
  the upgrade loading again all it needs, the editor's state as it is then —
  posting `saving`, then `saved` or `error`; an author's Save before the
  renewal takes it over. A refused save waiting for the same renewal goes
  out first, exactly as above, and the held save runs once that replay has
  ended, so a held save that fails on its own (a title missing) does not
  keep it from being repeated. A renewal that comes while the editor cannot save
  (an upgrade from the notice, a rebuilt editor not ready yet) runs the held
  save once it can, unless the session lapsed again since. The editor has
  60 s in total to serialize a save, its library upgrade included; a timeout
  during that upgrade names it instead of reporting an unresponsive editor.
  A save the editor does not answer within 60 s, while a request of the page
  sent in the current series was refused with `401` meanwhile, is held the
  same way instead of failing with "did not respond" — and runs again at once if a
  renewal has come since that refusal. An unsuccessful response keeps its
  HTTP status even if its body breaks off or does not arrive within 5 s
  (the response is then aborted). A `401` still queues the save for renewal;
  other statuses keep their usual rejection or manual-retry behaviour.
  A replay clears only the page's own message for the refusal it repeats.
  Nothing else is repeated: the core has already shown its own failure of an
  upload or a library load, the
  author repeats it, and the page never pretends it succeeded; nor is an
  upgrade from the dialog or the notice (see above), which fails with the
  session's message and is clicked again. The refused
  save still posts its `error` (`status: 401`), and a `save` message replays
  it as before;
- `?newGrant=<id>` on the editor page's address: every save of `new` content
  (including a replay of one) carries it as the `X-H5P-New-Grant` header, so
  the embedder can tie the creation to the opening that granted it; an
  update never does. A value outside the page's own rule for it — 1 to 1024
  characters of printable ASCII without space (`!`–`~`), stricter than a
  header value has to be — refuses the opening of `new` before the edit model
  is requested or an editor is built. The page posts no `ready`, but fails
  with an `error` carrying `code: "new-grant-unusable"` and no `status`,
  instead of accepting input that cannot be saved. A subsequent `save`
  receives the same error; stored content ignores an unusable grant.
  Adding the optional grant and session messages did not bump
  `contractVersion`: an embedder that sends neither gets the page as before
  and may ignore the extra messages. Invalid grants are now rejected
  explicitly rather than silently omitted from the save header;
- `ready` and `saved` DTOs include the revision loaded or saved by the editor
  (`ready` for `new` content has none: nothing is stored until the first
  `saved`) and, since contract version 10, the `bookId` of that same
  revision (`null` for `new` content and for content with no valid id), so
  Shelf can send the id to its catalogue and the revision as `If-Match` of
  the publication that follows without the two coming from different
  saves. A caller can pin `GET /api/v1/content/:contentId/download` to that
  revision with `If-Match`: the host checks it under the same shared lock as
  the export and answers `412 ContentRevisionMismatch` before exporting if it
  changed. `If-Match` carries the bare revision, optionally quoted; the host
  issues no ETags, so `W/` validators and `*` are not understood;
- an `X-Request-Id` Shelf forwards is carried by every log line of that
  request and echoed on the response, so one browser action can be followed
  through both the host's and Shelf's logs.

Logs are JSON lines (pino). A request answered with an error is logged at
`error` only when the host failed (5xx); a refusal (4xx) is a `warn`, and a
client that hung up before its request completed — a truncated upload or
save body, a download cancelled mid-stream — is an `info` line ("Editor
service request abandoned by the client"), so alerting on `error` catches the
host's own failures alone. On `SIGTERM`/`SIGINT` the host stops accepting
connections, lets in-flight requests finish (`H5P_HOST_SHUTDOWN_GRACE_MS`,
20 s by default) and exits.

### Book id

A book keeps its identity across versions as a book id: an `@id=<uuid>;`
declaration in `h5p.json`'s `authorComments`. It is what Shelf compares
before importing a package over a stored book, what its catalogue stores the
book under, and what a reader of the package recognises the book by. Every
party parses it the same way (`src/book-id.ts`; the cases are pinned by
`test/fixtures/book-id-fixture.json`, which the other implementations copy):

- a declaration follows the `@keyword=VALUE;` notation: `@id=` written
  solid, case-insensitive, the `;` ending it, at the start of the text or
  after whitespace or a `;` — `id=…;`, `@id =…;`, `@ id=…;`, `x@id=…;` and
  `guid=…;` are none. Whitespace around the value is trimmed (`@id= <uuid> ;`
  is valid), whitespace inside it fails the UUID check; an empty value,
  `@id=;`, is a declaration too. All declarations are collected,
  `@id=A;@id=B;` included;
- the result is **missing** (no declaration), **invalid** (several
  declarations — even equal ones —, a value that is not a UUID in
  `8-4-4-4-12`
  form, or the zero UUID) or **valid** (exactly one UUID, lower-cased).
  `bookId` in every answer and DTO is the valid id or `null` — in the
  listing, the metadata route, the edit model (`GET …/edit`, beside its
  `revision`), the `ready`/`saved` DTOs and every save, import and book-id
  answer.

Every save and import writes the id in its **canonical form**,
`@id=<lower-case uuid>;` on a line of its own, so older readers that keep
the case or read `@id=<uuid>;@popup=true;` as one value find it too. What a write does with the id:

- an editor save (`PATCH /api/v1/content/:contentId`) and
  `POST /api/v1/generated-content` keep the payload's id (canonicalised); a
  payload that names none keeps the stored book's valid id (the editor form
  holds the metadata it was opened with), and otherwise gets a fresh one,
  appended after the author's text — new content and a stored book without
  a valid id alike. An invalid declaration is saved as it is: the save cannot
  tell which book was meant, and Shelf offers to regenerate it;
- the import routes take `X-Book-Id: keep | new | <uuid>` (absent = `keep`;
  any other value is refused with `400 invalid-book-id`): `keep` writes the
  package's id canonical, gives a package without one a fresh one — over a
  stored book, that book's valid id, so a new version stays the same book —
  and stores an invalid one as it is (over a stored book too); `new`
  replaces the package's id with a fresh one — over a stored book as well:
  the import is then a new book — and a UUID with that one (aligning a
  package with a catalogue book). A replacement takes the first
  declaration's place; further ones are removed. The header is part of the
  operation: an `Idempotency-Key` replayed with another `X-Book-Id` value is
  refused with `409 operation-id-reused`. Absent and `keep` are the same
  value, so an import a version 9 host completed still replays its recorded
  answer — one without a `bookId` field, which version 9 did not answer. So
  does a retry of such an import (the same file, key, target and `If-Match`)
  that an upgraded Shelf sends with a UUID, as long as both the `metadata`
  that import recorded and the content now stored under its `contentId`
  declare that very id: a version 9 import kept the package's own id, so the
  recorded write is the one being retried, and it is answered without
  writing again. Like any replay it answers the recorded result even when a
  later write that kept the id has changed the book since. Any other UUID,
  an id changed or content deleted since, and `new` stay
  `409 operation-id-reused`. A package stored with
  `X-Import-Outdated-Libraries: keep` changes in its book id alone;
- `POST /api/v1/content/:contentId/book-id` with the JSON body
  `{ "bookId": "new" }` or `{ "bookId": "<uuid>" }` sets the id of a stored
  content (anything else, `"keep"` included, is `400 invalid-book-id`;
  `404` for an unknown id, `400` for one that is not numeric). It is a
  mutation like a save — `Idempotency-Key`, `If-Match` (`409` on a stale
  revision), `X-Max-Delta-Bytes` — and answers `{ contentId, operationId,
savedBytes, deltaBytes, revision, bookId }`; a replay answers the id drawn
  the first time. Only `authorComments` changes; setting the id a book
  already has in canonical form writes nothing and answers the same
  revision. The editor frame keeps the metadata it was opened with, so Shelf
  reloads it after this call.

The id is drawn inside the content transaction, so a replay of the same
`Idempotency-Key` answers the recorded result instead of drawing another.
Author comments too long to hold the id as well (h5p-server allows 5000
characters) refuse the write with `422 author-comments-too-long` and store
nothing, so a book never loses its id to a save.

### Publication snapshot

Shelf publishes a book to its catalogue by sending the host's export on. The
`revision` (`h5p.json` and `content.json`) does not cover the media or the
library files the export packs, so a publication pins its export to a
**source snapshot token** instead, and the catalogue's split publication
protocol carries that token. These routes are additive: an embedder that
does not call them publishes through the plain download as before, and
`/ready` names them in `publication` (`{ snapshotPolicyVersion: 2,
fingerprintPolicyVersion: 2, archiveReadPolicyVersion: 1, exportTimeoutMs }`);
a host without that field has none of them. A `404` from one of the routes
means unknown content (`code` `content-not-found`), not a host without
them. Shelf publishes through these routes always — it has no other way of
publishing — and reads from `/ready` only `exportTimeoutMs` and
`contractVersion` for it; it does not compare the policy versions, which
the host keeps reporting. They do not change
`contractVersion`, and none of them, nor `X-Source-Snapshot-Token` or
`X-Expected-Archive-Fingerprint`, belongs on the embedder's browser-facing
proxy: the embedder's server calls them with its own credentials.

- `GET /api/v1/content/:contentId/publication-preflight` describes the
  export a publication would send without building it. Optional `If-Match`
  (the revision; `412 ContentRevisionMismatch` when it no longer holds).
  Answers `{ contentId, revision, bookId, sourceSnapshotToken,
snapshotPolicyVersion, libraryManifestHash, sourceArchiveFingerprint,
fingerprintPolicyVersion, fingerprintStable, exportSizeBound, entryCount,
inflatedBytes, contentJsonBytes, rootVmbExam, archiveReadPolicy: { version,
exceededLimits } }`:
  - `sourceSnapshotToken` (`sst2:` + 64 hex digits) hashes `h5p.json`,
    `content.json`, every file h5p-server's content storage lists for the
    content and every file of every library the export packs (the tree under
    `h5p.json`'s preloaded, editor and dynamic dependencies, as h5p-server's
    exporter chooses it), by path, size and SHA-256, and the versions of this
    host and of h5p-server — taken under the shared content lock, as the
    export is. Timestamps do not count; a replaced image under the same
    parameters, a library file with other bytes or an upgraded host does.
    `libraryManifestHash` is the library files alone;
  - `sourceArchiveFingerprint` (`fp2:` + 64 hex digits) is the catalogue's
    archive fingerprint of the package the export writes
    (`src/archive-fingerprint.ts`, pinned by
    `test/fixtures/h5p-json-canonical-fixture.json`, a verbatim copy of the
    catalogue's), derived from the snapshot's hashes and the `h5p.json` the
    exporter writes (`JSON.stringify` of the stored one, as h5p-server parses
    it): equal to the catalogue's current base means the publication can be a
    patch, different means a new minor. The catalogue computes its own and
    decides. Policy 2 removes `@version=...;` markers from the direct root
    `changes[].log` strings as well as complete export-only entries; author
    text and other fields still count. It must be deployed with a catalogue
    and Shelf that both speak policy 2. A policy-1 base is not reused under
    policy 2: its next publication is full and starts a new minor.
    `fingerprintStable: false` (with a `null` fingerprint) means the
    export renames a file of the snapshot — h5p-server gives a content path of
    255 characters or more that the parameters reference a new name with 8
    random characters on every export —: propose a minor; a content-only
    publication of the book is not possible;
  - `exportSizeBound` is an upper bound of the package's size (the exact size
    is the pinned download's `Content-Length`); `entryCount`,
    `inflatedBytes` and `contentJsonBytes` are the package's, and the limits
    below are judged by its names — renamed files included, renamed the way
    the export renames them; `rootVmbExam` whether the
    parameters have a root `vmbExam` — an encrypted exam copied from a
    published book, which the catalogue refuses to publish;
    `archiveReadPolicy.exceededLimits` the catalogue `ArchiveReadPolicy`
    limits the package already exceeds (advisory, raw archives not unpacked);
  - `422 publication-package-invalid`: the catalogue would refuse the
    package while fingerprinting it (an exported `h5p.json` it cannot read —
    an unpaired surrogate escape, nesting deeper than 256 levels —, over
    1 MiB, a file named twice), h5p-server
    cannot read the stored `h5p.json` or `content.json` at all (not JSON, or
    behind a byte order mark), the stored `h5p.json` is not one h5p-server's
    exporter can work with (not an object, a dependency list that is not a
    list of library names, a main library missing from
    `preloadedDependencies`), or a file name has a backslash (h5p-server's
    ZIP writer would turn it into a `/`, another file than the snapshot
    names);
  - `422 library-missing`: the main library or a library nested in the
    parameters is not installed (h5p-server's exporter cannot read its
    semantics); the message names them.
- `GET /api/v1/content/:contentId/download` with `X-Source-Snapshot-Token`
  is the export of that snapshot: it needs `If-Match` too (`428
publication-precondition-required` otherwise), refuses a malformed token —
  a policy-1 `sst1:` token included — with `400 invalid-snapshot-token`, a
  stale revision with `412 ContentRevisionMismatch`, a changed snapshot with
  `412 SourceSnapshotMismatch` and the preflight's `422` cases, all before
  anything is exported, and answers the package with `Content-Length`,
  `X-Source-Snapshot-Token` and `X-Content-Revision` of what it exported.
  Without the header the download is unchanged.
- `GET /api/v1/content/:contentId/content-json` answers the
  `content/content.json` that export writes (`application/json`, with
  `X-Source-Snapshot-Token`, `X-Content-Revision` and
  `X-Source-Archive-Fingerprint`), for a publication of the content alone:
  the embedder sends it on to the catalogue's content-only publication
  (`POST /api/VmBooks/{id}/publish-content`). Like the preflight it builds
  no package: under the shared content lock it hashes the files the export
  would pack, derives the export's fingerprint from them, and answers the
  stored parameters as h5p-server's exporter writes them (`JSON.stringify`
  of the parsed file) — byte for byte the entry of the pinned download of
  the same snapshot, which `test/publication-snapshot.test.js` holds against
  the real exporter. It needs `If-Match`,
  `X-Source-Snapshot-Token` and `X-Expected-Archive-Fingerprint` (the base
  the caller expects — the value the catalogue reported for its current
  publication; the host cannot know what the catalogue holds, and the
  catalogue checks the base again; `428` without any of them,
  `400 invalid-archive-fingerprint` for a malformed one — a fingerprint of
  another policy included, a well-formed policy-1 `fp1:` one too), refuses
  a changed snapshot as the download does, a package whose fingerprint is
  not the expected base — or that has none, `fingerprintStable: false` —
  with `409 archive-changed` (publish the whole package) and a
  `content.json` over 20 MiB with `413 content-json-too-large`; the
  preflight's `422` cases are its own too. The embedder plans a content-only
  publication, and calls this route, only when the catalogue's base has the
  fingerprint and the fingerprint policy of the preflight
  (`fingerprintPolicyVersion`); a base of another policy — a book last
  published under policy 1 — goes out as a whole package in a new minor,
  as the preflight's note on policy 2 says. On `409 archive-changed` it
  ends the attempt and asks the author for a minor version.

All three — and the source snapshot route of the next section — are admitted
within `H5P_HOST_PUBLICATION_EXPORT_SLOTS` (default 2) for the process and one
per tenant (`503 editor-staging-busy`, `Retry-After: 30`). Only the pinned
download builds a package: into a
private temp file in the export directory
(`<H5P_HOST_UPLOAD_TMP_DIR>/exports`, `h5p-publication-<pid>-<run>-<uuid>.h5p`;
a start removes those of a process that is gone, a container's earlier run
under the same pid included). Before it writes — after the snapshot has been
hashed and the pins checked, so a `412` or `422` of the same request, or its
deadline, answers first — it reads the free space of that volume once and
refuses when an upper bound of the package (the snapshot's bytes plus ZIP
overhead) would leave less than `H5P_HOST_EXPORT_MIN_FREE_BYTES` (default
1 GiB) free (`503 editor-staging-busy`, `Retry-After: 120`; a full volume or
quota met while writing answers the same). Packages other exports are still
writing are not counted: the slots bound how many there are, so size the
setting for what the volume's other users need plus
(`H5P_HOST_PUBLICATION_EXPORT_SLOTS` − 1) packages of the largest book,
libraries included — exports admitted together may each count the same free
space. A pinned download keeps its slot and its temp file until its body has been read — the
embedder reads it while it uploads it on, so the slot is taken for the whole
upload; an embedder that gives up closes the connection, which frees them.

What the embedder does with these routes in one publication — all of it
inside one browser request:

- **Budget.** The reverse proxy in front of the embedder bounds the pause
  between reads from it (630 s on the reference stands), and the embedder
  sends the browser nothing while it waits; the catalogue gives
  `POST /api/VmBooks/{id}/publish` up to its `PublishDeadlineSeconds` (540 s)
  from the start of that request, body read included; the preflight and the
  pinned download each take up to `exportTimeoutMs`, and the pinned download
  sends nothing before its package is built. Together they can exceed the
  proxy's pause, so the embedder either keeps one deadline for the attempt
  from the start of the browser request, with a margin under that pause, and
  gives every step at most what remains of it (cutting its `POST` at the
  deadline is a client cancellation for the catalogue; an outcome left
  unknown is read back, never assumed), or streams progress to the browser —
  a line at least every 15 s, `X-Accel-Buffering: no` — so the proxy bounds
  pauses only. Its wait on the preflight and the pinned download is at least
  `exportTimeoutMs` plus a margin up to the response headers (its ordinary
  host timeout is too short), within what remains of the attempt. Before it
  starts the upload it checks that what remains covers the upload of
  `Content-Length` bytes and the catalogue's commit; if not, it answers
  `503` itself before sending anything — the catalogue then counts no
  attempt — and closes the pinned download.
- **Before the upload** it refuses a preflight with `rootVmbExam: true` (the
  catalogue refuses such a package) or with non-empty `exceededLimits`, and
  maps `422 library-missing` and `422 publication-package-invalid` to a
  message for the author.
- **Size.** It sends the pinned download's `Content-Length` on as the
  upload's own (not chunked), so the catalogue's size limit answers `413
publicationPackageTooLarge` (with `limitBytes`) before it reads the body;
  `exportSizeBound` at or below that limit proves the package fits, above it
  proves nothing.
- **Version.** It proposes a patch only when the catalogue's current
  publication is split (`split-gzip-v1`) with the same fingerprint and
  fingerprint policy as the preflight (`fingerprintStable: true`), and
  neither the current nor the new publication has an exam
  (`rootVmbExam: false`); otherwise a minor. Without a current publication
  it proposes the requested version. The catalogue decides in every case
  and never raises a version itself: one it does not accept is refused with
  `409 archiveVersionIncreaseRequired` and `data.currentVersion`.
- **Slots.** It closes the pinned download as soon as the attempt ends
  early, which gives the host's slot back.

A client that hangs up and `H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS` (default
300 s, reported as `publication.exportTimeoutMs`; `503
publication-export-timeout`) stop the hashing and the export, also within a
file. h5p-server's exporter cannot be stopped from outside, so the host
closes every file the export has opened and refuses the ones it asks for
next, which ends it promptly. The request is answered once that work has
ended, and the shared content lock and the slot are given back with the
answer — a save of the tenant meanwhile waits for the exporter rather than
replacing files it is still opening. Local IO that does not return (a
volume that stopped answering) is not cut short: the answer, the lock and
the slot wait for it, so there the embedder's own wait is what ends its
request, and the tenant's slot stays taken until the volume answers or the
host is restarted. The host logs the passed deadline at `error` when it
passes ("Publication export passed its deadline; its answer waits for its
work to stop"), so such a request shows without its answer. A file that
fails to read (a disk error) fails the export with a `500`, also in a plain
download, instead of the process. The plain download takes no slot and
checks no free space.

The temporary-file janitor sweeps the export directory too, by modification
time, and an export that waits on a slow read writes nothing meanwhile. Keep
`H5P_HOST_TEMP_FILE_LIFETIME_MS` (default 2 h) at or above
`H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS`: a lower lifetime could remove the
package of an export that is still running (a `500` instead of the package),
so the host refuses to start with one while the janitor runs.

The host holds no lock of the user's: Shelf serializes its user's save and
publish, keeps the preflight's token and revision for that one attempt, and
on a `412` or a lost answer reads the state again and starts a new attempt.
Libraries change only while the host is stopped (`provision:libraries`, which
takes the host's instance lock — "Deployment notes"), so the token is the
evidence of a changed one; nothing is locked for them.

### Source snapshot

Stage H of the catalogue's storage plan keeps every book's source — the
whole `.h5p` with its content, media and libraries, unpublished edits
included — in a storage of the catalogue's, sent there synchronously by
each save. The division of work:

- **Shelf** holds its user's lock for the whole save, asks the host for the
  mutation's source snapshot, takes the pinned download of it into its own
  bounded temp file, measures size, MD5 and SHA-256, sends it to the
  catalogue with the catalogue's expected source state, and streams the
  save's progress to the editor page; with its flag off
  (`EDITOR_SOURCE_R2_ENABLED=false`, the default) it saves exactly as
  before.
- **The catalogue** writes the object, checks what it received against what
  Shelf declared, and records it as the book's current source under its own
  compare-and-swap state token.
- **The host** writes, as always, only the working copy: it answers the
  snapshot of the state a mutation left, exports exactly that state, and
  reads a streamed save answer in the editor page. It has no setting of its
  own for this: an embedder that does not ask gets every answer as before,
  and it never deletes or replaces a working copy because a source was or
  was not stored elsewhere.

What the host offers (contract version 12, `/ready`'s `source`: `{
snapshotPolicyVersion: 2, libraryManifestVersion: 2, saveStreamVersion: 1,
snapshotTimeoutMs }`):

- **A mutation's snapshot.** `PATCH /api/v1/content/:contentId`,
  `POST /api/v1/generated-content`, both import routes and
  `POST /api/v1/content/:contentId/book-id` sent with
  `X-Source-Snapshot: want` (any other value: `400
invalid-source-snapshot-request`, nothing written) answer, besides their
  usual fields, `sourceSnapshot`: `{ contentId, revision, bookId, title,
mainLibrary, contentBytes, sourceSnapshotToken, snapshotPolicyVersion,
libraryManifestHash, libraryManifestVersion, exportSizeBound }` — taken
  right after the write was published, under the mutation's own exclusive
  content lock, so nothing can change the content in between.
  `contentBytes` is the content directory as `savedBytes` measures it;
  `bookId` is `null` for a missing or invalid id (such a book has no key in
  the catalogue's source storage); `exportSizeBound` is an upper bound of the
  pinned download, whose `Content-Length` is the exact size. The write is
  already stored when the snapshot is taken, so a snapshot that cannot be
  taken never fails the answer: `sourceSnapshot` is then `null` and
  `sourceSnapshotError` `{ code, message, retryAfterSeconds? }` says why —
  `library-missing`, `publication-package-invalid` (the cases of
  "Publication snapshot"), `publication-export-timeout` (past
  `snapshotTimeoutMs`, the `H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS`),
  `source-snapshot-replayed` (below) or `source-snapshot-failed`. The header
  is not part of the operation: a replayed key answers the recorded write
  whether or not it is sent, and a replay of a completed write never answers
  a snapshot — with the header it is `null` with `source-snapshot-replayed`,
  without it absent. That holds after a crash too: the journal's recovery
  publishes an interrupted write before any request runs, so its replay
  finds it completed; only a write still unpublished when the replay itself
  reaches it (no recovery ran in between) answers its snapshot as a fresh
  one does. `GET /api/v1/operations/:id` answers the recorded write without
  either field: a non-deletion answer that has no `sourceSnapshot` field
  counts as `source-snapshot-replayed`.
  The content may since hold a later write's media under the same revision
  (the revision covers the two JSON files only), so the embedder takes the
  current snapshot (below) as a step of its own instead of passing it off as
  the replayed write's. A deletion answers neither field.
- **The current snapshot.** `GET /api/v1/content/:contentId/source-snapshot`
  (optional `If-Match`, `412 ContentRevisionMismatch` when it no longer
  holds) answers the fields above for the stored content,
  under the shared content lock, within a publication slot (`503
editor-staging-busy`, `Retry-After: 30`). Its other refusals: `400` for
  an invalid content id; `404` for unknown content; `422 publication-package-invalid` for stored JSON that
  does not parse, an `h5p.json` that is not an object, whose dependency
  lists are not lists of libraries or that does not list its main library
  among them, or a file name with a backslash; `422
library-missing`; `503 publication-export-timeout`; `503 content-locked`
  past `H5P_HOST_MUTATION_WAIT_MS`. Unlike the preflight it does not analyse
  the package (no fingerprint, no catalogue limits, no `h5p.json` size or
  depth check): the pinned download and the catalogue judge that. It builds
  no package. A source save that follows no
  mutation of its own pins its export to it, and comparing its token with
  the one the catalogue stored tells whether the working copy is the stored
  source. The token also covers the versions of the host and of h5p-server
  and the library bytes, so after a host release or a library provisioning
  it differs from a stored source's although the book did not change. The
  `revision` narrows it down but cannot settle it: another revision means the
  book's JSON changed since; the same revision with another token means
  another host or library version stored it — or a media file was replaced,
  which the revision does not see. The two cannot be told apart from here
  (an equal `libraryManifestHash` rules the libraries out), so sending the
  source again is the one remedy for both.
- **The export.** The pinned download of "Publication snapshot" (`If-Match`
  = the snapshot's `revision`, `X-Source-Snapshot-Token` = its token) is the
  source package: built whole before its first byte, `Content-Length`
  exact, `412 SourceSnapshotMismatch` when anything the token covers has
  changed since — another administrator's media, an upgraded library or
  host. Its slot and temp file are held until its body has been read.

The header and the route belong to the embedder's server, like the
publication routes: its proxy sets `X-Source-Snapshot` itself and never
forwards a value the browser sent, keeps `source-snapshot` off its
browser-facing route set, and shows the browser no token.

The snapshot is the whole book and its libraries read and hashed under the
tenant's **exclusive** content lock: a large book makes the save that asks
for it that much slower, and the tenant's other writes and multi-file reads
wait meanwhile (`503 content-locked` past `H5P_HOST_MUTATION_WAIT_MS`). Only
an embedder that sends the source on asks for it. `snapshotTimeoutMs` is a
cancellation budget: it stops the hashing between files and within one and
answers the write without its snapshot, but a read of a stored file that
never returns (a volume that stopped answering) is not cut short — the
write before it waits on such reads too. The mutation's snapshot takes no
publication slot: it writes nothing to disk and is serialized per tenant by
the mutation's own lock, and a slot (one per tenant) would refuse a save
while the tenant's pinned download is still being read.

**The streamed save answer.** The editor page sends its save
(`PATCH …/content/:contentId`) through Shelf, and Shelf may answer it with a
progress stream instead of the host's JSON: `200`, `Content-Type:
application/x-ndjson`, one JSON object per line (Shelf also sends
`X-Accel-Buffering: no` and a line at least every 30 s, so the reverse proxy
passes the lines on and bounds only the pauses between them). Refusals
before the stream starts stay ordinary statuses with a JSON body. The lines:

- `{ "type": "progress", "phase"?, "bytes"?, "totalBytes"? }` — posted to
  the parent as `save-progress` with those fields;
- `{ "type": "saved", "save": <the host's save answer> }` — once the write
  is stored in the host; the book's source may still fail after it;
- the final line, one of
  - `{ "type": "success", "save": <the host's save answer>, "source": {…} }`
    — the source is stored in the catalogue;
  - `{ "type": "error", "code", "message", "status"?, "localSaved",
"save"?, "retryAfterSeconds"?, "data"? }` — `localSaved: true` with
    `save` when the write itself was stored (only the source failed),
    `false` when it was not (then `status` is the HTTP status the refusal
    would have had; none counts as `502`).

The page treats a stored write as saved whatever became of the source: it
adopts the answer's `revision`, settles the operation and posts `saved` with
the usual fields plus `sourceSave` — `{ outcome: "stored", …the success's
source }`, `{ outcome: "failed", code?, message?, retryAfterSeconds?,
data? }` for an `error` with `localSaved: true` (or after a `saved` line), or
`{ outcome: "unknown" }` when the stream broke off after a `saved` line.
(`source` itself names the page on every message, hence the other name.) An
`error` without `localSaved` is a refused save, posted as `error` with its
`status` and `code` and handled as a JSON refusal of that status is: a
verdict drops the operation, a `5xx` keeps it for the next save to replay.
A stream that ends or breaks off before a final line and without a `saved`
line is an unknown outcome, like a lost answer: `error` without a status,
and the next save sends the operation again under its key, which the
journal answers if it was written. So is a final `error` with `localSaved:
true` that carries no `save` (and no `saved` line came): the write is
stored but its answer is missing, so the page posts `error` with
`localSaved: true`, the embedder's `code` and no status, and keeps the
operation for the next save to recover.

An operation that already went out once and is still unsettled (its answer
was lost, its stream broke off) is not dropped by a refusal the embedder
makes before the host sees the request — its own state, not a verdict on
the body: the codes `storageOperationInProgress` (its user lock is still
held, possibly by that very request), `storageBusy`, `editorStagingBusy`,
`quota-busy`, `quota-backlog` and `editorBookIdConflict`, and any `4xx` with
`Retry-After` (JSON) or `retryAfterSeconds` (a streamed `error`). The page
shows the refusal and the next save replays the operation under its key and
`If-Match` again; dropping it would send the next save with the old
`If-Match` over a write the first send may have stored (`409`). An embedder's
refusal of a save that is not a verdict on its body therefore carries one of
those codes or `Retry-After`, never a host code. `editorBookIdConflict` is a
binding conflict, not a passing state: the operation is kept until the
author resolves it (a new book id), and later saves wait for it meanwhile —
a newer body would be refused the same way, the embedder checking the
stored id, not the body.

Separately, a `4xx` whose body could not be read or parsed (a proxy's page,
an answer cut off) has no known code, so the page cannot tell an
embedder's refusal from the host's verdict: it keeps such an operation once,
and takes a second such refusal of the same operation for a verdict, so a
refusal that never passes cannot hold every later save back. Only a refusal
kept for its unreadable body alone counts: a `5xx`, a `401` or a refusal
with `Retry-After` keeps the operation as above, whatever its body.

The embedder's codes, `Retry-After` and an unreadable body keep only an
operation that went out before. A `4xx` other than `401`, `403`, `408` and
`429` to a first send is a verdict whatever it carries — it means the send
was not stored — so the operation is dropped as before and the next save
starts afresh. `401`, `403`, `408` and `429` (with or without
`Retry-After`) keep the operation on a first send as on any later one: the
next save — or, for a `401`, the session's renewal — sends the same body
again under the same key. So do a `5xx`, whichever send it answers, and a
send that got no answer (a network failure, the page's deadline).

A JSON answer is read exactly as before, and its `saved` has no
`sourceSave`. The page's own deadline for the save is `saveTimeoutMs` (at
most 30 minutes), which an embedder that streams sizes for its whole save.

### The player preview page

`GET /api/v1/content/:contentId/render` is a standalone H5P player page. Shelf
uses it for the editor's ordinary preview, either top-level or in a frame.
The framed page reports readiness and session expiry so Shelf can restore
its session and reload the preview. This player channel is outside the
numbered embedding contract (`contractVersion`).

- `?parentOrigin=<origin>` names the framing page, the only target the player
  posts to and the only origin it accepts messages from. It defaults to the
  page's own origin (the same-origin proxied deployment). With
  `H5P_HOST_ALLOWED_PARENTS` set, a value outside that list, one that does
  not parse or a repeated parameter is refused with
  `400 Parent origin is not allowed.`, as for the editor page; without the
  parameter the page opens as before.
- The page loads `web/player-bridge.js` after the libraries and before the
  core initializes the content. Top-level, the bridge leaves lifecycle and
  resize handling to the core.
- Framed, it passes window resizes on to the content (the core only does
  that top-level or for a parent running h5p-resizer).
- Framed by a parent on another origin, it reports a lapsed session of the
  frame (a Shelf that serves the host on an origin of its own and authorizes
  the frame with a session of its own): `session-expired` on a `401` to a
  `fetch` or XMLHttpRequest under the host's prefix — the content's, the
  core's (`contentUserData`). Elements (`img`, `script`, `link`, `video`,
  `audio`, `source`, `track`) show no status, so
  the failed load of one under the prefix (an `error` caught while capturing
  on `window`) makes the page ask
  `GET <prefix>/session/probe?contentId=<id>&op=render` — the embedder's
  route, not the host's — whether the session still holds the content. The
  page asks once at its start too: the styles and libraries load before the
  bridge, and the probe goes out even when the H5P core itself did not load.
  Only a `401` of the probe is the signal; `204`, `404` (no embedder answers
  it), any other status, a network failure and a probe without an answer
  within 15 s (then aborted) are not. One probe runs at a time; failures
  meanwhile ask once more after it. `<prefix>` is the path the page loaded
  `web/player-bridge.js` from, without `web/`. One `session-expired` per
  series; `session-renewed` (inbound) starts a new one, and a `401` to a
  request sent before it is not reported. The page repeats nothing: the
  embedder reloads the frame after renewing the session. None of this runs
  top-level, with an unparseable `parentOrigin`, or under a parent on the
  page's own origin — also the default without `parentOrigin`: there the
  frame shares the parent's session, so the page wraps nothing, sends no
  probe and posts no `session-expired`.

Messages carry `source: 'editor-embedder'` inbound and
`source: 'h5p-player-host'` outbound. The page accepts a message only from
its parent window at `parentOrigin`. The core's own `{ context: 'h5p' }`
messages travel on the same channel and are not part of this contract.

| Direction | DTO                                   | Meaning                                                                                                                                                             |
| --------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| out       | `{ type: 'player-ready', contentId }` | Sent once, when the content has initialized.                                                                                                                        |
| out       | `{ type: 'player-error', contentId }` | Document ready passed and the content did not initialize. If the page itself failed to load, neither message comes, so wait with a timeout.                         |
| out       | `{ type: 'session-expired' }`         | A request under the host's prefix, or the session probe, answered `401` (see above). Once per series; only to a parent on another origin.                           |
| in        | `{ type: 'session-renewed' }`         | The embedder renewed the frame's session: a new series starts, a `401` to a request sent before it is not reported. Ignored from a parent on the page's own origin. |

The preview bridge leaves book parameters and H5P file resolution unchanged.
Packages with `vmbExam` still keep their content files and declared library
dependencies on import and subsequent editor saves, so an exported package
remains complete for a viewer that decrypts the exam.

### Raw content archives (VMB.SyncLesson)

`VMB.SyncLesson` and `VMB.EduDict` keep their sources in a zip stored as one
content file under an extension the H5P whitelist allows (`{ vmbraw: { path:
"file-x.docx" } }` in the parameters) and load its entries through
`H5P.getPath("file-x/<entry>")`: a folder named after the archive without its
last extension, next to `content.json`. The CyberShelf viewer unpacks that
folder when it installs a book; this host serves it from the archive
(`src/raw-archives.ts`):

- A `GET`/`HEAD` of `/h5p/content/:id/<folder>/<entry>` that names no stored
  file of the content, under the folder of an archive its parameters name
  (`vmbraw.path` anywhere in `content.json`), is answered from that archive.
  The archive is unpacked on the first such request into
  `tenants/<distributorId>/raw-archives/<contentId>/`, keyed by the archive's
  content, and served from there with the headers of any content file
  (sandbox CSP, `attachment` for documents, `Cache-Control: private,
no-store`) and Range support. A stored file of the same path always wins.
- Unpacked are entries whose extension the content whitelist allows, plus
  `html`, `htm` and `css`, which the libraries load as articles and styles.
  Scripts, dotfiles, `__MACOSX/` and names with `%` or `\` are left out and
  answer 404 (`H5P.getPath` does not encode a path, so a name with `%` could
  not be requested anyway).
- The first request after the archive file appears on disk reads it whole
  once to hash it, then unpacks it: for a large archive that request (a
  lesson's first file) waits that long; the requests behind it share the
  work.
- An archive that is not a zip, names an entry outside its folder, holds more
  than `H5P_HOST_RAW_ARCHIVE_MAX_ENTRIES` entries (default 10000) or unpacks
  to more than `H5P_HOST_RAW_ARCHIVE_MAX_BYTES` (default 1 GiB) unpacks
  nothing: its files answer 404, the library shows its own error, the rest of
  the content plays, and the log carries a warning. It is not read again
  until the process restarts or the archive changes.
- The folder is derived data, outside the content: not in its revision,
  journal, export or byte accounting. Deleting it is always safe; it is
  unpacked again on demand. A save that keeps the archive keeps its folder
  (after one read of the archive per process where the save copied it rather
  than hardlinked it); a replaced archive is unpacked anew and its old folder
  removed; deleting the content removes them all. A file system error while
  unpacking answers 500 and is not remembered as a broken archive.
- The player page loads `web/vmb-environment.js` after the libraries: on a
  page that loaded `VMB.SyncLesson` it defines an empty `window.ActivePackage`,
  the viewer global that library waits for before it starts (it calls nothing
  on it). `VMB.Adapt` has checked the same global by then and set up its
  H5P-server mode; `VMB.isBookRT` stays unset. `VMB.EduDict` on the same page
  then names the viewer in the text of its load errors, its only use of the
  global.
- Only the open parameters are read: an archive inside an encrypted exam
  chapter is not served.

The route set is unchanged (`/h5p/content/:id/*` already served content
files), so `contractVersion` stays.

## Runtime assets and libraries

The H5P **editor runtime** is tracked in this repository: `assets/h5p/core`,
`assets/h5p/editor` and the CKEditor it bundles (`assets/h5p/editor/ckeditor`),
alongside that CKEditor build's own source inputs in `sources/ckeditor5`.
h5p-express serves these under `?version=<h5pVersion>` with `max-age` set to
one year, so a browser that has already fetched a file keeps that answer
until the query string changes. **Any change under `assets/h5p/{core,editor}`
must bump this package's own `version` in `package.json`** — `h5pVersion`
(`src/h5p/config.ts`) is `1.28-<package version>`, so a release bump is what
actually busts the cache; editing the assets alone does not.

H5P **library packages** (content types and editor widgets) are provisioned
separately into `.host-data/libraries` (git-ignored). These packages contain
third-party code and resources under their respective licenses. Review each
distributed package and preserve its notices and corresponding source where
required; excluding a directory from Git does not change those obligations.

```bash
H5P_LIBRARY_SOURCE_DIR=/path/to/library/bundle npm run provision:libraries
```

The source is a mounted volume or an unpacked release artifact; a CI/deploy step
fetches it before running the command. For a reproducible deployment — and for
a legal sign-off that names one fixed library set — build a **versioned
bundle** instead and install from it:

```bash
# on the machine that holds the vetted set
npm run bundle:libraries -- --version 2026.09 --out dist
#   → dist/h5p-libraries-2026.09.tar.gz + .sha256 (manifest and license
#     inventory inside the archive)

# on the server
H5P_LIBRARY_SOURCE_BUNDLE=/srv/bundles/h5p-libraries-2026.09.tar.gz npm run provision:libraries
```

The install verifies the checksum (the `.sha256` sidecar, or
`H5P_LIBRARY_SOURCE_SHA256`), checks the manifest against the archive and
records the version in `.bundle.json` beside the libraries; `GET /ready`
then reports it as `bundle`. The script strips macOS metadata (`._*`
AppleDouble twins, `.DS_Store`, `__MACOSX`) from the copies and from the target,
and fails while any other entry named like a library is not a library
directory: h5p-server lists libraries by entry name, and one such stray entry
crashes its content-type listing. Without `H5P_LIBRARY_SOURCE_DIR` the command
only checks (and cleans) the target. `npm run licenses` regenerates
`THIRD-PARTY-LIBRARIES.md` from whatever is provisioned. Recognized H5P license
codes and common SPDX ids establish coverage; a non-empty field alone does
not. Missing declarations are resolved through the hand-curated
`scripts/library-license-evidence.json` (upstream license text, holder, URL,
check date) and otherwise reported as `(none)`. `cr` (the library.json code
for copyright), `C`, `U` and unknown labels remain coverage gaps. A
public-domain marker (`pd`, `PD`, `CC PDM`) is a dedication rather than a
license text, so it requires recognized upstream evidence, as recorded for
H5P.TextUtilities and H5P.Timer (WTFPL).

That evidence file is tracked and deployment-independent, while the library
set is neither, so the run names on stderr where the two fail to meet: a
provisioned library with no recognized declaration, applicable evidence or
reviewed exception (its terms are unrecorded — read the upstream text and add
one, or drop the library), and an entry or reviewed exception it used whose
`checked` date is older than `LICENSE_EVIDENCE_MAX_AGE_DAYS` (default 365, `0`
disables). Both are
warnings and the inventory is written either way. Add `--strict`
(`npm run licenses -- --strict`, or `LICENSE_INVENTORY_STRICT=1`) to exit
non-zero on an unrecorded library. `npm run bundle:libraries` always enables
strict mode and forwards these warnings; a coverage gap stops it before an
archive is written.

The evidence file also records `reviewedExceptions`, approved by the maintainer
for H5PEditor.MultiLineSelect 1.0.9, H5PEditor.MultiMediaChoice 1.0.0,
VMB.Adapt 1.0.0/1.0.2, VMB.InteractiveBook 1.6.8/1.6.10,
VMB.InteractiveBook 1.7.3 and VMB.InteractiveBook 1.8.0.
`additionalPatchVersions` lists explicitly reviewed patches alongside an
entry's original `patchVersion`.
Each exception matches the major/minor directory, listed patch and declared
license, and appears in a separate report section. It permits that entry
through the strict gate without claiming a license grant; the bundled-copyleft
scan still runs. A changed version or declaration needs a new review.

The maintainer confirmed developer permission to use `VMB.InteractiveBook`,
`VMB.Column` and `VMB.Adapt` inside an H5P book without modifying their source
code or creating derivative products. [VMB_PERMISSIONS.md](VMB_PERMISSIONS.md)
records the scope. The generated inventory repeats it so that library bundles
carry the restrictions. This permission does not replace existing public
licenses or grant an exception to the licenses of H5P, CKEditor or this host.

An existing library must match the bundle's files to be kept. A mismatch fails
before installing anything; use `--force` to replace it, or provision a new
empty directory. A replacement — from a bundle or a directory, always
under `--force` — keeps the `Name-major.minor` directory, so no content
upgrade follows it: before anything is written the run compares every
`type: "library"` field of each installed copy's `semantics.json` with the
new copy's and refuses when an option was dropped or re-versioned
(`"H5P.MultiChoice 1.16"` → `"1.17"`), a field disappeared or its value
moved (any change of where it is stored, e.g. a single-field group, which
stores its field's value directly, got a second field, or a group became a
list), or a `semantics.json` cannot be read, naming the library, field and
option. Added options pass. `--force` alone never overrides this; re-run
with `--force --allow-dropped-options` to replace such a library anyway (the
flag alone changes nothing and says so). The host then opens content
holding a nested version its field no longer lists only through its
upgrade offer (see `missingLibraries` above); it cannot find a
value left under a removed or moved field, so check and migrate such content
before overriding that. Prefer shipping such a change as a new minor
version, which the content upgrade handles. A corrupt installed copy is
repaired without the comparison.

Extra libraries outside the bundle cause a refusal even with
`--force`, since saved content may still need them. Install a different library
set into a new `H5P_LIBRARIES_DIR` and restart the host after checking content
compatibility. Bundle identity is written only after the installed files match;
a failed replacement clears the old identity. Provision with the host stopped.

## Development

```bash
npm install
npm run build
npm run provision:libraries            # once H5P_LIBRARY_SOURCE_DIR is set
H5P_HOST_SHARED_SECRET=dev-secret npm start
```

Dependency installation must run lifecycle scripts: `postinstall` runs
`scripts/patch-image-size.mjs`, which applies the local `image-size` security
fix, including for production installs with `npm ci --omit=dev`. Copy
`scripts/` alongside `package.json` and `package-lock.json` before installing
in a deployment image. The host refuses to start on an unpatched copy, so an
install with `--ignore-scripts` fails at startup instead of running exposed.
`npm audit` still flags the published `image-size` version because it cannot
see the local fix; `npm run audit:ci` (used in CI) allows exactly those two
advisories, with a review date, and fails on any other high or critical one.

Defaults:

- listen address: `127.0.0.1:8090`;
- route prefix: `/h5p-editor-core`
  (`H5P_HOST_ROUTE_PREFIX` to override);
- data: `.host-data`, holding `tenants/<distributorId>/` (one directory per
  distributor: its `content`, its `operations` journal, its `locks` and the
  unpacked `raw-archives`),
  `libraries/` and `upload-tmp/`;
- runtime libraries: `.host-data/libraries` (`H5P_LIBRARIES_DIR` to override).

Copy `.env.example` to `.env` for the full list of settings and their defaults.

## Configuration and operations

Set `H5P_HOST_SHARED_SECRET` to a long random secret shared with Shelf. Startup
requires it for every `NODE_ENV` value, including unset, except explicit
`NODE_ENV=development`, which allows the local `dev-secret` fallback. The
secret must be printable ASCII without spaces (`!`–`~`): it travels as the
`X-H5P-Host-Secret` header value, which cannot carry a non-Latin-1 character
(Node refuses to send such a header, so Shelf's request never leaves) and
loses surrounding spaces in transit (the host then answers `401`), so such a
secret would fail every request instead of failing the start. The rule is
deliberately simpler than that limit (it excludes inner spaces and other
control characters too); a value outside it stops startup with the rule named.

`H5P_HOST_ALLOWED_PARENTS` is a comma-separated list of HTTP(S) URLs without
wildcard hosts. The host normalizes and deduplicates their origins for both
`frame-ancestors` and the postMessage allowlist reported as `allowedParents`
in `/ready`. Any other entry (a bare host, a wildcard, another scheme) stops
the start with the entry named: dropping it would leave the allowlist empty,
and an empty allowlist means the same-origin deployment, where every
`parentOrigin` is accepted. Use explicit origins for a deployment framed
across origins.

Every response carries `Content-Security-Policy: frame-ancestors <allowlist>;
base-uri 'self'; object-src 'none'` (user-supplied files get a stricter
sandbox policy instead). A proxy that adds a policy of its own must leave
`base-uri` at least as open as `'self'`: the browser enforces both policies,
and the core's jQuery sets a same-origin `<base href>` while parsing HTML
(see [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md)).

Every numeric setting is read once, before the port opens, and a value that is
not a number (or not a whole one, where a count is expected) stops the start
with the variable's name. An unset or blank variable takes the documented
default; a typo is never silently replaced by one.

Tenant editors are cached separately from pending initialization:
`H5P_HOST_TENANT_CACHE_MAX` defaults to 100 completed editors and
`H5P_HOST_TENANT_INIT_MAX` to 16 simultaneous constructions. Excess new-tenant
requests receive `503` and may be retried; cached tenants remain available.
Cache eviction never removes saved content.

One tenant is written by one process at a time. The in-memory queue orders
this process's own requests; a lock file under `tenants/<id>/locks` orders it
against every other process on the same data directory. Writers exclude
everybody, readers of more than one file share with each other, and a holder
keeps its lock file's mtime fresh while it works.

The lock owner is written and closed in a private `.claim-*` file before a
hard link publishes it at the lock's path. A competing claim cannot overwrite
that path, and an I/O failure only cleans up its own private file. The data
filesystem must support hard links: the host probes the tenant directory at
start and refuses to run on a mount that has none. The journal sweep also
removes abandoned claim files; deleting one never removes a published lock's
other link, and a claim that was only paused finds its file gone and starts
over.

A holder that dies leaves its file behind. For an owner on this machine the
answer is its process: gone means the lock is free at once, and _still there_
means the lock is honoured however old it is — a process that has been stopped,
swapped out or is simply slow is still holding the tenant, and taking its lock
would put two writers in one directory. The cost of that strictness is a tenant
answering 503 until someone deals with a stuck process, which is the failure
worth having. `H5P_HOST_LOCK_STALE_MS` (default 60 s without a heartbeat) is
the fallback for an owner on another machine, where a pid says nothing, and
`H5P_HOST_LOCK_MAX_HOLD_MS` (default 1 h) is the ceiling on the pid rule
itself: a pid is not an identity, and a machine that returns with the same
hostname and the same number on an unrelated process would otherwise leave a
lock nothing could ever take.

"This machine" means "the same hostname", and pids are compared within it, so
every process namespace sharing the data directory needs a hostname of its
own. Containers that share a volume must not be given the same explicit
hostname; Docker's default, the container id, is unique.

Between machines a lock's age is the only evidence, measured as the judging
host's clock minus the mtime the owner's heartbeat wrote. So every machine
sharing the data directory needs a clock that agrees with the others to well
within `H5P_HOST_LOCK_STALE_MS` (run NTP), and the mount has to show a
refreshed mtime within one heartbeat, a third of that window — on NFS, an
attribute cache (`actimeo`, `acregmax`) shorter than that. Otherwise a live
holder looks abandoned. A writer is still kept out by the pin (below), but a
reader's lock is taken from it, and a save can then publish under a read that
spans two files.

A writer that loses its lock while it is running — an hour of silence, or a
file somebody deleted — is refused before it writes a journal record and again
before it publishes one, and answers 503 (`content-lock-lost`). Each check
reads the current owner from disk; it does not wait for a heartbeat.

An additional `locks/content.pin` holds the tenant until the writer's entire
task ends, including staging and cleanup. Replacing an expired lock does not
let a second process enter while the old writer could still resume. The pin
is reclaimed automatically — and the tenant's journal replayed — when its
recorded owner is on this machine and is proven gone: its pid has exited; it
names this process's own pid (a restarted container is pid 1 again) with a
token this process never issued; or, on Linux, the machine has booted since,
or the pid now belongs to a process that started at another time. An old pin
that names no owner at all, left by an older host or a storage crash, is removed
once it is older than a few seconds. Current hosts publish a complete identity
atomically; an older host must be stopped before upgrading, since its empty
pin could still belong to a paused claim. The periodic journal sweep does the
same for tenants nobody is using.

An owner on another machine, or a pid that is alive and cannot be told apart
from the owner (off Linux, or a pin written by an older version), cannot be
proven dead: reads and writes then answer 503 (`content-locked`). Neither lock
age limit overrides this rule. To recover such a tenant:

1. stop every host process that shares the data directory;
2. read `<tenant>/locks/content.pin` — it names the owner's `hostname` and
   `pid` — and make sure that process is gone or can no longer reach the
   storage;
3. delete the pin and create an empty `<tenant>/locks/recovery-required`, so
   the next request replays the tenant's journal before it reads;
4. start the host.

Do not remove a pin while its owner can still access the storage. All
processes sharing the directory must run this protocol; stop older versions
before upgrading to it.

The host flushes staged file data and directory entries before preparing the
journal, then flushes the publication renames before recording `done`. Real
I/O errors fail the write and leave any prepared transaction for recovery.
On platforms that do not support directory fsync, that part of the durability
guarantee remains limited by the filesystem.

Taking a lock from a dead owner is also treated as evidence that its
publication may be half-applied: a flag is left in the tenant's `locks`
directory and the journal is replayed before anything reads it. A publication
that fails outright raises the same flag, so the repair is owed even if the
process that owed it is gone. `H5P_HOST_JOURNAL_SWEEP_INTERVAL_MS` (default 6 h) is how often
settled receipts and abandoned lock files are swept for tenants that have gone
quiet, and `H5P_HOST_RECOVERY_WAIT_MS` (default 5 s) how long a start waits for
a tenant another live process is holding before it leaves that tenant's journal
to it.

`H5P_HOST_MAX_TEMP_BYTES` defaults to 1 GiB per tenant (`0` disables it).
Editor uploads, API temporary-file uploads and imports count incoming bytes
and reserve space for concurrent requests, admitted first come, first served.
The reservations live in each host process's memory: several processes
accepting uploads for one tenant on a shared data directory do not see each
other's requests in flight, so together they can stage more than the cap.
This is a per-tenant burst guard, not a hard disk quota: multipart data reaches
the shared staging directory before the check, and archive expansion or H5P
metadata can add bytes afterwards, so provision disk for the aggregate across
tenants and monitor it. Two request-level limits sit above it:
`H5P_HOST_MAX_MULTIPART_BYTES` refuses an over-large request from its
Content-Length before anything is staged, and `H5P_HOST_MAX_UPLOAD_FILES` caps
how many files one request may carry.

`H5P_HOST_MAX_BOOK_BYTES` sets the maximum size of one saved book in bytes
(default `524288000`, **500 MiB**, positive whole bytes). It counts the
uncompressed stored `h5p.json`, `content.json` and all local media and
attachments, including files kept for encrypted exams or outdated packages.
Shared libraries, runtime assets and remote media URLs are excluded; this is
not a limit on the compressed `.h5p` export. Local media may occupy at most
`floor(0.96 * H5P_HOST_MAX_BOOK_BYTES)` (**480 MiB** by default), reserving
4% for parameters and metadata. Exactly the limit is allowed. Both limits
are checked on the final staged files inside every content transaction,
before publication: an excess answers `413 book-media-too-large` or
`413 book-too-large`, with a message naming the applicable total limit, and
leaves the previous book and revision intact. This is independent of
`X-Max-Delta-Bytes` and the tenant's temporary-storage allowance.

The edit model includes optional `uploadLimits: { maxBookBytes,
maxMediaBytes, maxFileBytes }`, with `maxFileBytes` taken from
`EDITOR_MAX_UPLOAD_BYTES`. The editor refuses an oversized single media file
locally before making any request. Before sending an admitted media Blob
(including drag/drop and edited images), the editor calls
`POST /api/v1/content/:id/check-media-size`, where
`:id` is a stored id or `new`. Its JSON body is the flat save body
`{ library, params, metadata }` plus `incomingBytes`, a non-negative whole
byte count for the candidate file and this form's other pending uploads.
The read-only endpoint measures local media referenced by the **current
unsaved form**, including nested content, original images and all files
retained for a stored exam (even those its manifest does not name);
paths from the exam manifest or disk listing are always local. Present local
files in directories with dots in their names count too, even when their path
resembles a legacy external video URL (`assets.v1/audio.mp3`). Removed files
and uploads belonging to other books do not count. Missing files, including
temporary uploads that expire during the check, contribute no bytes: this
lets the author replace them one at a time without first removing every
broken reference.
A save still refuses missing media with `422 media-missing` (or
`exam-media-missing` for the exam manifest) and publishes no changes. Repeated
references to one stored or temporary file count once; a pasted reference to
the book's own file counts for each copy H5P will store. A pasted reference to
another book counts for nothing, and that book's file is not opened: this
route is not told what the caller may read, and the size would answer whether
the file exists and how large it is. The save applies the limits to what it
actually copied. An invalid path is refused with `400 Invalid media path.`
It returns `{ maxBookBytes,
maxMediaBytes, mediaBytes }` or the same `413 book-media-too-large` error.
The widget displays the refusal before sending media bytes. A failed,
timed-out or malformed check (including an HTML login page returned with
status `200`) refuses the upload and can be retried. Pending uploads in
one form reserve bytes until their widgets apply the result. Replacing a
file may require removing its old reference first near the limit, since the
preflight conservatively counts the current form plus the new file. Other
tabs and API callers still meet the authoritative save-time check.

`EDITOR_MAX_UPLOAD_BYTES` remains a separate per-file/`.h5p` transport limit
(default 256 MiB). h5p-server's package validation additionally caps the
total uncompressed archive entries, including bundled libraries, at
`H5P_HOST_MAX_BOOK_BYTES`; it can refuse an import before the final book
check. Configure the embedder's proxy body limits for the intended uploads.
The media preflight route and edit-model fields are additive and do not
change the embedding contract version.

Temporary files expire `H5P_HOST_TEMP_FILE_LIFETIME_MS` (default 2 h) after
their last write; a janitor looks for them every
`H5P_HOST_TEMP_SWEEP_INTERVAL_MS` (default 15 min), and `0` in either turns
it off. The lifetime must be at least
`H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS` while the janitor runs, or the host
does not start (see "Publication snapshot").

Temporary uploads expire even while an editor tab is open. A save that loses
a referenced local media file (expiry or a copy failure) answers 422 with
`media-missing` and publishes no changes. Re-upload the file and retry; media
already present in saved content can be reused after its temporary copy expires.

Content listings take the shared content lock, so a save cannot temporarily
remove an item from the list. Export through
`GET /api/v1/content/:id/download`; the vendor `/h5p/download/:id` route is
disabled because it cannot build a consistent snapshot under that lock.

## Deployment notes

Run one host process per data directory. On a stand that publishes books to
a catalogue the systemd unit takes the instance lock itself —
`ExecStart=/usr/bin/flock -n /run/h5p-editor-host/instance.lock <command>` —
so a second instance does not start and the operator's maintenance wrapper
can prove the service stopped by taking the same lock. Set
`H5P_HOST_INSTANCE_LOCK` to that file for `npm run provision:libraries` as
well: it then takes the lock for its whole run and refuses while the host
holds it (libraries change only with the host stopped). The host keeps no
user lock files of its own; there is nothing of that kind to clean up at
start. Its export temp files live in `<H5P_HOST_UPLOAD_TMP_DIR>/exports`
(by default inside the data directory), never in the shared OS temp
directory, so an upload staging directory must not be shared between
instances either.

The host is not intended to be exposed directly to the internet. Put it behind
an authenticated reverse proxy (Shelf), and give the proxy its own request-body
limit: the Content-Length guard cannot measure a chunked upload that sends no
length.

A deployment needs more than `build/`: `web/` and `assets/` are served to the
browser, and `COPYING`, `docs/CKEDITOR_SOURCE.md`, `docs/VMB_PERMISSIONS.md`
and `sources/` supply the license text, build inputs and permission record
linked from `/licenses`. Those routes answer 404 with an explanation when a
file is missing, so a stripped-down image shows up as a broken obligation
rather than a stack trace.

The content lock holds between processes as well as inside one, so a second
host started on the same data volume — a rolling restart whose old process has
not exited, a stray unit, an operator's script — waits its turn rather than
publishing over a save in flight. A failed publication is recovered under that
lock before the next content read or mutation, including when the process that
failed was a different one. If recovery still fails, queued work is refused
until it can succeed. User-supplied files have a sandbox CSP, including partial responses;
HTML and other documents are downloads, and the temporary upload API rejects
HTML and scripts. SVG can still be used as an image.

### Migrating stored books to the book root

Content stored on the stock `H5P.InteractiveBook` before the book root rule
keeps that root (see "the host creates books only" above). `npm run
migrate:root-to-vmb` (`scripts/migrate-root-to-vmb.mjs`, the work in
`src/root-migration.ts`) moves such books to `VMB.InteractiveBook` in place,
the way Shelf converts a stock package it imports:

- `h5p.json`: `mainLibrary` becomes `VMB.InteractiveBook`; the
  `preloadedDependencies` entries of both pairs (`H5P.InteractiveBook`,
  `H5P.Column`, `VMB.InteractiveBook`, `VMB.Column`, any version) give way
  to one entry of the newest installed `VMB.InteractiveBook` and one of the
  newest installed `VMB.Column` that book's chapter field (`chapters`)
  accepts; every other field and entry stays;
- `content.json`: every chapter on `H5P.Column` or another `VMB.Column`
  (named `Name 1.2` or `Name-1.2`) moves to that column; nested content is left as it is (a content type the
  column does not accept shows up as the editor's upgrade dialog when the
  book is opened).

A book is a candidate when its `h5p.json` names `H5P.InteractiveBook`, so a
converted book is never touched again: a second run finds nothing to do.
Without that pair installed the command stops before anything is written,
its backup directory included.

**Shelf's preview copies.** The host cannot tell a catalogue preview copy
from a book: Shelf keeps their ids in its own data
(`<Shelf tenants>/<tenant>/preview-slots.json`). With
`--shelf-tenants-dir <dir>` the command reads them and leaves those copies
as published (`skipped-preview` in the journal; Shelf replaces a copy when
the published file changes); a journal it cannot read, or that is not of
the shape Shelf writes, stops the run before any book. `--apply` requires
either that or `--include-previews`, which converts them like any book.

**Safety.**

- A dry run is the default: it lists the books it would convert and writes
  nothing. Writing needs `--apply` and a new `--backup-dir`, into which the
  two files of each book are copied, as they were, and synced to the disk
  before it is changed (`<backup-dir>/<tenant>/<id>/`), and where the run
  keeps its journal, `migration.log`, created (with the directory's own
  entry synced) before the first book and written line by line as it
  goes.
- Each book is written under the host's exclusive content lock of its
  tenant — the cross-process lock the host's own writers take — so a running
  host waits for it (and the command waits for the host, up to
  `H5P_HOST_MUTATION_WAIT_MS`; a book still locked then is journalled as
  `content-locked` and left as it was). `content.json` is written first,
  then `h5p.json`, each through a temporary file renamed over the old one; a
  crash in between leaves the stock root in `h5p.json`, so the next run
  converts the book again — after an interrupted `--apply`, run it again
  before anyone edits (such a book has `VMB.Column` chapters under the stock
  root until then). The books of a tenant are listed under its shared
  content lock too, so a save the host is publishing right then is not
  missed (a tenant still locked after the wait: `content-locked` with
  `content=-`). A malformed lock setting (`H5P_HOST_MUTATION_WAIT_MS`,
  `H5P_HOST_OPERATION_RETENTION_MS`, `H5P_HOST_LOCK_*`) stops the run before
  anything is created. It is not a journalled host transaction: no
  operation is recorded, and Shelf accounts no usage for it. The content's
  `revision` changes, so an editor that had the book open is refused its
  next save as changed elsewhere: run it when no one edits, best with Shelf
  stopped or in a maintenance window. The host itself may run.
- It must run as the user that owns the host's data (its service user):
  the files it writes and the lock files it creates belong to the user
  running it, and the command refuses any other user, root included.
- The journal (stdout, failures on stderr, and `migration.log`) names
  tenants and content ids only — no titles, content or paths; nor does the
  command print the data or libraries directory it read
  (`H5P_HOST_DATA_DIR`, `H5P_LIBRARIES_DIR`, or `--data-dir`,
  `--libraries-dir`). A book it cannot read or convert (unparsable JSON, an
  unreadable directory) is journalled as `failed` with a fixed reason and
  the others go on; an `h5p.json` that is not a book's metadata (no object,
  no `mainLibrary`) is such a failure. Exit status: `0` — nothing failed;
  `1` — some books failed, or a journal line could not be appended during
  the run; `2` — nothing was done (usage, no pair installed, an unreadable
  preview journal, a malformed lock setting, the wrong user, a backup
  directory or journal file that cannot be created and synced).

**On a server**, in the host's checkout, after `npm run build`, as its
service user and with its environment (the unit's `EnvironmentFile`):

```bash
# 1. dry run: which books, and the target pair
npm run migrate:root-to-vmb -- --shelf-tenants-dir <Shelf data>/tenants
# 2. a backup of the data directory as usual (the command also keeps copies)
# 3. apply
npm run migrate:root-to-vmb -- --shelf-tenants-dir <Shelf data>/tenants \
  --apply --backup-dir <new directory, e.g. /var/backups/root-migration-2026-12-04>
# 4. check: open a converted book in the editor (no upgrade dialog, or one
#    naming only nested content types), save it, and play it
```

A book is restored from the copies by putting both files back under the
same lock-free conditions as any manual repair: with the host stopped.

## Licenses page

The exact CKEditor build source, dependency commits and verified rebuild
commands are in [CKEDITOR_SOURCE.md](CKEDITOR_SOURCE.md). The custom build
inputs are preserved in `sources/ckeditor5/`. `npm run verify:ckeditor` checks
their hashes and all 73 shipped runtime files against the pinned upstream
snapshot; the normal test suite includes this check.

`GET <prefix>/licenses` serves `THIRD-PARTY-NOTICES.md` as an HTML page (the
Markdown source with `?format=md`), linked from the editor page. It describes
the browser components and their source locations, including the exact
CKEditor build inputs — the CKEditor 5 bundle in particular is minified object
code under the GPL, so that pointer is an obligation, not a courtesy. When
upgrading the H5P runtime or CKEditor, update the versions there;
`test/licenses.test.js` checks that the notices match the bundled CKEditor
version, the pinned H5P core version and the installed h5p-server.

The page also links to the restored jQuery/Sizzle, Hub client dependency,
image cropper and Zebra Datepicker notices served with the runtime assets.
Zebra Datepicker 1.9.11 uses LGPLv3; the notice names its versioned archive
with the unminified source. Keep those license sidecars when packaging the
runtime. The VMB permission record is available at
`GET <prefix>/docs/VMB_PERMISSIONS.md`.
