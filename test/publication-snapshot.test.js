const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const path = require('node:path');

const PackageExporter =
  require('@lumieducation/h5p-server/build/src/PackageExporter').default;
const {
  transactionalContentStorage,
  contentRevision,
  withContentLock
} = require('../build/src/content-transactions');
const { sweepExportFiles } = require('../build/src/export-files');
const {
  startTemporaryFileJanitor,
  sweepExpired
} = require('../build/src/temp-storage');
const { exportDirectoryOf } = require('../build/src/export-files');
const {
  exportSizeBound,
  exporterVersionsLine,
  sourceSnapshot,
  versionIn
} = require('../build/src/publication-snapshot');

// The zip reader under h5p-server, resolved from its tree like the host does.
const h5pServer = path.dirname(
  require.resolve('@lumieducation/h5p-server/package.json')
);
const yauzl = require(
  path.dirname(
    require.resolve('yauzl-promise/package.json', { paths: [h5pServer] })
  )
);

const { readPackage, tmpDir, withEnv } = require('./helpers');
const pino = require('pino');
const {
  CORE,
  auth,
  multipart,
  rawGet,
  rawSend,
  send,
  withHost
} = require('./host');

const BOOK_ID = '0f4ad7b0-6f43-4a4e-9a49-2b1c4dbe0c6a';

/**
 * A tenant whose export is h5p-server's own PackageExporter over the real
 * content storage and a library directory of the test's: the snapshot token
 * has to cover exactly the files that exporter packs, so the test exports the
 * way production does. Content 1 is a book with one image on `H5P.Column
 * 1.18`, which depends on `H5P.Text 1.1`; `H5P.Unused 1.0` is installed but
 * not part of the book. `install` adds a library (`extra`: more fields of its
 * `library.json` as h5p-server's storage answers them, e.g. its editor
 * dependencies).
 */
function publishingTenant(t) {
  const root = tmpDir(t, 'host-publication-');
  const content = path.join(root, 'dev1', 'content');
  const libraries = path.join(root, 'libraries');
  const book = path.join(content, '1');
  fs.mkdirSync(path.join(book, 'images'), { recursive: true });
  fs.writeFileSync(
    path.join(book, 'h5p.json'),
    JSON.stringify({
      title: 'Book',
      mainLibrary: 'H5P.Column',
      language: 'und',
      authorComments: `@id=${BOOK_ID};`,
      preloadedDependencies: [
        { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 }
      ]
    })
  );
  fs.writeFileSync(
    path.join(book, 'content.json'),
    JSON.stringify({ content: [{ text: 'hello' }] })
  );
  fs.writeFileSync(path.join(book, 'images', 'a.png'), 'png-1');
  const library = (name, major, minor, dependencies = [], extra = {}) => {
    const directory = path.join(libraries, `${name}-${major}.${minor}`);
    fs.mkdirSync(path.join(directory, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'library.json'),
      JSON.stringify({
        machineName: name,
        majorVersion: major,
        minorVersion: minor
      })
    );
    fs.writeFileSync(path.join(directory, 'scripts', 'main.js'), `// ${name}`);
    return {
      machineName: name,
      majorVersion: major,
      minorVersion: minor,
      patchVersion: 0,
      preloadedDependencies: dependencies,
      ...extra
    };
  };
  const installed = [
    library('H5P.Column', 1, 18, [
      { machineName: 'H5P.Text', majorVersion: 1, minorVersion: 1 }
    ]),
    library('H5P.Text', 1, 1),
    library('H5P.Unused', 1, 0)
  ];
  const directoryOf = (name) =>
    path.join(
      libraries,
      `${name.machineName}-${name.majorVersion}.${name.minorVersion}`
    );
  const filesOf = (directory, prefix = '') =>
    fs
      .readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) =>
        entry.isDirectory()
          ? filesOf(path.join(directory, entry.name), `${prefix}${entry.name}/`)
          : [`${prefix}${entry.name}`]
      );
  const semantics = {};
  const libraryManager = {
    libraryStorage: {
      async getLibrary(name) {
        const found = installed.find(
          (item) =>
            item.machineName === name.machineName &&
            item.majorVersion === Number(name.majorVersion) &&
            item.minorVersion === Number(name.minorVersion)
        );
        if (!found) throw new Error('library not installed');
        return found;
      }
    },
    // Semantics per machine name; a test sets `semantics` to give the main
    // library a field the content file scanner follows.
    getSemantics: async (name) => semantics[name.machineName] ?? [],
    async listInstalledLibraries() {
      const listed = {};
      installed.forEach((item) => {
        if (!fs.existsSync(directoryOf(item))) return;
        (listed[item.machineName] ??= []).push(item);
      });
      return listed;
    },
    listFiles: async (name) => filesOf(directoryOf(name)),
    getFileStream: async (name, file) =>
      fs.createReadStream(path.join(directoryOf(name), file))
  };
  const contentStorage = transactionalContentStorage(content);
  const exporter = new PackageExporter(libraryManager, contentStorage, {});
  const exported = [];
  const h5pEditor = {
    contentStorage,
    libraryManager,
    async getContent(id) {
      if (!fs.existsSync(path.join(content, String(id), 'content.json'))) {
        throw Object.assign(new Error('content-file-missing'), {
          httpStatusCode: 404
        });
      }
      // As h5p-server's own: the stored JSON through its storage, whose
      // JSON.parse throws on a file it cannot parse.
      const h5p = await contentStorage.getMetadata(String(id));
      const main = (h5p.preloadedDependencies || []).find(
        (dependency) => dependency.machineName === h5p.mainLibrary
      );
      return {
        h5p,
        library: main
          ? `${main.machineName}-${main.majorVersion}.${main.minorVersion}`
          : undefined,
        params: { params: await contentStorage.getParameters(String(id)) }
      };
    },
    async exportContent(id, stream, user) {
      exported.push(id);
      return exporter.createPackage(id, stream, user);
    },
    // An editor save as the host's save route drives it: inside the
    // transaction the storage writes to the transaction's own copy. Like
    // h5p-server's, it writes the main library and its dependencies.
    async saveOrUpdateContentReturnMetaData(id, params, metadata, _main, user) {
      const stored = {
        ...metadata,
        mainLibrary: 'H5P.Column',
        preloadedDependencies: [
          { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 }
        ]
      };
      return {
        id: String(await contentStorage.addContent(stored, params, user, id)),
        metadata: stored
      };
    }
  };
  return {
    content,
    book,
    libraries,
    semantics,
    install: (...args) => installed.push(library(...args)),
    exported,
    exporter,
    h5pEditor,
    tenant: {
      rootPath: path.join(root, 'dev1'),
      context: {
        language_code: 'en',
        paths: { content, tmp: path.join(root, 'dev1', 'tmp') },
        h5pEditor
      }
    }
  };
}

const json = (response) => JSON.parse(response.body);

/** The export files a host (`withHost`'s `tenants`) has left behind. */
const leftovers = (tenants) => {
  const directory = path.join(tenants.uploadStagingDirectory, 'exports');
  return fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((name) => name.startsWith('h5p-'))
    : [];
};

/**
 * Asserts that no export file is left, once the host has finished: a route
 * removes its file after the answer has gone out.
 */
async function noLeftovers(tenants) {
  for (let round = 0; round < 100 && leftovers(tenants).length; round++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(leftovers(tenants), []);
}

/** Entry names, inflated bytes and `content/content.json` size of a ZIP. */
async function zipStats(file) {
  const zip = await yauzl.open(file);
  try {
    const entries = (await zip.readEntries()).filter(
      (entry) => !entry.fileName.endsWith('/')
    );
    return {
      names: entries.map((entry) => entry.fileName).sort(),
      inflatedBytes: entries.reduce(
        (sum, entry) => sum + entry.uncompressedSize,
        0
      ),
      contentJsonBytes: entries.find(
        (entry) => entry.fileName === 'content/content.json'
      ).uncompressedSize
    };
  } finally {
    await zip.close();
  }
}

/** The preflight's answer (asserted 200). */
async function preflightOf(port, headers = {}) {
  const response = await rawGet(
    port,
    `${CORE}/api/v1/content/1/publication-preflight`,
    { ...auth, ...headers }
  );
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body);
}

/** A pinned download of content 1 at its current state. */
async function pinnedDownload(port, setup, headers = {}) {
  const { revision, sourceSnapshotToken } = await preflightOf(port);
  return getBytes(port, `${CORE}/api/v1/content/1/download`, {
    ...auth,
    connection: 'close',
    'if-match': revision,
    'x-source-snapshot-token': sourceSnapshotToken,
    ...headers
  });
}

/** Retries `attempt` (an answer's status) until it is `status`. */
async function eventually(attempt, status = 200) {
  let last;
  for (let round = 0; round < 100; round++) {
    last = await attempt();
    if (last === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return last;
}

/** A GET that keeps the body's bytes (the shared helper decodes text). */
function getBytes(port, requestPath, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { port, host: '127.0.0.1', path: requestPath, headers },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks)
          })
        );
      }
    );
    request.on('error', reject);
  });
}

/** How long a test waits for a step that should take milliseconds. */
const WATCHDOG_MS = 10000;

/**
 * `promise`, or a failure with `message` once `ms` have passed. A wait whose
 * step never comes — a mocked phase the request did not reach, an answer the
 * host no longer gives — then fails its test instead of stalling the whole
 * run: `node --test` waits for a pending test for as long as it is given.
 */
function within(promise, message, ms = WATCHDOG_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

/**
 * A GET the test can abandon: `reply` is the answer as `rawGet` gives it and
 * `request` the request behind it. A test that parks the host in a mocked
 * step destroys it whatever became of its assertions, so no connection is
 * left waiting for an answer that step withholds.
 */
function openGet(port, requestPath, headers) {
  const request = http.get({
    port,
    host: '127.0.0.1',
    path: requestPath,
    headers
  });
  const reply = new Promise((resolve, reject) => {
    request.on('error', reject);
    request.on('response', (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('error', reject);
      response.on('end', () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body
        })
      );
    });
  });
  // A test that stopped waiting (a failed assertion, a destroyed request)
  // leaves the rejection that follows to nobody.
  reply.catch(() => undefined);
  return { request, reply };
}

/**
 * The general purpose flags and the raw name bytes of every entry of a ZIP,
 * from its central directory and from the local header each record points
 * to. Read by hand: a ZIP reader decodes a name by its flag and shows
 * neither the flag of the local header nor the bytes. The classic layout
 * only (no ZIP64): the packages of these tests are small.
 */
function zipNameHeaders(bytes) {
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  assert.ok(end >= 0, 'the end of the central directory');
  const entries = [];
  let record = bytes.readUInt32LE(end + 16);
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index++) {
    assert.equal(bytes.readUInt32LE(record), 0x02014b50);
    const nameLength = bytes.readUInt16LE(record + 28);
    const local = bytes.readUInt32LE(record + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    entries.push({
      flags: bytes.readUInt16LE(record + 8),
      name: bytes.subarray(record + 46, record + 46 + nameLength),
      localFlags: bytes.readUInt16LE(local + 6),
      localName: bytes.subarray(
        local + 30,
        local + 30 + bytes.readUInt16LE(local + 26)
      )
    });
    record +=
      46 +
      nameLength +
      bytes.readUInt16LE(record + 30) +
      bytes.readUInt16LE(record + 32);
  }
  return entries;
}

test('the preflight answers the snapshot, fingerprint and size bound of the export it would send, without building it', async (t) => {
  const setup = publishingTenant(t);
  const revision = await contentRevision(setup.content, '1');
  await withHost(
    async (port, tenants) => {
      const ready = json(await rawGet(port, '/ready'));
      assert.deepEqual(ready.publication, {
        snapshotPolicyVersion: 2,
        fingerprintPolicyVersion: 2,
        archiveReadPolicyVersion: 1,
        exportTimeoutMs: 300000
      });
      const response = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        { ...auth, 'if-match': revision }
      );
      assert.equal(response.status, 200, response.body);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      const preflight = json(response);
      assert.equal(preflight.contentId, '1');
      assert.equal(preflight.revision, revision);
      assert.equal(preflight.bookId, BOOK_ID);
      assert.match(preflight.sourceSnapshotToken, /^sst2:[0-9a-f]{64}$/);
      assert.equal(preflight.snapshotPolicyVersion, 2);
      assert.match(preflight.libraryManifestHash, /^[0-9a-f]{64}$/);
      assert.match(preflight.sourceArchiveFingerprint, /^fp2:[0-9a-f]{64}$/);
      assert.equal(preflight.fingerprintPolicyVersion, 2);
      assert.equal(preflight.fingerprintStable, true);
      assert.equal(preflight.rootVmbExam, false);
      assert.deepEqual(preflight.archiveReadPolicy, {
        version: 1,
        exceededLimits: []
      });
      assert.equal(preflight.packageBytes, undefined);
      // Nothing was exported or written.
      assert.equal(setup.exported.length, 0);
      await noLeftovers(tenants);

      // The download pinned to that snapshot is the package the preflight
      // described: the same fingerprint, entries and sizes, within the bound.
      const pinned = await getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close',
        'if-match': revision,
        'x-source-snapshot-token': preflight.sourceSnapshotToken
      });
      assert.equal(pinned.status, 200);
      assert.equal(
        pinned.headers['x-source-snapshot-token'],
        preflight.sourceSnapshotToken
      );
      assert.equal(pinned.headers['x-content-revision'], revision);
      assert.ok(pinned.body.length <= preflight.exportSizeBound);
      const copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
      fs.writeFileSync(copy, pinned.body);
      assert.equal(
        (await readPackage(copy)).fingerprint,
        preflight.sourceArchiveFingerprint
      );
      const stats = await zipStats(copy);
      assert.equal(stats.names.length, preflight.entryCount);
      assert.equal(stats.inflatedBytes, preflight.inflatedBytes);
      assert.equal(stats.contentJsonBytes, preflight.contentJsonBytes);
      // The token covers exactly the files the exporter packed: no file of
      // the package is outside it, and it names none the package lacks.
      const snapshot = await sourceSnapshot(
        setup.h5pEditor,
        setup.content,
        '1'
      );
      assert.deepEqual(stats.names, snapshot.paths);
      assert.ok(
        snapshot.paths.includes('H5P.Text-1.1/scripts/main.js') &&
          !snapshot.paths.some((name) => name.startsWith('H5P.Unused-')),
        snapshot.paths.join(', ')
      );

      // The same state answers the same token; the plain download is as before.
      const again = json(
        await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        )
      );
      assert.equal(again.sourceSnapshotToken, preflight.sourceSnapshotToken);
      const plain = await getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close'
      });
      assert.equal(plain.status, 200);
      assert.equal(plain.headers['x-source-snapshot-token'], undefined);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test("the preflight's fingerprint is the real export's, also for stored JSON the exporter re-serializes", async (t) => {
  const setup = publishingTenant(t);
  // An h5p.json the export rewrites: a key named twice (the export keeps the
  // last), numbers JSON.stringify writes otherwise, escapes it resolves,
  // pretty printing, a catalogue export's service entry in `changes`, and
  // characters outside ASCII. And content files in nested folders, with
  // names outside ASCII.
  fs.writeFileSync(
    path.join(setup.book, 'h5p.json'),
    `{
  "title": "Bo\\u006fk \u00e9\u2028",
  "title": "Book \u00e9",
  "mainLibrary": "H5P.Column",
  "language": "und",
  "authorComments": "@id=${BOOK_ID};",
  "extra": { "ratio": 1.0, "big": 1e5, "tiny": -0.0, "slash": "a\\/b" },
  "changes": [
    { "date": "14-11-26 10:00:00", "author": "Catalogue export", "log": "@version=1.4.2;" }
  ],
  "preloadedDependencies": [
    { "machineName": "H5P.Column", "majorVersion": 1, "minorVersion": 18 }
  ]
}`
  );
  fs.mkdirSync(path.join(setup.book, 'images', 'deep', 'er'), {
    recursive: true
  });
  fs.writeFileSync(
    path.join(setup.book, 'images', 'deep', 'er', 'b\u00e4r.png'),
    crypto.randomBytes(64)
  );
  fs.writeFileSync(path.join(setup.book, 'images', 'empty.txt'), '');
  await withHost(
    async (port) => {
      const preflight = await preflightOf(port);
      const pinned = await pinnedDownload(port, setup);
      assert.equal(pinned.status, 200);
      const copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
      fs.writeFileSync(copy, pinned.body);
      assert.equal(
        (await readPackage(copy)).fingerprint,
        preflight.sourceArchiveFingerprint
      );
      const stats = await zipStats(copy);
      assert.equal(stats.inflatedBytes, preflight.inflatedBytes);
      assert.equal(stats.names.length, preflight.entryCount);
      assert.ok(pinned.body.length <= preflight.exportSizeBound);
      assert.ok(
        stats.names.includes('content/images/deep/er/b\u00e4r.png'),
        stats.names.join(', ')
      );
    },
    { tenant: setup.tenant }
  );
});

test('a pinned export refuses a media or library change the revision does not see', async (t) => {
  const setup = publishingTenant(t);
  const revision = await contentRevision(setup.content, '1');
  await withHost(
    async (port, tenants) => {
      const preflight = async () =>
        json(
          await rawGet(
            port,
            `${CORE}/api/v1/content/1/publication-preflight`,
            auth
          )
        );
      const pinnedDownload = (token, extra = {}) =>
        rawGet(port, `${CORE}/api/v1/content/1/download`, {
          ...auth,
          connection: 'close',
          'if-match': revision,
          'x-source-snapshot-token': token,
          ...extra
        });
      const first = await preflight();
      const exportsBefore = setup.exported.length;

      // A media file replaced under the same parameters: the revision holds,
      // the snapshot does not.
      fs.writeFileSync(path.join(setup.book, 'images', 'a.png'), 'png-2');
      assert.equal(await contentRevision(setup.content, '1'), revision);
      const media = await pinnedDownload(first.sourceSnapshotToken);
      assert.equal(media.status, 412, media.body);
      assert.equal(json(media).code, 'SourceSnapshotMismatch');
      const second = await preflight();
      assert.notEqual(second.sourceSnapshotToken, first.sourceSnapshotToken);
      // The image is part of the base: another fingerprint.
      assert.notEqual(
        second.sourceArchiveFingerprint,
        first.sourceArchiveFingerprint
      );

      // A library the book uses (a dependency of its main library) changed
      // bytes under the same version.
      fs.writeFileSync(
        path.join(setup.libraries, 'H5P.Text-1.1', 'scripts', 'main.js'),
        '// patched'
      );
      const library = await pinnedDownload(second.sourceSnapshotToken);
      assert.equal(library.status, 412, library.body);
      assert.equal(json(library).code, 'SourceSnapshotMismatch');
      const third = await preflight();
      assert.notEqual(third.libraryManifestHash, second.libraryManifestHash);

      // A library the book does not use changes nothing.
      fs.writeFileSync(
        path.join(setup.libraries, 'H5P.Unused-1.0', 'scripts', 'main.js'),
        '// other'
      );
      assert.equal(
        (await preflight()).sourceSnapshotToken,
        third.sourceSnapshotToken
      );
      // Neither refusal nor any preflight exported anything.
      assert.equal(setup.exported.length, exportsBefore);

      // The pin needs If-Match too, and a well-formed token.
      const noRevision = await rawGet(
        port,
        `${CORE}/api/v1/content/1/download`,
        { ...auth, 'x-source-snapshot-token': third.sourceSnapshotToken }
      );
      assert.equal(noRevision.status, 428, noRevision.body);
      assert.equal(json(noRevision).code, 'publication-precondition-required');
      for (const token of [
        '',
        'sst1:abc',
        // A token of the earlier policy, which did not cover the exporter.
        `sst1:${'0'.repeat(64)}`,
        third.sourceSnapshotToken.toUpperCase()
      ]) {
        const malformed = await pinnedDownload(token);
        assert.equal(malformed.status, 400, `${token}: ${malformed.body}`);
        assert.equal(json(malformed).code, 'invalid-snapshot-token');
      }
      // A stale revision is the revision's 412, as on any download.
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        JSON.stringify({ content: [{ text: 'edited' }] })
      );
      const stale = await pinnedDownload(third.sourceSnapshotToken);
      assert.equal(stale.status, 412);
      assert.equal(json(stale).code, 'ContentRevisionMismatch');
      const stalePreflight = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        { ...auth, 'if-match': revision }
      );
      assert.equal(stalePreflight.status, 412);
      assert.equal(json(stalePreflight).code, 'ContentRevisionMismatch');
    },
    { tenant: setup.tenant }
  );
});

test('the content JSON is given only for the pinned snapshot over an unchanged base', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port, tenants) => {
      const published = json(
        await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        )
      );
      // The author edits only the parameters: same base, new snapshot.
      const edited = JSON.stringify({ content: [{ text: 'edited' }] });
      fs.writeFileSync(path.join(setup.book, 'content.json'), edited);
      const preflight = json(
        await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        )
      );
      assert.equal(
        preflight.sourceArchiveFingerprint,
        published.sourceArchiveFingerprint
      );
      const contentJson = (headers) =>
        getBytes(port, `${CORE}/api/v1/content/1/content-json`, {
          ...auth,
          'if-match': preflight.revision,
          'x-source-snapshot-token': preflight.sourceSnapshotToken,
          'x-expected-archive-fingerprint': published.sourceArchiveFingerprint,
          ...headers
        });
      const answer = await contentJson({});
      assert.equal(answer.status, 200, answer.body.toString());
      assert.match(answer.headers['content-type'], /^application\/json/);
      assert.equal(answer.headers['cache-control'], 'private, no-store');
      assert.equal(
        answer.headers['x-source-snapshot-token'],
        preflight.sourceSnapshotToken
      );
      assert.equal(answer.headers['x-content-revision'], preflight.revision);
      assert.equal(
        answer.headers['x-source-archive-fingerprint'],
        published.sourceArchiveFingerprint
      );
      // What the export writes: h5p-server serializes the stored parameters.
      assert.equal(answer.body.toString(), edited);
      assert.equal(answer.body.length, preflight.contentJsonBytes);

      // Every precondition is required.
      for (const missing of [
        'if-match',
        'x-source-snapshot-token',
        'x-expected-archive-fingerprint'
      ]) {
        const headers = {
          ...auth,
          'if-match': preflight.revision,
          'x-source-snapshot-token': preflight.sourceSnapshotToken,
          'x-expected-archive-fingerprint': published.sourceArchiveFingerprint
        };
        delete headers[missing];
        const refused = await rawGet(
          port,
          `${CORE}/api/v1/content/1/content-json`,
          headers
        );
        assert.equal(refused.status, 428, `${missing}: ${refused.body}`);
        assert.equal(json(refused).code, 'publication-precondition-required');
      }
      const malformed = await contentJson({
        'x-expected-archive-fingerprint': 'fp2:xyz'
      });
      assert.equal(malformed.status, 400);
      assert.equal(
        JSON.parse(malformed.body).code,
        'invalid-archive-fingerprint'
      );

      // A base that differs from the one expected: publish the whole package.
      const otherBase = await contentJson({
        'x-expected-archive-fingerprint': `fp2:${'0'.repeat(64)}`
      });
      assert.equal(otherBase.status, 409);
      assert.equal(JSON.parse(otherBase.body).code, 'archive-changed');

      // A changed snapshot since the preflight.
      fs.writeFileSync(path.join(setup.book, 'images', 'b.png'), 'new');
      const moved = await contentJson({});
      assert.equal(moved.status, 412);
      assert.equal(JSON.parse(moved.body).code, 'SourceSnapshotMismatch');
      // A content the tenant does not hold, with every precondition sent.
      const unknown = await rawGet(
        port,
        `${CORE}/api/v1/content/404/content-json`,
        {
          ...auth,
          'if-match': preflight.revision,
          'x-source-snapshot-token': preflight.sourceSnapshotToken,
          'x-expected-archive-fingerprint': published.sourceArchiveFingerprint
        }
      );
      assert.equal(unknown.status, 404, unknown.body);
      assert.equal(json(unknown).code, 'content-not-found');
      // No package was built for any of these.
      assert.equal(setup.exported.length, 0);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a base fingerprint of another policy is refused as malformed, before anything is built', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port, tenants) => {
      const state = await preflightOf(port);
      const digest = state.sourceArchiveFingerprint.slice('fp2:'.length);
      const contentJson = (base) =>
        rawGet(port, `${CORE}/api/v1/content/1/content-json`, {
          ...auth,
          'if-match': state.revision,
          'x-source-snapshot-token': state.sourceSnapshotToken,
          'x-expected-archive-fingerprint': base
        });
      // What a catalogue still holds for a book published under policy 1 is
      // well formed there, whatever its digest. An embedder does not send
      // such a base (docs/USAGE.md, "Publication snapshot"); one that does
      // is told so, not `409 archive-changed`.
      for (const base of [
        `fp1:${digest}`,
        `fp1:${'0'.repeat(64)}`,
        `fp3:${digest}`
      ]) {
        const refused = await contentJson(base);
        assert.equal(refused.status, 400, `${base}: ${refused.body}`);
        assert.equal(json(refused).code, 'invalid-archive-fingerprint');
      }
      assert.equal(setup.exported.length, 0);
      await noLeftovers(tenants);
      // The policy alone refused them: the same request over this policy's
      // fingerprint is answered.
      const answered = await contentJson(state.sourceArchiveFingerprint);
      assert.equal(answered.status, 200, answered.body);
    },
    { tenant: setup.tenant }
  );
});

/**
 * The content JSON of content 1 at its current state — asked for over the
 * base its preflight names, or over `base` — and beside it the real export
 * of that same snapshot: the pinned download's package, read back. The
 * content JSON is asked for first and must build no package of its own.
 */
async function contentJsonAndExport(t, port, setup, tenants, base) {
  const preflight = await preflightOf(port);
  const pins = {
    ...auth,
    connection: 'close',
    'if-match': preflight.revision,
    'x-source-snapshot-token': preflight.sourceSnapshotToken
  };
  const exportsBefore = setup.exported.length;
  const answer = await getBytes(port, `${CORE}/api/v1/content/1/content-json`, {
    ...pins,
    'x-expected-archive-fingerprint': base ?? preflight.sourceArchiveFingerprint
  });
  assert.equal(setup.exported.length, exportsBefore, 'no package was built');
  assert.deepEqual(leftovers(tenants), []);
  const pinned = await getBytes(
    port,
    `${CORE}/api/v1/content/1/download`,
    pins
  );
  assert.equal(pinned.status, 200, pinned.body.toString());
  assert.equal(setup.exported.length, exportsBefore + 1);
  const copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
  fs.writeFileSync(copy, pinned.body);
  return { preflight, answer, exported: await readPackage(copy) };
}

// The content JSON route builds no package: it answers what the export of
// the pinned snapshot would write as `content/content.json`, derived from the
// stored parameters. The catalogue publishes those bytes over the base it
// holds, so they have to be the real exporter's, byte for byte — held here
// against h5p-server's own PackageExporter for each kind of book.
const contentJsonBooks = {
  'a plain book': { arrange: () => undefined },
  'nested, editor and dynamic libraries': {
    arrange(setup) {
      const text = {
        machineName: 'H5P.Text',
        majorVersion: 1,
        minorVersion: 1
      };
      const editor = {
        machineName: 'H5P.Editor',
        majorVersion: 1,
        minorVersion: 0
      };
      setup.install('H5P.Editor', 1, 0);
      setup.install('H5P.Dynamic', 2, 3, [text]);
      setup.install('H5P.Deep', 1, 2, [], { editorDependencies: [editor] });
      // The scanner follows the list into the nested libraries, and a file
      // field of H5P.Text.
      setup.semantics['H5P.Column'] = [
        {
          name: 'content',
          type: 'list',
          field: { name: 'item', type: 'library' }
        }
      ];
      setup.semantics['H5P.Text'] = [{ name: 'file', type: 'file' }];
      fs.writeFileSync(
        path.join(setup.book, 'h5p.json'),
        JSON.stringify({
          title: 'Book',
          mainLibrary: 'H5P.Column',
          language: 'und',
          authorComments: `@id=${BOOK_ID};`,
          preloadedDependencies: [
            { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 },
            { machineName: 'H5P.Deep', majorVersion: 1, minorVersion: 2 }
          ],
          editorDependencies: [editor],
          dynamicDependencies: [
            { machineName: 'H5P.Dynamic', majorVersion: 2, minorVersion: 3 }
          ]
        })
      );
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        JSON.stringify(
          {
            content: [
              {
                library: 'H5P.Text 1.1',
                params: { file: { path: 'images/a.png', mime: 'image/png' } },
                subContentId: crypto.randomUUID()
              },
              { library: 'H5P.Deep 1.2', params: { nested: [1, 2, 3] } }
            ]
          },
          null,
          2
        )
      );
    },
    check(exported) {
      for (const library of [
        'H5P.Deep-1.2',
        'H5P.Dynamic-2.3',
        'H5P.Editor-1.0'
      ]) {
        assert.ok(
          exported.names.includes(`${library}/library.json`),
          exported.names.join(', ')
        );
      }
    }
  },
  'text and file names outside ASCII, and JSON the exporter re-serializes': {
    arrange(setup) {
      setup.semantics['H5P.Column'] = [{ name: 'image', type: 'image' }];
      const image = 'images/рисунок-სურათი.png';
      fs.writeFileSync(path.join(setup.book, ...image.split('/')), 'png-2');
      // What `JSON.stringify` of the parsed file writes otherwise: a key
      // named twice (the last stays), numbers, escapes it resolves or keeps
      // (an unpaired surrogate stays an escape), pretty printing, U+2028,
      // characters outside the BMP, and an own `__proto__` key.
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        `{
  "text": "first",
  "text": "caf\\u00e9 \u2013 \\u043f\\u0440\\u0438\\u0432\\u0435\\u0442 \u2028 😀 \\ud83d\\ude00",
  "ratio": 1.0, "big": 1e5, "tiny": -0.0, "exp": 1E+2,
  "wide": 12345678901234567890,
  "slash": "a\\/b",
  "lone": "\\ud800",
  "__proto__": { "kept": true },
  "სათაური": "ქართული ტექსტი",
  "image": { "path": "${image}", "mime": "image/png" },
  "content": [ { "text": "<p>\\u00e4 \\t</p>" } ]
}`
      );
    },
    check(exported, setup) {
      assert.ok(
        exported.names.includes('content/images/рисунок-სურათი.png'),
        exported.names.join(', ')
      );
      // The stored bytes are not what goes out: the test would pass on a
      // route that copied the file.
      assert.ok(
        !exported.contentJson.equals(
          fs.readFileSync(path.join(setup.book, 'content.json'))
        )
      );
      assert.equal(
        JSON.parse(exported.contentJson).text.includes('привет'),
        true
      );
    }
  },
  'a path of 255 characters or more that nothing references': {
    arrange(setup) {
      setup.semantics['H5P.Column'] = [{ name: 'image', type: 'image' }];
      const long = `images/${'x'.repeat(250)}.png`;
      fs.writeFileSync(path.join(setup.book, long), 'png');
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        JSON.stringify({ image: { path: 'images/a.png', mime: 'image/png' } })
      );
    },
    check(exported) {
      assert.ok(
        exported.names.includes(`content/images/${'x'.repeat(250)}.png`),
        'exported under its own name'
      );
    }
  }
};
for (const [name, book] of Object.entries(contentJsonBooks)) {
  test(`the content JSON is byte for byte the content.json of the real export: ${name}`, async (t) => {
    const setup = publishingTenant(t);
    book.arrange(setup);
    await withHost(
      async (port, tenants) => {
        const { preflight, answer, exported } = await contentJsonAndExport(
          t,
          port,
          setup,
          tenants
        );
        assert.equal(answer.status, 200, answer.body.toString());
        assert.equal(preflight.fingerprintStable, true);
        assert.ok(
          answer.body.equals(exported.contentJson),
          `the route answered\n${answer.body}\nthe export wrote\n${exported.contentJson}`
        );
        assert.equal(answer.body.length, preflight.contentJsonBytes);
        // And over the base the real package has.
        assert.equal(
          answer.headers['x-source-archive-fingerprint'],
          exported.fingerprint
        );
        book.check?.(exported, setup);
        await noLeftovers(tenants);
      },
      { tenant: setup.tenant }
    );
  });
}

test('where the export renames a referenced path the content JSON follows it: 409 for a renamed file, the same bytes but the random part for a path that is no file', async (t) => {
  const setup = publishingTenant(t);
  setup.semantics['H5P.Column'] = [{ name: 'image', type: 'image' }];
  const long = `images/${'x'.repeat(250)}.png`;
  const renamedPattern = /^images\/x+-[0-9A-Za-z]{8}\.png$/;
  const params = (image) =>
    fs.writeFileSync(
      path.join(setup.book, 'content.json'),
      JSON.stringify({ image: { path: image, mime: 'image/png' }, n: 1.5 })
    );
  await withHost(
    async (port, tenants) => {
      // The base: the long file is part of the book, not referenced yet.
      fs.writeFileSync(path.join(setup.book, long), 'png');
      params('images/a.png');
      const base = await preflightOf(port);
      assert.equal(base.fingerprintStable, true);

      // Referenced: every export gives the file another name, so the
      // package has no fingerprint to hold against a base — the whole
      // package has to be published, whatever base is named.
      params(long);
      const renamed = await contentJsonAndExport(
        t,
        port,
        setup,
        tenants,
        base.sourceArchiveFingerprint
      );
      assert.equal(renamed.preflight.fingerprintStable, false);
      assert.equal(renamed.answer.status, 409, renamed.answer.body.toString());
      assert.equal(json(renamed.answer).code, 'archive-changed');
      const written = JSON.parse(renamed.exported.contentJson).image.path;
      assert.match(written, renamedPattern);
      assert.ok(renamed.exported.names.includes(`content/${written}`));
      assert.notEqual(
        renamed.exported.fingerprint,
        base.sourceArchiveFingerprint
      );

      // The same reference without the file: no file of the package is
      // renamed, so the fingerprint is stable, but the export still writes
      // a new random name into content.json each time. The route answers
      // what one export would write: the real one's bytes but those 8.
      fs.rmSync(path.join(setup.book, long));
      const dangling = await contentJsonAndExport(t, port, setup, tenants);
      assert.equal(dangling.preflight.fingerprintStable, true);
      assert.equal(
        dangling.answer.status,
        200,
        dangling.answer.body.toString()
      );
      assert.equal(
        dangling.answer.headers['x-source-archive-fingerprint'],
        dangling.exported.fingerprint
      );
      const real = dangling.exported.contentJson.toString();
      const answered = dangling.answer.body.toString();
      const realPath = JSON.parse(real).image.path;
      const answeredPath = JSON.parse(answered).image.path;
      assert.match(realPath, renamedPattern);
      assert.match(answeredPath, renamedPattern);
      assert.equal(answeredPath.length, realPath.length);
      assert.equal(answered, real.replace(realPath, answeredPath));
      assert.equal(
        dangling.answer.body.length,
        dangling.preflight.contentJsonBytes
      );
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a content JSON over the catalogue limit is 413, and an h5p.json over 1 MiB is 422 for the preflight and the content JSON alike', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port, tenants) => {
      const contentJson = async () => {
        const [revision, snapshot] = [
          await contentRevision(setup.content, '1'),
          await sourceSnapshot(setup.h5pEditor, setup.content, '1')
        ];
        return rawGet(port, `${CORE}/api/v1/content/1/content-json`, {
          ...auth,
          'if-match': revision,
          'x-source-snapshot-token': snapshot.token,
          'x-expected-archive-fingerprint': base
        });
      };
      // The base does not change with the parameters.
      const base = (await preflightOf(port)).sourceArchiveFingerprint;
      const limit = 20 * 1024 * 1024;
      const padded = (bytes) => {
        const empty = Buffer.byteLength(JSON.stringify({ text: '' }));
        return JSON.stringify({ text: 'x'.repeat(bytes - empty) });
      };
      // Exactly the limit is still answered; one byte more is not.
      fs.writeFileSync(path.join(setup.book, 'content.json'), padded(limit));
      const fits = await contentJson();
      assert.equal(fits.status, 200, fits.body.slice(0, 200));
      assert.equal(Buffer.byteLength(fits.body), limit);
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        padded(limit + 1)
      );
      const large = await contentJson();
      assert.equal(large.status, 413, large.body.slice(0, 200));
      assert.equal(json(large).code, 'content-json-too-large');
      assert.deepEqual(
        (await preflightOf(port)).archiveReadPolicy.exceededLimits,
        ['MaxContentJsonBytes']
      );

      // An h5p.json the catalogue would not read.
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        JSON.stringify({ content: [] })
      );
      const metadata = JSON.parse(
        fs.readFileSync(path.join(setup.book, 'h5p.json'), 'utf8')
      );
      fs.writeFileSync(
        path.join(setup.book, 'h5p.json'),
        JSON.stringify({ ...metadata, title: 'x'.repeat(1024 * 1024) })
      );
      for (const refused of [
        await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        ),
        await contentJson()
      ]) {
        assert.equal(refused.status, 422, refused.body);
        assert.equal(json(refused).code, 'publication-package-invalid');
        assert.match(json(refused).error, /1 MiB/);
      }
      assert.equal(setup.exported.length, 0);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('an export names its files in UTF-8 and flags every entry so, a name outside ASCII included', async (t) => {
  // The catalogue refuses, as ambiguous, a package whose name outside ASCII
  // comes without the UTF-8 flag (general purpose bit 11) or an agreeing
  // Unicode Path extra field. h5p-server's ZIP writer sets the flag on every
  // entry and writes the name's UTF-8 bytes; this pins both, should an
  // upgrade of either change them.
  const UTF8_NAMES = 0x0800;
  const setup = publishingTenant(t);
  // No letter here has a decomposed form a file system could store instead.
  const name = 'images/рисунок-სურათი.png';
  fs.writeFileSync(path.join(setup.book, ...name.split('/')), 'png-2');
  await withHost(
    async (port, tenants) => {
      const plain = await getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close'
      });
      const pinned = await pinnedDownload(port, setup);
      for (const [kind, download] of [
        ['plain', plain],
        ['pinned', pinned]
      ]) {
        assert.equal(download.status, 200, kind);
        const entries = zipNameHeaders(download.body);
        const names = entries.map((entry) => entry.name.toString('utf8'));
        assert.ok(
          names.includes(`content/${name}`),
          `${kind}: ${names.join(', ')}`
        );
        assert.ok(
          names.includes('H5P.Text-1.1/scripts/main.js'),
          `${kind}: ${names.join(', ')}`
        );
        for (const entry of entries) {
          const label = `${kind}: ${entry.name.toString('utf8')}`;
          assert.ok(entry.flags & UTF8_NAMES, label);
          assert.ok(entry.localFlags & UTF8_NAMES, label);
          assert.deepEqual(entry.localName, entry.name, label);
        }
      }
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('publication exports beyond the slots are refused with Retry-After, and an unknown content is 404', async (t) => {
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_SLOTS: '1' });
  const setup = publishingTenant(t);
  const original = setup.h5pEditor.exportContent;
  let unblock;
  const blocked = new Promise((resolve) => {
    unblock = resolve;
  });
  let started;
  const running = new Promise((resolve) => {
    started = resolve;
  });
  await withHost(
    async (port, tenants) => {
      const { revision, sourceSnapshotToken, sourceArchiveFingerprint } =
        await preflightOf(port);
      setup.h5pEditor.exportContent = async (...args) => {
        started();
        await blocked;
        return original(...args);
      };
      const first = getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close',
        'if-match': revision,
        'x-source-snapshot-token': sourceSnapshotToken
      });
      await running;
      // Another tenant finds the process's one slot taken, for a preflight
      // and a content JSON as for an export.
      for (const [route, pins] of [
        ['publication-preflight', {}],
        [
          'content-json',
          {
            'if-match': revision,
            'x-source-snapshot-token': sourceSnapshotToken,
            'x-expected-archive-fingerprint': sourceArchiveFingerprint
          }
        ]
      ]) {
        const busy = await rawGet(port, `${CORE}/api/v1/content/1/${route}`, {
          ...auth,
          ...pins,
          'x-distributor-id': 'dev2'
        });
        assert.equal(busy.status, 503, `${route}: ${busy.body}`);
        assert.equal(json(busy).code, 'editor-staging-busy');
        assert.equal(busy.headers['retry-after'], '30');
        assert.match(json(busy).error, /publication export is running/);
      }
      // A plain download takes no slot.
      setup.h5pEditor.exportContent = original;
      const plain = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close'
      });
      assert.equal(plain.status, 200);
      unblock();
      assert.equal((await first).status, 200);
      // The slot is free again once the download's body is read, and an
      // unknown content takes it and gives it back.
      assert.equal(
        await eventually(
          async () =>
            (
              await rawGet(
                port,
                `${CORE}/api/v1/content/404/publication-preflight`,
                auth
              )
            ).status,
          404
        ),
        404
      );
      await preflightOf(port);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('the snapshot token is a pure function of the stored state', async (t) => {
  const setup = publishingTenant(t);
  const a = await sourceSnapshot(setup.h5pEditor, setup.content, '1');
  const b = await sourceSnapshot(setup.h5pEditor, setup.content, '1');
  assert.deepEqual(a, b);
  // A new file in a folder of the content changes it; the bytes are hashed,
  // not the timestamps.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(setup.book, 'images', 'a.png'), later, later);
  assert.deepEqual(
    await sourceSnapshot(setup.h5pEditor, setup.content, '1'),
    a
  );
  fs.writeFileSync(
    path.join(setup.book, 'images', 'c.png'),
    crypto.randomBytes(8)
  );
  assert.notEqual(
    (await sourceSnapshot(setup.h5pEditor, setup.content, '1')).token,
    a.token
  );
  // The library half alone did not change.
  assert.equal(
    (await sourceSnapshot(setup.h5pEditor, setup.content, '1'))
      .libraryManifestHash,
    a.libraryManifestHash
  );
});

test('a tenant gets one publication export at a time, and none on a short volume', async (t) => {
  const setup = publishingTenant(t);
  const original = setup.h5pEditor.exportContent;
  let unblock;
  const blocked = new Promise((resolve) => {
    unblock = resolve;
  });
  let started;
  const running = new Promise((resolve) => {
    started = resolve;
  });
  await withHost(
    async (port) => {
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      setup.h5pEditor.exportContent = async (...args) => {
        started();
        await blocked;
        return original(...args);
      };
      const first = getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close',
        'if-match': revision,
        'x-source-snapshot-token': sourceSnapshotToken
      });
      await running;
      const sameTenant = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        auth
      );
      assert.equal(sameTenant.status, 503, sameTenant.body);
      assert.equal(json(sameTenant).code, 'editor-staging-busy');
      assert.match(json(sameTenant).error, /of this account/);
      unblock();
      assert.equal((await first).status, 200);
    },
    { tenant: setup.tenant }
  );
  setup.h5pEditor.exportContent = original;
  const exportsBefore = setup.exported.length;
  withEnv(t, {
    H5P_HOST_EXPORT_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER)
  });
  await withHost(
    async (port, tenants) => {
      // The preflight writes nothing and needs no room; the export does.
      const short = await pinnedDownload(port, setup);
      assert.equal(short.status, 503, short.body.toString());
      assert.equal(JSON.parse(short.body).code, 'editor-staging-busy');
      assert.equal(short.headers['retry-after'], '120');
      assert.equal(setup.exported.length, exportsBefore, 'nothing exported');
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a client that leaves while a pinned export is built leaves no file and no slot behind', async (t) => {
  const setup = publishingTenant(t);
  const revision = await contentRevision(setup.content, '1');
  const original = setup.h5pEditor.exportContent;
  let unblock;
  const blocked = new Promise((resolve) => {
    unblock = resolve;
  });
  let started;
  const running = new Promise((resolve) => {
    started = resolve;
  });
  await withHost(
    async (port, tenants) => {
      const token = json(
        await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        )
      ).sourceSnapshotToken;
      setup.h5pEditor.exportContent = async (...args) => {
        started();
        await blocked;
        return original(...args);
      };
      const request = http.get({
        port,
        host: '127.0.0.1',
        path: `${CORE}/api/v1/content/1/download`,
        headers: {
          ...auth,
          'if-match': revision,
          'x-source-snapshot-token': token
        }
      });
      request.on('error', () => undefined);
      await running;
      request.destroy();
      // Let the server see the hang-up before the export goes on.
      await new Promise((resolve) => setTimeout(resolve, 50));
      unblock();
      setup.h5pEditor.exportContent = original;
      // The slot comes back once the abandoned export has settled.
      let status;
      for (let attempt = 0; attempt < 50; attempt++) {
        status = (
          await rawGet(
            port,
            `${CORE}/api/v1/content/1/publication-preflight`,
            auth
          )
        ).status;
        if (status === 200) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(status, 200);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

/** Lets the next calls of `fs.promises.statfs` answer `free` bytes. */
function fakeFreeSpace(t, free) {
  const original = fsp.statfs;
  fsp.statfs = async () => ({ bavail: free, bsize: 1 });
  t.after(() => {
    fsp.statfs = original;
  });
}

test('a publication export past its deadline stops and answers 503', async (t) => {
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '1000' });
  const setup = publishingTenant(t);
  // A library file that never finishes reading: the snapshot hangs on it.
  const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
  setup.h5pEditor.libraryManager.getFileStream = async (library, file) =>
    library.machineName === 'H5P.Text'
      ? new PassThrough()
      : getFileStream(library, file);
  await withHost(
    async (port, tenants) => {
      const late = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        auth
      );
      assert.equal(late.status, 503, late.body);
      assert.equal(json(late).code, 'publication-export-timeout');
      assert.equal(late.headers['retry-after'], '30');
      assert.equal(setup.exported.length, 0, 'nothing was exported');
      // The answer waited for the hashing to stop: the slot and the content
      // lock came back with it.
      setup.h5pEditor.libraryManager.getFileStream = getFileStream;
      assert.equal(
        await eventually(
          async () =>
            (
              await rawGet(
                port,
                `${CORE}/api/v1/content/1/publication-preflight/`,
                auth
              )
            ).status
        ),
        200
      );
    },
    { tenant: setup.tenant }
  );
});

test('an exporter still running at its deadline is answered 503 once it has ended, and keeps its slot and the content lock until then', async (t) => {
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '500' });
  const setup = publishingTenant(t);
  const original = setup.h5pEditor.exportContent;
  let unblock;
  const blocked = new Promise((resolve) => {
    unblock = resolve;
  });
  let entered;
  const exporting = new Promise((resolve) => {
    entered = resolve;
  });
  // Every request of the parked phase: an open one would keep the host's
  // `server.close()`, and with it this test, waiting.
  const requests = [];
  const lines = [];
  const log = pino(
    { level: 'warn' },
    { write: (line) => lines.push(JSON.parse(line)) }
  );
  const letGo = () => {
    setup.h5pEditor.exportContent = original;
    unblock();
  };
  t.after(letGo);
  await withHost(
    async (port, tenants) => {
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      setup.h5pEditor.exportContent = async (...args) => {
        entered();
        await blocked;
        return original(...args);
      };
      const get = (requestPath, headers) => {
        const { request, reply } = openGet(port, requestPath, headers);
        requests.push(request);
        return reply;
      };
      let reply;
      let answered = false;
      let saved = false;
      let save;
      try {
        try {
          reply = get(`${CORE}/api/v1/content/1/download`, {
            ...auth,
            connection: 'close',
            'if-match': revision,
            'x-source-snapshot-token': sourceSnapshotToken
          });
          reply.then(
            () => {
              answered = true;
            },
            () => undefined
          );
          await within(
            exporting,
            'the pinned export never reached its exporter'
          );
          // Past the deadline: the exporter was told to stop and has not.
          await new Promise((resolve) => setTimeout(resolve, 900));
          assert.equal(answered, false, 'the answer waits for the exporter');
          // The deadline is logged when it passes, not with the late answer:
          // work that never stops would leave no trace otherwise.
          const passed = lines.find(
            (line) =>
              line.msg ===
              'Publication export passed its deadline; its answer waits for its work to stop'
          );
          assert.ok(passed, JSON.stringify(lines));
          assert.equal(passed.level, 50);
          assert.match(passed.path, /\/content\/1\/download$/);
          // Its tenant's slot is still taken, and a save of the tenant (the
          // exclusive content lock) waits for it.
          const busy = await within(
            get(`${CORE}/api/v1/content/1/publication-preflight`, auth),
            'the preflight beside the running exporter was not answered'
          );
          assert.equal(busy.status, 503, busy.body);
          assert.equal(json(busy).code, 'editor-staging-busy');
          save = withContentLock(
            setup.content,
            async () => {
              saved = true;
            },
            { mode: 'exclusive', waitMs: 10_000 }
          );
          save.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 200));
          assert.equal(saved, false, 'the save waited for the exporter');
        } finally {
          letGo();
        }
        // The exporter ends at the first file it asks for; the deadline is
        // what the request then answers.
        const late = await within(
          reply,
          'the pinned export was not answered after its exporter ended'
        );
        assert.equal(late.status, 503, late.body);
        assert.equal(json(late).code, 'publication-export-timeout');
        assert.equal(late.headers['retry-after'], '30');
        await within(save, 'the content lock was not given back');
        assert.equal(saved, true);
      } finally {
        requests.forEach((request) => request.destroy());
      }
      assert.equal(
        await eventually(
          async () =>
            (
              await rawGet(
                port,
                `${CORE}/api/v1/content/1/publication-preflight`,
                auth
              )
            ).status
        ),
        200
      );
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant, log }
  );
});

test('a cancelled export closes the files it opened and refuses the next ones', async (t) => {
  const setup = publishingTenant(t);
  const originalStream = setup.h5pEditor.libraryManager.getFileStream;
  const opened = [];
  await withHost(
    async (port, tenants) => {
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      // The export hashes the snapshot again (both files of H5P.Text), then
      // the exporter opens them: the first of those never ends, so the export
      // is stuck on it with the content files already open.
      let textReads = 0;
      setup.h5pEditor.libraryManager.getFileStream = async (library, file) => {
        if (library.machineName === 'H5P.Text' && ++textReads === 3) {
          const stuck = new PassThrough();
          opened.push(stuck);
          return stuck;
        }
        return originalStream(library, file);
      };
      const request = http.get({
        port,
        host: '127.0.0.1',
        path: `${CORE}/api/v1/content/1/download`,
        headers: {
          ...auth,
          'if-match': revision,
          'x-source-snapshot-token': sourceSnapshotToken
        }
      });
      request.on('error', () => undefined);
      // Wait until the export has opened the stuck file, then hang up.
      for (let round = 0; round < 100 && opened.length === 0; round++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(opened.length, 1);
      request.destroy();
      setup.h5pEditor.libraryManager.getFileStream = originalStream;
      // The stuck stream is destroyed, the export ends, the slot and the
      // lock come back — without anyone ending the stream.
      assert.equal(
        await eventually(
          async () =>
            (
              await rawGet(
                port,
                `${CORE}/api/v1/content/1/publication-preflight`,
                auth
              )
            ).status
        ),
        200
      );
      assert.equal(opened[0].destroyed, true);
      await withContentLock(setup.content, async () => undefined, {
        mode: 'exclusive',
        waitMs: 5000
      });
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a file that fails to read fails the export, not the process', async (t) => {
  const setup = publishingTenant(t);
  const originalStream = setup.h5pEditor.libraryManager.getFileStream;
  const originalExport = setup.h5pEditor.exportContent;
  // Only the exporter's reads fail. A pinned export hashes the snapshot
  // again first, through the same `getFileStream`: a read that failed there
  // would answer the same 500 without the exporter ever having run.
  let exporting = false;
  let failed = 0;
  const failing = () => {
    failed += 1;
    const stream = new PassThrough();
    setImmediate(() =>
      stream.destroy(
        Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      )
    );
    return stream;
  };
  const requests = [];
  const restore = () => {
    requests.forEach((request) => request.destroy());
    setup.h5pEditor.libraryManager.getFileStream = originalStream;
    setup.h5pEditor.exportContent = originalExport;
  };
  t.after(restore);
  /** The answer of a download whose exporter meets the failing file. */
  const download = async (port, headers, name) => {
    const { request, reply } = openGet(
      port,
      `${CORE}/api/v1/content/1/download`,
      { ...auth, connection: 'close', ...headers }
    );
    requests.push(request);
    try {
      return await within(
        reply,
        `${name} was not answered after its exporter failed to read a file`
      );
    } finally {
      // The checks after the answer read the same files.
      exporting = false;
    }
  };
  await withHost(
    async (port, tenants) => {
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      try {
        setup.h5pEditor.libraryManager.getFileStream = async (library, file) =>
          exporting && library.machineName === 'H5P.Text'
            ? failing()
            : originalStream(library, file);
        setup.h5pEditor.exportContent = (...args) => {
          exporting = true;
          return originalExport(...args);
        };
        // The pinned export and the plain download alike: an answer, a
        // process still alive, nothing left behind.
        const pinned = await download(
          port,
          {
            'if-match': revision,
            'x-source-snapshot-token': sourceSnapshotToken
          },
          'the pinned export'
        );
        assert.equal(pinned.status, 500, pinned.body);
        assert.equal(
          setup.exported.length,
          1,
          'the pinned export passed the hashing and reached the exporter'
        );
        assert.ok(failed > 0, 'the exporter opened the failing file');
        // The slot (one per tenant, which a preflight needs) and the shared
        // content lock of the failed export are given back.
        assert.equal(
          await within(
            eventually(
              async () =>
                (
                  await rawGet(
                    port,
                    `${CORE}/api/v1/content/1/publication-preflight`,
                    auth
                  )
                ).status
            ),
            'the preflight after the failed pinned export was not answered'
          ),
          200
        );
        await within(
          withContentLock(setup.content, async () => undefined, {
            mode: 'exclusive',
            waitMs: 5000
          }),
          'the content lock of the failed pinned export was not given back'
        );
        await noLeftovers(tenants);

        const failedBefore = failed;
        const plain = await download(port, {}, 'the plain download');
        assert.equal(plain.status, 500, plain.body);
        assert.equal(setup.exported.length, 2);
        assert.ok(failed > failedBefore);
      } finally {
        restore();
      }
      assert.equal(
        await eventually(
          async () => (await pinnedDownload(port, setup)).status
        ),
        200
      );
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a full volume while the export is written is 503 editor-staging-busy, and a file that cannot be created a 500', async (t) => {
  const setup = publishingTenant(t);
  const createWriteStream = fs.createWriteStream;
  t.after(() => {
    fs.createWriteStream = createWriteStream;
  });
  await withHost(
    async (port, tenants) => {
      const exports = path.join(tenants.uploadStagingDirectory, 'exports');
      // The file opens, then the volume is full.
      fs.createWriteStream = (file, options) => {
        const stream = createWriteStream(file, options);
        const full = (...args) =>
          args[args.length - 1](
            Object.assign(new Error('ENOSPC: no space left on device'), {
              code: 'ENOSPC'
            })
          );
        // One chunk or several buffered ones: both fail.
        stream._write = full;
        stream._writev = full;
        return stream;
      };
      for (const headers of [{}, null]) {
        const full = headers
          ? await pinnedDownload(port, setup)
          : await getBytes(port, `${CORE}/api/v1/content/1/download`, {
              ...auth,
              connection: 'close'
            });
        assert.equal(full.status, 503, full.body.toString());
        assert.equal(JSON.parse(full.body).code, 'editor-staging-busy');
        assert.equal(full.headers['retry-after'], '120');
      }
      fs.createWriteStream = createWriteStream;
      await noLeftovers(tenants);
      // A file that cannot be created at all is the host's failure.
      if (process.getuid?.() !== 0) {
        fs.chmodSync(exports, 0o500);
        try {
          const refused = await pinnedDownload(port, setup);
          assert.equal(refused.status, 500, refused.body.toString());
        } finally {
          fs.chmodSync(exports, 0o700);
        }
      }
      // Either way the slot came back.
      assert.equal(
        await eventually(
          async () => (await pinnedDownload(port, setup)).status
        ),
        200
      );
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a pinned export is refused when its size bound does not fit the free space', async (t) => {
  const setup = publishingTenant(t);
  const bound = exportSizeBound(
    await sourceSnapshot(setup.h5pEditor, setup.content, '1')
  );
  // Room for the minimum and half a package: the volume is above the
  // minimum, the package does not fit.
  withEnv(t, { H5P_HOST_EXPORT_MIN_FREE_BYTES: String(1024 * 1024 * 1024) });
  fakeFreeSpace(t, 1024 * 1024 * 1024 + Math.floor(bound / 2));
  await withHost(
    async (port, tenants) => {
      const refused = await pinnedDownload(port, setup);
      assert.equal(refused.status, 503, refused.body.toString());
      assert.equal(JSON.parse(refused.body).code, 'editor-staging-busy');
      assert.equal(refused.headers['retry-after'], '120');
      assert.equal(setup.exported.length, 0);
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('a failing exporter gives its slot back', async (t) => {
  const setup = publishingTenant(t);
  const original = setup.h5pEditor.exportContent;
  await withHost(
    async (port, tenants) => {
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      // Fails without ever ending its output, as h5p-server's does when a
      // library cannot be read.
      setup.h5pEditor.exportContent = async () => {
        throw new Error('library unreadable');
      };
      const failed = await getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close',
        'if-match': revision,
        'x-source-snapshot-token': sourceSnapshotToken
      });
      assert.equal(failed.status, 500, failed.body.toString());
      setup.h5pEditor.exportContent = original;
      assert.equal(
        await eventually(
          async () => (await pinnedDownload(port, setup)).status
        ),
        200
      );
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('stored JSON h5p-server cannot read is 422 before anything is exported', async (t) => {
  for (const stored of ['{"title":', null]) {
    const setup = publishingTenant(t);
    const file = path.join(setup.book, 'h5p.json');
    // Not JSON, or JSON behind a byte order mark, which h5p-server's
    // storage cannot read either.
    fs.writeFileSync(file, stored ?? `\uFEFF${fs.readFileSync(file, 'utf8')}`);
    await withHost(
      async (port, tenants) => {
        const response = await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        );
        assert.equal(response.status, 422, response.body);
        assert.equal(json(response).code, 'publication-package-invalid');
        assert.equal(setup.exported.length, 0);
      },
      { tenant: setup.tenant }
    );
  }
});

test('fingerprintStable tells whether the export renames a file of the snapshot', async (t) => {
  const setup = publishingTenant(t);
  // The main library has an image field, so the exporter's scanner finds
  // the file the parameters reference there.
  setup.semantics['H5P.Column'] = [{ name: 'image', type: 'image' }];
  const long = `images/${'x'.repeat(250)}.png`;
  fs.writeFileSync(path.join(setup.book, long), 'png');
  const params = (image) =>
    fs.writeFileSync(
      path.join(setup.book, 'content.json'),
      JSON.stringify({ image: { path: image, mime: 'image/png' } })
    );
  await withHost(
    async (port) => {
      // A long path the parameters do not reference is exported as it is.
      params('images/a.png');
      const kept = await preflightOf(port);
      assert.equal(kept.fingerprintStable, true);
      let pinned = await pinnedDownload(port, setup);
      let copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
      fs.writeFileSync(copy, pinned.body);
      assert.equal(
        (await readPackage(copy)).fingerprint,
        kept.sourceArchiveFingerprint
      );
      // A referenced one is renamed at random on every export: no
      // fingerprint to offer.
      params(long);
      const renamed = await preflightOf(port);
      assert.equal(renamed.fingerprintStable, false);
      assert.equal(renamed.sourceArchiveFingerprint, null);
      pinned = await pinnedDownload(port, setup);
      assert.equal(pinned.status, 200);
      copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
      fs.writeFileSync(copy, pinned.body);
      assert.ok(
        !(await zipStats(copy)).names.includes(`content/${long}`),
        'the export renamed it'
      );
      assert.ok(pinned.body.length <= renamed.exportSizeBound);
    },
    { tenant: setup.tenant }
  );
});

test('the preflight names the catalogue limits the export would exceed', async (t) => {
  const setup = publishingTenant(t);
  const deep = path.join(setup.book, ...'d'.repeat(40).split(''));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'f.png'), 'png');
  await withHost(
    async (port) => {
      const preflight = await preflightOf(port);
      assert.deepEqual(preflight.archiveReadPolicy.exceededLimits, [
        'MaxPathDepth'
      ]);
    },
    { tenant: setup.tenant }
  );
});

test('a file name with a backslash is refused before anything is exported', async (t) => {
  const setup = publishingTenant(t);
  fs.writeFileSync(path.join(setup.book, 'images', 'a\\b.png'), 'png');
  await withHost(
    async (port) => {
      const refused = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        auth
      );
      assert.equal(refused.status, 422, refused.body);
      assert.equal(json(refused).code, 'publication-package-invalid');
      assert.equal(setup.exported.length, 0);
    },
    { tenant: setup.tenant }
  );
});

test('a library the content names that is not installed is 422 library-missing, not 404', async (t) => {
  const setup = publishingTenant(t);
  const revision = await contentRevision(setup.content, '1');
  fs.rmSync(path.join(setup.libraries, 'H5P.Column-1.18'), {
    recursive: true
  });
  await withHost(
    async (port) => {
      const preflight = await rawGet(
        port,
        `${CORE}/api/v1/content/1/publication-preflight`,
        auth
      );
      assert.equal(preflight.status, 422, preflight.body);
      assert.equal(json(preflight).code, 'library-missing');
      assert.match(json(preflight).error, /H5P\.Column 1\.18/);
      const pinned = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        'if-match': revision,
        'x-source-snapshot-token': `sst2:${'0'.repeat(64)}`
      });
      assert.equal(pinned.status, 422, pinned.body);
      assert.equal(json(pinned).code, 'library-missing');
      assert.equal(setup.exported.length, 0);
    },
    { tenant: setup.tenant }
  );
});

test('the snapshot token covers the versions of the host and of h5p-server', () => {
  const host = require('../package.json').version;
  const server = require('@lumieducation/h5p-server/package.json').version;
  assert.equal(
    exporterVersionsLine,
    JSON.stringify([
      'exporter',
      `h5p-editor-host@${host}`,
      `h5p-server@${server}`
    ])
  );
});

test('a start removes the export files of a dead process and of an earlier run, and keeps a live one', async (t) => {
  const directory = tmpDir(t, 'host-exports-');
  const { spawnSync, spawn } = require('node:child_process');
  // A pid that is gone: a process that ran and exited.
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  // A pid that is alive: a child that waits.
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  t.after(() => live.kill());
  const run = 'a'.repeat(16);
  const files = {
    dead: `h5p-publication-${dead}-${'b'.repeat(16)}-x.h5p`,
    earlierRun: `h5p-export-${process.pid}-${'c'.repeat(16)}-x.h5p`,
    thisRun: `h5p-publication-${process.pid}-${run}-x.h5p`,
    live: `h5p-export-${live.pid}-${'d'.repeat(16)}-x.h5p`,
    other: 'notes.txt'
  };
  Object.values(files).forEach((name) =>
    fs.writeFileSync(path.join(directory, name), '')
  );
  const removed = await sweepExportFiles(directory, {
    pid: process.pid,
    runId: run
  });
  assert.deepEqual(removed.sort(), [files.dead, files.earlierRun].sort());
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [files.live, files.other, files.thisRun].sort()
  );
  // A missing directory is nothing to sweep.
  assert.deepEqual(await sweepExportFiles(path.join(directory, 'missing')), []);
});

test('the temporary-file janitor never removes the export directory, even empty', async (t) => {
  const staging = tmpDir(t, 'host-staging-');
  const exports = path.join(staging, 'exports');
  fs.mkdirSync(exports);
  fs.mkdirSync(path.join(staging, 'other'));
  await sweepExpired(staging, 1, Date.now() + 1000, new Set([exports]));
  assert.equal(fs.existsSync(exports), true);
  assert.equal(fs.existsSync(path.join(staging, 'other')), false);

  // The janitor as the host starts it (src/main.ts): the export directory of
  // the staging directory it sweeps, named the way the host names it.
  fs.mkdirSync(path.join(staging, 'other'));
  const data = tmpDir(t, 'host-data-');
  const stop = startTemporaryFileJanitor({
    dataRoot: data,
    tenantSubdirectory: 'tmp',
    extraDirectories: [staging],
    keepDirectories: [exportDirectoryOf(staging)],
    maxAgeMs: 1,
    intervalMs: 60_000,
    log: { info() {}, warn() {} }
  });
  t.after(stop);
  for (
    let round = 0;
    round < 100 && fs.existsSync(path.join(staging, 'other'));
    round++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(path.join(staging, 'other')), false);
  assert.equal(fs.existsSync(exports), true);
});

test('an h5p.json the exporter cannot work with is refused before anything is exported', async (t) => {
  const setup = publishingTenant(t);
  const file = path.join(setup.book, 'h5p.json');
  const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  const revision = () => contentRevision(setup.content, '1');
  await withHost(
    async (port) => {
      for (const stored of [
        { ...metadata, mainLibrary: 'H5P.Elsewhere' },
        { ...metadata, preloadedDependencies: {} },
        { ...metadata, preloadedDependencies: [null] },
        { ...metadata, editorDependencies: [{ machineName: 'H5P.X' }] },
        {
          ...metadata,
          editorDependencies: [
            { machineName: 'H5P.X', majorVersion: false, minorVersion: 0 }
          ]
        },
        {
          ...metadata,
          dynamicDependencies: [
            { machineName: 'not a name', majorVersion: 1, minorVersion: 0 }
          ]
        },
        {
          ...metadata,
          preloadedDependencies: [
            { machineName: 'H5P.Column', majorVersion: -1, minorVersion: 18 }
          ]
        },
        {
          ...metadata,
          editorDependencies: [
            { machineName: 'H5P.X', majorVersion: '1x', minorVersion: 0 }
          ]
        },
        {
          ...metadata,
          editorDependencies: [{ majorVersion: 1, minorVersion: 0 }]
        },
        null,
        []
      ]) {
        fs.writeFileSync(file, JSON.stringify(stored));
        const label = JSON.stringify(stored).slice(-80);
        const refused = await rawGet(
          port,
          `${CORE}/api/v1/content/1/publication-preflight`,
          auth
        );
        assert.equal(refused.status, 422, `${label}: ${refused.body}`);
        assert.equal(json(refused).code, 'publication-package-invalid');
        // The pinned export refuses it as well, before its token is even
        // compared.
        const pinned = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
          ...auth,
          'if-match': await revision(),
          'x-source-snapshot-token': `sst2:${'0'.repeat(64)}`
        });
        assert.equal(pinned.status, 422, `${label}: ${pinned.body}`);
        assert.equal(json(pinned).code, 'publication-package-invalid');
      }
      assert.equal(setup.exported.length, 0);
    },
    { tenant: setup.tenant }
  );
});

for (const route of [
  'publication-preflight',
  'source-snapshot',
  'content-json'
]) {
  test(`a ${route} whose file open returns only after its deadline answers 503 then, and keeps its slot until it does`, async (t) => {
    withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '300' });
    const setup = publishingTenant(t);
    const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
    let opened;
    const open = new Promise((resolve) => {
      opened = resolve;
    });
    let entered;
    const opening = new Promise((resolve) => {
      entered = resolve;
    });
    // Every request of the parked phase: an open one would keep the host's
    // `server.close()`, and with it this test, waiting.
    const requests = [];
    const letGo = () => {
      setup.h5pEditor.libraryManager.getFileStream = getFileStream;
      opened();
    };
    t.after(letGo);
    await withHost(
      async (port) => {
        // The pins of the content JSON, read before anything is parked.
        const state = await preflightOf(port);
        const headers =
          route === 'content-json'
            ? {
                ...auth,
                'if-match': state.revision,
                'x-source-snapshot-token': state.sourceSnapshotToken,
                'x-expected-archive-fingerprint': state.sourceArchiveFingerprint
              }
            : auth;
        const target = `${CORE}/api/v1/content/1/${route}`;
        const get = () => {
          const { request, reply } = openGet(port, target, headers);
          requests.push(request);
          return reply;
        };
        // Only the first open waits: a request the slot wrongly admitted
        // beside it is answered, and fails the assertion below, instead of
        // waiting with it.
        let parked = false;
        setup.h5pEditor.libraryManager.getFileStream = async (
          library,
          file
        ) => {
          if (!parked && library.machineName === 'H5P.Text') {
            parked = true;
            entered();
            await open;
          }
          return getFileStream(library, file);
        };
        let reply;
        let answered = false;
        try {
          try {
            reply = get();
            reply.then(
              () => {
                answered = true;
              },
              () => undefined
            );
            await within(opening, `the ${route} never opened the library file`);
            // Past the deadline, with the open still pending: no answer
            // yet, and the slot is still taken.
            await new Promise((resolve) => setTimeout(resolve, 600));
            assert.equal(answered, false, 'the answer waits for the open');
            const busy = await within(
              get(),
              `the ${route} beside the pending one was not answered`
            );
            assert.equal(busy.status, 503, busy.body);
            assert.equal(json(busy).code, 'editor-staging-busy');
          } finally {
            letGo();
          }
          const late = await within(
            reply,
            `the ${route} was not answered after the open returned`
          );
          assert.equal(late.status, 503, late.body);
          assert.equal(json(late).code, 'publication-export-timeout');
          assert.equal(late.headers['retry-after'], '30');
        } finally {
          requests.forEach((request) => request.destroy());
        }
        // The slot and the shared content lock came back with the answer.
        assert.equal(
          await eventually(
            async () => (await rawGet(port, target, headers)).status
          ),
          200
        );
        await within(
          withContentLock(setup.content, async () => undefined, {
            mode: 'exclusive',
            waitMs: 5000
          }),
          `the content lock of the ${route} was not given back`
        );
      },
      { tenant: setup.tenant }
    );
  });
}

test('a renamed path is judged by the name the export gives it, not by its own', async (t) => {
  const setup = publishingTenant(t);
  setup.semantics['H5P.Column'] = [{ name: 'image', type: 'image' }];
  const cases = [
    // Over the catalogue's 512 characters, cut back under it.
    {
      file: `images/${'a'.repeat(200)}/${'b'.repeat(200)}/${'c'.repeat(110)}.png`,
      kept: ['MaxPathLength'],
      renamed: []
    },
    // Under 512, grown over it: long folders, a short name, plus the id.
    {
      file: `images/${'d'.repeat(240)}/${'e'.repeat(240)}/${'f'.repeat(8)}/x.png`,
      kept: [],
      renamed: ['MaxPathLength']
    },
    // No extension: h5p-server keeps the whole name and adds the id.
    {
      file: `images/${'g'.repeat(200)}/${'h'.repeat(200)}/${'i'.repeat(90)}`,
      kept: [],
      renamed: ['MaxPathLength']
    }
  ];
  const params = (image) =>
    fs.writeFileSync(
      path.join(setup.book, 'content.json'),
      JSON.stringify({ image: { path: image, mime: 'image/png' } })
    );
  await withHost(
    async (port) => {
      for (const { file, kept, renamed } of cases) {
        fs.mkdirSync(path.join(setup.book, path.dirname(file)), {
          recursive: true
        });
        fs.writeFileSync(path.join(setup.book, file), 'png');
        // Not referenced: exported under its own name.
        params('images/a.png');
        const own = await preflightOf(port);
        assert.equal(own.fingerprintStable, true, file);
        assert.deepEqual(own.archiveReadPolicy.exceededLimits, kept, file);
        // Referenced: renamed — the preflight describes the export's names
        // and its content.json exactly.
        params(file);
        const preflight = await preflightOf(port);
        assert.equal(preflight.fingerprintStable, false, file);
        assert.equal(preflight.sourceArchiveFingerprint, null);
        assert.deepEqual(
          preflight.archiveReadPolicy.exceededLimits,
          renamed,
          file
        );
        const pinned = await pinnedDownload(port, setup);
        assert.equal(pinned.status, 200);
        const copy = path.join(tmpDir(t, 'host-pinned-'), 'book.h5p');
        fs.writeFileSync(copy, pinned.body);
        const stats = await zipStats(copy);
        assert.ok(!stats.names.includes(`content/${file}`), file);
        assert.equal(stats.contentJsonBytes, preflight.contentJsonBytes, file);
        assert.equal(stats.inflatedBytes, preflight.inflatedBytes, file);
        assert.equal(stats.names.length, preflight.entryCount, file);
        const exported = stats.names.find((name) =>
          name.startsWith(`content/${path.dirname(file)}/`)
        );
        assert.equal(
          exported.length > 512,
          renamed.includes('MaxPathLength'),
          exported
        );
        fs.rmSync(path.join(setup.book, file));
      }
    },
    { tenant: setup.tenant }
  );
});

test('a package version that cannot be read stops the start with its file named', (t) => {
  const directory = tmpDir(t, 'host-version-');
  assert.throws(() => versionIn(directory), /cannot read the version in/);
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');
  assert.throws(() => versionIn(directory), /names no version/);
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ version: '1.2.3' })
  );
  assert.equal(versionIn(directory), '1.2.3');
});

/** `POST …/book-id` of content 1 — a mutation the stub editor can run. */
function setBookIdOf(port, body, headers = {}) {
  return rawSend(port, 'POST', `${CORE}/api/v1/content/1/book-id`, body, {
    ...auth,
    ...headers
  });
}

/** `GET …/source-snapshot` of content 1. */
function sourceSnapshotOf(port, headers = {}) {
  return rawGet(port, `${CORE}/api/v1/content/1/source-snapshot`, {
    ...auth,
    ...headers
  });
}

test('a mutation asked for its source snapshot answers the state it left, which the pinned download exports', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port, tenants) => {
      const ready = json(await rawGet(port, '/ready'));
      assert.equal(ready.contractVersion, 12);
      assert.deepEqual(ready.source, {
        snapshotPolicyVersion: 2,
        libraryManifestVersion: 2,
        saveStreamVersion: 1,
        snapshotTimeoutMs: 300000
      });

      // Without the header the answer is what it always was.
      const before = await contentRevision(setup.content, '1');
      const plain = await setBookIdOf(
        port,
        { bookId: 'new' },
        {
          'if-match': before
        }
      );
      assert.equal(plain.status, 200, plain.body);
      assert.equal(json(plain).sourceSnapshot, undefined);
      assert.equal(json(plain).sourceSnapshotError, undefined);

      const key = crypto.randomUUID();
      const response = await setBookIdOf(
        port,
        { bookId: 'new' },
        {
          'if-match': json(plain).revision,
          'idempotency-key': key,
          'x-source-snapshot': 'want'
        }
      );
      assert.equal(response.status, 200, response.body);
      const answer = json(response);
      const snapshot = answer.sourceSnapshot;
      assert.equal(answer.sourceSnapshotError, undefined);
      assert.equal(snapshot.revision, answer.revision);
      assert.equal(
        snapshot.revision,
        await contentRevision(setup.content, '1')
      );
      assert.equal(snapshot.bookId, answer.bookId);
      assert.equal(snapshot.title, 'Book');
      assert.equal(snapshot.mainLibrary, 'H5P.Column');
      assert.equal(snapshot.contentBytes, answer.savedBytes);
      assert.match(snapshot.sourceSnapshotToken, /^sst2:[0-9a-f]{64}$/);
      assert.equal(snapshot.snapshotPolicyVersion, 2);
      assert.match(snapshot.libraryManifestHash, /^[0-9a-f]{64}$/);
      assert.equal(snapshot.libraryManifestVersion, 2);
      assert.ok(Number.isSafeInteger(snapshot.exportSizeBound));

      // The current snapshot route and the preflight agree with it.
      const current = await sourceSnapshotOf(port, {
        'if-match': answer.revision
      });
      assert.equal(current.status, 200, current.body);
      assert.equal(current.headers['cache-control'], 'private, no-store');
      assert.deepEqual(json(current), { contentId: '1', ...snapshot });
      const preflight = await preflightOf(port);
      assert.equal(preflight.sourceSnapshotToken, snapshot.sourceSnapshotToken);
      assert.equal(preflight.libraryManifestHash, snapshot.libraryManifestHash);

      // The pinned download of that token is the package of that state.
      const pinned = await getBytes(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close',
        'if-match': snapshot.revision,
        'x-source-snapshot-token': snapshot.sourceSnapshotToken
      });
      assert.equal(pinned.status, 200);
      assert.ok(pinned.body.length <= snapshot.exportSizeBound);

      // A replay of the key answers the recorded write, but no snapshot: the
      // content may since hold another write's media under this revision.
      const replayOf = (headers = { 'x-source-snapshot': 'want' }) =>
        setBookIdOf(
          port,
          { bookId: 'new' },
          {
            'if-match': json(plain).revision,
            'idempotency-key': key,
            ...headers
          }
        );
      const replay = await replayOf();
      assert.equal(replay.status, 200, replay.body);
      const { sourceSnapshot: fresh, ...write } = answer;
      assert.ok(fresh);
      const {
        sourceSnapshot: replayed,
        sourceSnapshotError: replayError,
        ...replayedWrite
      } = json(replay);
      assert.deepEqual(replayedWrite, write);
      assert.equal(replayed, null);
      assert.equal(replayError.code, 'source-snapshot-replayed');
      // Asking is not part of the operation: a replay without the header is
      // the same write, answered without a snapshot.
      const bare = await replayOf({});
      assert.equal(bare.status, 200, bare.body);
      assert.equal(json(bare).revision, answer.revision);
      assert.equal(json(bare).sourceSnapshot, undefined);

      // The case the rule exists for: a media file replaced under the same
      // parameters keeps the revision, and the replay still passes no
      // snapshot of that other state off as its own.
      fs.writeFileSync(path.join(setup.book, 'images', 'a.png'), 'png-other');
      assert.equal(await contentRevision(setup.content, '1'), answer.revision);
      const later = await replayOf();
      assert.equal(later.status, 200, later.body);
      assert.equal(json(later).sourceSnapshot, null);
      assert.equal(
        json(later).sourceSnapshotError.code,
        'source-snapshot-replayed'
      );
      fs.writeFileSync(
        path.join(setup.book, 'content.json'),
        JSON.stringify({ content: [{ text: 'edited elsewhere' }] })
      );
      // A stale If-Match on the snapshot route is its 412.
      const staleRead = await sourceSnapshotOf(port, {
        'if-match': answer.revision
      });
      assert.equal(staleRead.status, 412, staleRead.body);
      assert.equal(json(staleRead).code, 'ContentRevisionMismatch');
      await noLeftovers(tenants);
    },
    { tenant: setup.tenant }
  );
});

test('an editor save asked for its source snapshot answers the one of the content it stored', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      const response = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/1`,
        {
          library: 'H5P.Column 1.18',
          params: { content: [{ text: 'saved by the editor' }] },
          metadata: { title: 'Book' }
        },
        { ...auth, 'if-match': before, 'x-source-snapshot': 'want' }
      );
      assert.equal(response.status, 200, response.body);
      const answer = json(response);
      assert.notEqual(answer.revision, before);
      assert.equal(answer.sourceSnapshotError, undefined);
      assert.equal(answer.sourceSnapshot.revision, answer.revision);
      assert.equal(answer.sourceSnapshot.bookId, answer.bookId);
      const current = json(
        await sourceSnapshotOf(port, { 'if-match': answer.revision })
      );
      assert.equal(
        current.sourceSnapshotToken,
        answer.sourceSnapshot.sourceSnapshotToken
      );
    },
    { tenant: setup.tenant }
  );
});

test('a source snapshot request with another value is refused before anything is written', async (t) => {
  const setup = publishingTenant(t);
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      for (const value of ['', 'yes', 'WANT']) {
        const response = await setBookIdOf(
          port,
          { bookId: 'new' },
          {
            'if-match': before,
            'x-source-snapshot': value
          }
        );
        assert.equal(response.status, 400, `${value}: ${response.body}`);
        assert.equal(json(response).code, 'invalid-source-snapshot-request');
      }
      assert.equal(await contentRevision(setup.content, '1'), before);
    },
    { tenant: setup.tenant }
  );
});

test('a mutation whose source snapshot cannot be taken is still answered as the write it is', async (t) => {
  const setup = publishingTenant(t);
  fs.rmSync(path.join(setup.libraries, 'H5P.Column-1.18'), {
    recursive: true
  });
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      const response = await setBookIdOf(
        port,
        { bookId: 'new' },
        {
          'if-match': before,
          'x-source-snapshot': 'want'
        }
      );
      assert.equal(response.status, 200, response.body);
      const answer = json(response);
      assert.notEqual(answer.revision, before);
      assert.equal(answer.revision, await contentRevision(setup.content, '1'));
      assert.equal(answer.sourceSnapshot, null);
      assert.equal(answer.sourceSnapshotError.code, 'library-missing');
      assert.match(answer.sourceSnapshotError.message, /H5P\.Column 1\.18/);
      // The current snapshot refuses the same way, before hashing anything.
      const current = await sourceSnapshotOf(port);
      assert.equal(current.status, 422, current.body);
      assert.equal(json(current).code, 'library-missing');
    },
    { tenant: setup.tenant }
  );
});

test('the source snapshot route takes a publication slot and knows no unknown content', async (t) => {
  const setup = publishingTenant(t);
  // More than the socket buffers of both ends take (random bytes do not
  // deflate): a download nobody reads then cannot finish, whenever the next
  // request arrives. A small package is flushed, and its slot given back,
  // as soon as its headers are out.
  fs.writeFileSync(
    path.join(setup.book, 'images', 'large.bin'),
    crypto.randomBytes(32 * 1024 * 1024)
  );
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_SLOTS: '1' });
  await withHost(
    async (port) => {
      const missing = await rawGet(
        port,
        `${CORE}/api/v1/content/99/source-snapshot`,
        auth
      );
      assert.equal(missing.status, 404, missing.body);
      assert.equal(json(missing).code, 'content-not-found');
      // A pinned download whose body is not read keeps the only slot.
      const { revision, sourceSnapshotToken } = await preflightOf(port);
      const held = await new Promise((resolve, reject) => {
        const request = http.get(
          {
            port,
            host: '127.0.0.1',
            path: `${CORE}/api/v1/content/1/download`,
            headers: {
              ...auth,
              'if-match': revision,
              'x-source-snapshot-token': sourceSnapshotToken
            }
          },
          (answer) => {
            answer.pause();
            resolve({ request, answer });
          }
        );
        request.on('error', reject);
      });
      try {
        const busy = await sourceSnapshotOf(port);
        assert.equal(busy.status, 503, busy.body);
        assert.equal(json(busy).code, 'editor-staging-busy');
        assert.equal(busy.headers['retry-after'], '30');
      } finally {
        held.request.destroy();
      }
      assert.equal(
        await eventually(async () => (await sourceSnapshotOf(port)).status),
        200
      );
    },
    { tenant: setup.tenant }
  );
});

test('a source snapshot past its deadline leaves the write answered, with the timeout and its retry', async (t) => {
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '1000' });
  const setup = publishingTenant(t);
  // A library file that never finishes reading: the hashing hangs on it.
  const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
  setup.h5pEditor.libraryManager.getFileStream = async (library, file) =>
    library.machineName === 'H5P.Text'
      ? new PassThrough()
      : getFileStream(library, file);
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      const response = await setBookIdOf(
        port,
        { bookId: 'new' },
        { 'if-match': before, 'x-source-snapshot': 'want' }
      );
      assert.equal(response.status, 200, response.body);
      const answer = json(response);
      assert.equal(answer.revision, await contentRevision(setup.content, '1'));
      assert.notEqual(answer.revision, before);
      assert.equal(answer.sourceSnapshot, null);
      assert.deepEqual(answer.sourceSnapshotError, {
        code: 'publication-export-timeout',
        message: answer.sourceSnapshotError.message,
        retryAfterSeconds: 30
      });
    },
    { tenant: setup.tenant }
  );
});

test('generation and both imports answer their source snapshot when asked, and a deletion answers none', async (t) => {
  const setup = publishingTenant(t);
  const metadata = {
    title: 'Imported',
    mainLibrary: 'H5P.Column',
    authorComments: `@id=${BOOK_ID};`,
    preloadedDependencies: [
      { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 }
    ]
  };
  setup.h5pEditor.uploadPackage = async () => ({
    metadata,
    parameters: { content: [{ text: 'imported' }] }
  });
  await withHost(
    async (port) => {
      const importAt = (target, headers) =>
        multipart(
          port,
          `${CORE}/api/v1/import/h5p${target ? `/${target}` : ''}`,
          [
            { filename: 'book.h5p', contentType: 'application/zip', data: 'PK' }
          ],
          { ...auth, 'idempotency-key': crypto.randomUUID(), ...headers }
        );
      const checked = async (response, status) => {
        assert.equal(response.status, status, response.body);
        const answer = json(response);
        assert.equal(answer.sourceSnapshotError, undefined);
        assert.equal(answer.sourceSnapshot.contentId, answer.contentId);
        assert.equal(answer.sourceSnapshot.revision, answer.revision);
        const current = json(
          await rawGet(
            port,
            `${CORE}/api/v1/content/${answer.contentId}/source-snapshot`,
            auth
          )
        );
        assert.equal(
          current.sourceSnapshotToken,
          answer.sourceSnapshot.sourceSnapshotToken
        );
        return answer;
      };

      const generated = await checked(
        await rawSend(
          port,
          'POST',
          `${CORE}/api/v1/generated-content`,
          {
            library: 'VMB.InteractiveBook 1.8',
            params: { content: [{ text: 'generated' }] },
            metadata: { title: 'Generated' }
          },
          { ...auth, 'x-source-snapshot': 'want' }
        ),
        201
      );
      assert.equal(generated.sourceSnapshot.title, 'Generated');

      // A new book from a package (its id taken anew: the stored book has
      // this one), and a new version of the stored book.
      const created = await checked(
        await importAt(undefined, {
          'x-source-snapshot': 'want',
          'x-book-id': 'new'
        }),
        201
      );
      assert.notEqual(created.sourceSnapshot.bookId, BOOK_ID);
      const over = await checked(
        await importAt('1', {
          'x-source-snapshot': 'want',
          'if-match': await contentRevision(setup.content, '1')
        }),
        200
      );
      assert.equal(over.contentId, '1');
      assert.equal(over.sourceSnapshot.bookId, BOOK_ID);
      assert.equal(over.sourceSnapshot.title, 'Imported');
      // Without the header, an import answers as it always did.
      const plain = await importAt(undefined, { 'x-book-id': 'new' });
      assert.equal(plain.status, 201, plain.body);
      assert.equal(json(plain).sourceSnapshot, undefined);
      assert.equal(json(plain).sourceSnapshotError, undefined);

      // A deletion leaves nothing to describe: neither field.
      const deleted = await send(port, {
        method: 'DELETE',
        path: `${CORE}/api/v1/content/${generated.contentId}`,
        headers: { ...auth, 'x-source-snapshot': 'want' }
      });
      assert.equal(deleted.status, 200, deleted.body);
      assert.equal('sourceSnapshot' in json(deleted), false);
      assert.equal('sourceSnapshotError' in json(deleted), false);
    },
    { tenant: setup.tenant }
  );
});

test('a source snapshot that fails without a code is source-snapshot-failed, and logged', async (t) => {
  const setup = publishingTenant(t);
  const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
  setup.h5pEditor.libraryManager.getFileStream = async (library, file) => {
    if (library.machineName === 'H5P.Text') {
      throw new Error('disk read failed at /secret/path');
    }
    return getFileStream(library, file);
  };
  const lines = [];
  const log = pino(
    { level: 'warn' },
    { write: (line) => lines.push(JSON.parse(line)) }
  );
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      const response = await setBookIdOf(
        port,
        { bookId: 'new' },
        { 'if-match': before, 'x-source-snapshot': 'want' }
      );
      assert.equal(response.status, 200, response.body);
      const answer = json(response);
      assert.equal(answer.revision, await contentRevision(setup.content, '1'));
      assert.equal(answer.sourceSnapshot, null);
      assert.equal(answer.sourceSnapshotError.code, 'source-snapshot-failed');
      assert.equal(answer.sourceSnapshotError.retryAfterSeconds, undefined);
      // The answer names no internals; the log has them.
      assert.doesNotMatch(response.body, /secret/);
      const logged = lines.find(
        (line) =>
          line.msg === 'Could not take the source snapshot of a saved content'
      );
      assert.ok(logged, JSON.stringify(lines));
      assert.equal(logged.contentId, '1');
      assert.match(logged.err.message, /disk read failed/);
    },
    { tenant: setup.tenant, log }
  );
});

test('a client that leaves while its mutation snapshot is taken leaves the write stored and the lock free', async (t) => {
  const setup = publishingTenant(t);
  const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
  let entered;
  const hashing = new Promise((resolve) => {
    entered = resolve;
  });
  let hang = true;
  setup.h5pEditor.libraryManager.getFileStream = async (library, file) => {
    if (hang && library.machineName === 'H5P.Text') {
      entered();
      return new PassThrough();
    }
    return getFileStream(library, file);
  };
  const lines = [];
  const log = pino(
    { level: 'warn' },
    { write: (line) => lines.push(JSON.parse(line)) }
  );
  await withHost(
    async (port) => {
      const before = await contentRevision(setup.content, '1');
      const payload = JSON.stringify({ bookId: 'new' });
      const request = http.request({
        port,
        host: '127.0.0.1',
        method: 'POST',
        path: `${CORE}/api/v1/content/1/book-id`,
        headers: {
          ...auth,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'if-match': before,
          'x-source-snapshot': 'want'
        }
      });
      request.on('error', () => undefined);
      request.end(payload);
      await hashing;
      request.destroy();
      hang = false;
      // The write was published before the snapshot began, and the
      // cancelled hashing gave the exclusive lock back: the next mutation
      // does not wait for any deadline.
      const after = await eventually(async () => {
        const revision = await contentRevision(setup.content, '1');
        return revision === before ? 0 : 200;
      });
      assert.equal(after, 200);
      const started = Date.now();
      const next = await setBookIdOf(
        port,
        { bookId: 'new' },
        {
          'if-match': await contentRevision(setup.content, '1'),
          'x-source-snapshot': 'want'
        }
      );
      assert.equal(next.status, 200, next.body);
      assert.ok(json(next).sourceSnapshot);
      assert.ok(Date.now() - started < 10_000);
      // A client that left is not this host's failure.
      assert.equal(
        lines.some(
          (line) =>
            line.msg === 'Could not take the source snapshot of a saved content'
        ),
        false
      );
    },
    { tenant: setup.tenant, log }
  );
});

test('the source snapshot route answers its deadline and a content lock it cannot get', async (t) => {
  withEnv(t, {
    H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '1000',
    H5P_HOST_MUTATION_WAIT_MS: '300'
  });
  const setup = publishingTenant(t);
  const getFileStream = setup.h5pEditor.libraryManager.getFileStream;
  let hanging;
  let hang = true;
  let entered;
  let hashing = new Promise((resolve) => {
    entered = resolve;
  });
  setup.h5pEditor.libraryManager.getFileStream = async (library, file) => {
    if (hang && library.machineName === 'H5P.Text') {
      hanging = new PassThrough();
      entered();
      return hanging;
    }
    return getFileStream(library, file);
  };
  await withHost(
    async (port) => {
      // Its hashing never finishes: the deadline answers it.
      const late = await sourceSnapshotOf(port);
      assert.equal(late.status, 503, late.body);
      assert.equal(json(late).code, 'publication-export-timeout');

      // A mutation's snapshot holds the exclusive content lock meanwhile:
      // the route waits for it no longer than a mutation would.
      hashing = new Promise((resolve) => {
        entered = resolve;
      });
      const mutation = setBookIdOf(
        port,
        { bookId: 'new' },
        {
          'if-match': await contentRevision(setup.content, '1'),
          'x-source-snapshot': 'want'
        }
      );
      await hashing;
      const locked = await sourceSnapshotOf(port);
      assert.equal(locked.status, 503, locked.body);
      assert.equal(json(locked).code, 'content-locked');
      assert.ok(locked.headers['retry-after']);
      // Released, the mutation's snapshot runs to its end.
      hang = false;
      hanging.end();
      const answered = await mutation;
      assert.equal(answered.status, 200, answered.body);
      assert.equal(json(answered).sourceSnapshotError, undefined);
      assert.ok(json(answered).sourceSnapshot, answered.body);
      assert.match(json(answered).sourceSnapshot.sourceSnapshotToken, /^sst2:/);
    },
    { tenant: setup.tenant }
  );
});

test('a source snapshot whose deadline passes while its content lock is given back answers the timeout', async (t) => {
  withEnv(t, { H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '1000' });
  const setup = publishingTenant(t);
  // The shared lock of the next acquisition gives its lock file back only
  // once the test lets it: the snapshot itself is read in time.
  const processLock = require('../build/src/process-lock');
  const acquire = processLock.default;
  let armed = false;
  let releasing;
  const released = new Promise((resolve) => {
    releasing = resolve;
  });
  let letRelease;
  const gate = new Promise((resolve) => {
    letRelease = resolve;
  });
  processLock.default = async (...args) => {
    const held = await acquire(...args);
    if (!armed || args[1]?.mode !== 'shared') return held;
    armed = false;
    const release = held.release;
    held.release = async () => {
      releasing(Date.now());
      await gate;
      return release();
    };
    return held;
  };
  t.after(() => {
    processLock.default = acquire;
    letRelease();
  });
  await withHost(
    async (port) => {
      const requests = [];
      try {
        armed = true;
        const started = Date.now();
        const { request, reply } = openGet(
          port,
          `${CORE}/api/v1/content/1/source-snapshot`,
          auth
        );
        requests.push(request);
        const releasedAt = await within(
          released,
          'the snapshot never reached the release of its lock'
        );
        // Read well before the deadline, or this would test nothing new.
        assert.ok(
          releasedAt - started < 700,
          `read in ${releasedAt - started} ms`
        );
        // The host's timer started before the release was entered, so this
        // is past its deadline whenever the request reached it.
        await new Promise((resolve) =>
          setTimeout(resolve, releasedAt + 1300 - Date.now())
        );
        letRelease();
        const late = await within(reply, 'the snapshot was not answered');
        assert.equal(late.status, 503, late.body);
        assert.equal(json(late).code, 'publication-export-timeout');
        assert.equal(late.headers['retry-after'], '30');
      } finally {
        requests.forEach((request) => request.destroy());
      }
      // Its slot and lock came back with the answer: a writer gets the
      // exclusive lock, which a reader left registered would withhold.
      await within(
        withContentLock(setup.content, async () => undefined, {
          mode: 'exclusive',
          waitMs: 5000
        }),
        'the content lock was not given back'
      );
      assert.equal((await sourceSnapshotOf(port)).status, 200);
    },
    { tenant: setup.tenant }
  );
});
