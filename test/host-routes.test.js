const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');

const createHostApp = require('../build/src/app').default;
const {
  transactionalContentStorage,
  contentRevision,
  withContentLock
} = require('../build/src/content-transactions');
const { tmpDir, withEnv } = require('./helpers');
const {
  CORE,
  appRoot,
  auth,
  log,
  multipart,
  rawGet,
  rawSend,
  stubTenants,
  withHost
} = require('./host');

// The library a save of new content names: the book root, the only one the
// save routes create (src/root-library.ts). The stub storage below records
// no `mainLibrary`, so the saves that follow name it too.
const BOOK = 'VMB.InteractiveBook 1.8';

// What h5p-server throws for an unknown content id: an H5pError whose message
// is an internal error id, with the HTTP status beside it.
function missingContent(contentId) {
  return Object.assign(
    new Error(
      `content-file-missing (filename: h5p.json, contentId: ${contentId})`
    ),
    { httpStatusCode: 404 }
  );
}

// A tenant whose editor really writes content to a temp directory, so the
// PATCH route's size accounting can be observed end to end. The "editor" and
// "player" are stubs of the h5p-server methods the content routes call, but
// the storage under them is the real transactional proxy the tenant factory
// installs, so a save inside a content transaction lands in the transaction's
// staging directory and only becomes visible when it commits.
function writingTenant(t) {
  const dataRoot = tmpDir(t, 'host-data-');
  const root = path.join(dataRoot, 'dev1');
  const content = path.join(root, 'content');
  fs.mkdirSync(content, { recursive: true });
  const contentStorage = transactionalContentStorage(content);
  const user = { id: 'dev1', name: 'dev', type: 'local', email: 'a@b.c' };
  let nextId = 7;
  const directory = (id) => path.join(content, String(id));
  const exists = (id) =>
    fs.existsSync(path.join(directory(id), 'content.json'));
  // Inside a transaction the proxy substitutes the transaction's own id.
  const write = async (id, params, metadata) =>
    String(
      await contentStorage.addContent(
        metadata || {},
        params,
        user,
        id || String(nextId++)
      )
    );
  const h5pEditor = {
    contentStorage,
    libraryManager: {
      getSemantics: async () => [],
      // What `GET …/edit` compares the stored content's libraries with.
      listInstalledLibraries: async () => ({
        'H5P.Column': [
          {
            machineName: 'H5P.Column',
            majorVersion: 1,
            minorVersion: 18,
            patchVersion: 3
          }
        ],
        // The book root new content opens on: the newest of these.
        'VMB.InteractiveBook': [6, 8].map((minorVersion) => ({
          machineName: 'VMB.InteractiveBook',
          majorVersion: 1,
          minorVersion,
          patchVersion: 0
        }))
      })
    },
    async saveOrUpdateContentReturnMetaData(id, params, metadata) {
      return { id: await write(id, params, metadata), metadata };
    },
    async saveOrUpdateContent(id, params, metadata) {
      return write(id, params, metadata);
    },
    async render(_id, _language, renderUser) {
      return {
        scripts: [],
        styles: [],
        integration: { user: { name: renderUser.name } }
      };
    },
    async getContent(id) {
      if (!exists(id)) throw missingContent(id);
      return {
        h5p: { title: 'Book' },
        library: 'H5P.Column 1.18',
        params: { params: {}, metadata: {} }
      };
    },
    async deleteContent(id) {
      if (!exists(id)) throw missingContent(id);
      fs.rmSync(directory(id), { recursive: true, force: true });
    },
    async exportContent(id, stream) {
      if (!exists(id)) throw missingContent(id);
      stream.end('h5p');
    }
  };
  const h5pPlayer = {
    async render(id) {
      if (!exists(id)) throw missingContent(id);
      return { integration: {}, scripts: [], styles: [], contentId: id };
    }
  };
  return {
    dataRoot,
    root,
    tenant: {
      rootPath: root,
      context: {
        language_code: 'en',
        paths: { content, tmp: path.join(root, 'tmp') },
        h5pEditor,
        h5pPlayer
      }
    }
  };
}

test('the edit and render routes reject a traversal content id', async () => {
  await withHost(async (port) => {
    for (const id of ['..', '%2e%2e', '.', 'abc']) {
      const edit = await rawGet(
        port,
        `${CORE}/api/v1/content/${id}/edit`,
        auth
      );
      assert.equal(edit.status, 400, `edit ${id}`);
      const render = await rawGet(
        port,
        `${CORE}/api/v1/content/${id}/render`,
        auth
      );
      assert.equal(render.status, 400, `render ${id}`);
    }
  });
});

test('new content opens on the newest installed book root, whatever EDITOR_DEFAULT_LIBRARY says', async (t) => {
  withEnv(t, { EDITOR_DEFAULT_LIBRARY: 'H5P.Column 1.18' });
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const fresh = await rawGet(port, `${CORE}/api/v1/content/new/edit`, auth);
      assert.equal(fresh.status, 200, fresh.body);
      assert.equal(
        JSON.parse(fresh.body).h5p.library,
        'VMB.InteractiveBook 1.8'
      );

      // An existing item still reflects its own stored library.
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: 'VMB.InteractiveBook 1.6',
          params: { content: 'x' },
          metadata: { title: 'Book' }
        },
        auth
      );
      assert.equal(created.status, 200, created.body);
      const { contentId } = JSON.parse(created.body);
      const existing = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.equal(existing.status, 200, existing.body);
      assert.equal(JSON.parse(existing.body).h5p.library, 'H5P.Column 1.18');
    },
    { tenant }
  );
});

test('new content without an installed book root is refused with rootLibraryUnavailable', async (t) => {
  const { tenant } = writingTenant(t);
  tenant.context.h5pEditor.libraryManager.listInstalledLibraries =
    async () => ({
      'H5P.InteractiveBook': [
        {
          machineName: 'H5P.InteractiveBook',
          majorVersion: 1,
          minorVersion: 15
        }
      ]
    });
  await withHost(
    async (port) => {
      const fresh = await rawGet(port, `${CORE}/api/v1/content/new/edit`, auth);
      assert.equal(fresh.status, 503, fresh.body);
      const body = JSON.parse(fresh.body);
      assert.equal(body.code, 'rootLibraryUnavailable');
      assert.match(body.error, /VMB\.InteractiveBook is not installed/);
      // The editor page words this text by its exact English (its `t`).
      assert.ok(
        fs
          .readFileSync(path.join(appRoot, 'web/host-language.js'), 'utf8')
          .includes(`'${body.error}':`),
        'web/host-language.js translates the message'
      );
    },
    { tenant }
  );
});

test('a new content or a generated one on another root library is refused, nothing written', async (t) => {
  const { tenant } = writingTenant(t);
  const { content } = tenant.context.paths;
  await withHost(
    async (port) => {
      const before = fs.readdirSync(content).sort();
      const key = '0c9d6a52-3f1e-4b7a-9c2d-5e8f1a3b7c40';
      for (const [method, route, library, headers] of [
        ['PATCH', 'content/new', 'H5P.InteractiveBook 1.15', auth],
        ['PATCH', 'content/new', 'H5P.Column 1.18', auth],
        // A lower-cased machine name is another library.
        ['PATCH', 'content/new', 'vmb.interactivebook 1.6', auth],
        ['POST', 'generated-content', 'H5P.InteractiveBook 1.15', auth],
        [
          'PATCH',
          'content/new',
          'H5P.InteractiveBook 1.15',
          { ...auth, 'idempotency-key': key }
        ]
      ]) {
        const refused = await rawSend(
          port,
          method,
          `${CORE}/api/v1/${route}`,
          { library, params: {}, metadata: { title: 'Book' } },
          headers
        );
        assert.equal(refused.status, 422, `${route} ${library}`);
        const body = JSON.parse(refused.body);
        assert.equal(body.code, 'rootLibraryNotAllowed');
        assert.match(body.error, /^Only VMB\.InteractiveBook books/);
        assert.match(body.error, /No changes were saved\.$/);
      }
      assert.deepEqual(fs.readdirSync(content).sort(), before);
      // No receipt kept: the same key carries the corrected save.
      const retried = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: 'VMB.InteractiveBook 1.8',
          params: {},
          metadata: { title: 'Book' }
        },
        { ...auth, 'idempotency-key': key }
      );
      assert.equal(retried.status, 200, retried.body);
      const generated = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/generated-content`,
        {
          library: 'VMB.InteractiveBook 1.6',
          params: {},
          metadata: { title: 'Book' }
        },
        auth
      );
      assert.equal(generated.status, 201, generated.body);
      // Not a library name at all stays the request's own error.
      const invalid = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: 'VMB.InteractiveBook', params: {}, metadata: {} },
        auth
      );
      assert.equal(invalid.status, 400, invalid.body);
    },
    { tenant }
  );
});

test('a stored content saves on its own root or the book root, never on a third', async (t) => {
  const { tenant } = writingTenant(t);
  const storage = tenant.context.h5pEditor.contentStorage;
  const { content } = tenant.context.paths;
  const mainLibrary = (id) =>
    JSON.parse(fs.readFileSync(path.join(content, id, 'h5p.json'), 'utf8'))
      .mainLibrary;
  // Stored before the rule, on the stock book.
  await storage.addContent(
    { title: 'Stock', mainLibrary: 'H5P.InteractiveBook' },
    { chapters: [] },
    { id: 'dev1' },
    '42'
  );
  await storage.addContent(
    { title: 'Stock', mainLibrary: 'H5P.InteractiveBook' },
    { chapters: [] },
    { id: 'dev1' },
    '43'
  );
  await withHost(
    async (port) => {
      const save = (id, library, title) =>
        rawSend(
          port,
          'PATCH',
          `${CORE}/api/v1/content/${id}`,
          {
            library,
            params: { chapters: [] },
            // The stub storage keeps the metadata it is given as h5p.json.
            metadata: { title, mainLibrary: library.split(' ')[0] }
          },
          auth
        );
      // Its own root, an upgraded version included.
      for (const library of [
        'H5P.InteractiveBook 1.15',
        'H5P.InteractiveBook 1.16'
      ]) {
        const own = await save('42', library, 'Stock');
        assert.equal(own.status, 200, own.body);
      }
      assert.equal(mainLibrary('42'), 'H5P.InteractiveBook');

      // A third library is refused and changes nothing.
      const third = await save('42', 'H5P.Column 1.18', 'Third');
      assert.equal(third.status, 422, third.body);
      assert.equal(JSON.parse(third.body).code, 'rootLibraryNotAllowed');
      assert.match(
        JSON.parse(third.body).error,
        /this content is H5P\.Column\./
      );
      assert.equal(mainLibrary('42'), 'H5P.InteractiveBook');

      // The book root is always accepted, and then the content is a book.
      const moved = await save('43', 'VMB.InteractiveBook 1.8', 'Book');
      assert.equal(moved.status, 200, moved.body);
      assert.equal(mainLibrary('43'), 'VMB.InteractiveBook');
      const back = await save('43', 'H5P.InteractiveBook 1.15', 'Back');
      assert.equal(back.status, 422, back.body);
      assert.equal(mainLibrary('43'), 'VMB.InteractiveBook');

      // An unknown id is still the content-not-found answer.
      const missing = await save('99', 'H5P.InteractiveBook 1.15', 'Gone');
      assert.equal(missing.status, 404, missing.body);
      assert.equal(JSON.parse(missing.body).code, 'content-not-found');
    },
    { tenant }
  );
});

test('new and stored edit models expose the configured book and per-file limits', async (t) => {
  withEnv(t, {
    H5P_HOST_MAX_BOOK_BYTES: '1000',
    EDITOR_MAX_UPLOAD_BYTES: '500'
  });
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: BOOK, params: {}, metadata: { title: 'Book' } },
        auth
      );
      assert.equal(created.status, 200, created.body);
      for (const id of ['new', JSON.parse(created.body).contentId]) {
        const edit = await rawGet(
          port,
          `${CORE}/api/v1/content/${id}/edit`,
          auth
        );
        assert.equal(edit.status, 200, edit.body);
        assert.deepEqual(JSON.parse(edit.body).uploadLimits, {
          maxBookBytes: 1000,
          maxMediaBytes: 960,
          maxFileBytes: 500
        });
      }
    },
    { tenant }
  );
});

test('the edit model carries the tenant user without an author-placeholder name', async (t) => {
  const { tenant } = writingTenant(t);
  tenant.user = {
    id: 'dev1',
    name: '',
    type: 'local',
    email: 'user@interactive-book-editor.local'
  };
  await withHost(
    async (port) => {
      const fresh = await rawGet(port, `${CORE}/api/v1/content/new/edit`, auth);
      assert.equal(fresh.status, 200, fresh.body);
      assert.equal(JSON.parse(fresh.body).h5p.integration.user.name, '');
    },
    { tenant }
  );
});

test('the H5P AJAX namespace rejects a traversal id before the GPL router', async () => {
  await withHost(async (port) => {
    const encoded = await rawGet(
      port,
      `${CORE}/h5p/content/%2e%2e/secret.png`,
      auth
    );
    assert.equal(encoded.status, 400);
    const literal = await rawGet(
      port,
      `${CORE}/h5p/content/../secret.png`,
      auth
    );
    assert.equal(literal.status, 400);
  });
});

test('the per-viewer state route answers "nothing stored" instead of the GPL router\'s 403', async () => {
  await withHost(async (port) => {
    // What the editor core sends for every field with an "important
    // description" panel (h5peditor.js ns.storage): content id 0, no state.
    const key = `${CORE}/h5p/contentUserData/0/H5P-Blanks-question-important-description-open/0`;
    const read = await rawGet(port, key, auth);
    assert.equal(read.status, 200);
    assert.deepEqual(JSON.parse(read.body), { success: true, data: false });

    const write = await rawSend(port, 'POST', key, { data: 'true' }, auth);
    assert.equal(write.status, 200);
    assert.deepEqual(JSON.parse(write.body), { success: true });

    // Other methods and the rest of the namespace still reach the router.
    const other = await rawSend(port, 'DELETE', key, {}, auth);
    assert.equal(other.status, 599);
    const ajax = await rawGet(port, `${CORE}/h5p/ajax?action=files`, auth);
    assert.equal(ajax.status, 599);
  });
});

test('remote catalogue AJAX actions are rejected before they can make outbound requests', async () => {
  await withHost(async (port) => {
    const metadata = await rawGet(
      port,
      `${CORE}/h5p/ajax?action=content-hub-metadata-cache`,
      auth
    );
    assert.equal(metadata.status, 404);

    for (const action of ['library-install', 'get-content']) {
      const response = await rawSend(
        port,
        'POST',
        `${CORE}/h5p/ajax?action=${action}`,
        {},
        auth
      );
      assert.equal(response.status, 404, action);
    }

    // The editor's local-library AJAX surface remains available.
    const local = await rawGet(
      port,
      `${CORE}/h5p/ajax?action=libraries&machineName=H5P.Column&majorVersion=1&minorVersion=18`,
      auth
    );
    assert.equal(local.status, 599);
  });
});

test('the library list the legacy selector asks for is answered by the host, localized', async () => {
  // What the editor core requests with `hubIsEnabled` off: the action with no
  // library named, which the GPL router only knows per library (400 there).
  const calls = [];
  const h5pEditor = {
    async getContentTypeCache(user, language) {
      calls.push(['cache', user.id, language]);
      const local = (machineName, restricted = false) => ({
        machineName,
        installed: true,
        restricted,
        localMajorVersion: 1,
        localMinorVersion: 18
      });
      return {
        libraries: [
          local('H5P.Column'),
          local('H5P.Questionnaire', true),
          // A catalogue entry that is not installed is never offered.
          { machineName: 'H5P.Remote', installed: false, restricted: false }
        ]
      };
    },
    async getLibraryOverview(uberNames, language) {
      calls.push(['overview', uberNames, language]);
      return uberNames.map((uberName) => ({
        uberName,
        name: uberName.split(' ')[0],
        majorVersion: 1,
        minorVersion: 18,
        title: `${uberName.split(' ')[0].replace('H5P.', '')} (${language})`,
        restricted: false,
        runnable: 1,
        tutorialUrl: ''
      }));
    }
  };
  await withHost(
    async (port) => {
      const list = await rawGet(
        port,
        `${CORE}/h5p/ajax?action=libraries&lang=ru`,
        auth
      );
      assert.equal(list.status, 200);
      assert.deepEqual(JSON.parse(list.body), [
        {
          name: 'H5P.Column',
          majorVersion: 1,
          minorVersion: 18,
          title: 'Column (ru)',
          restricted: false,
          uberName: 'H5P.Column 1.18'
        },
        {
          name: 'H5P.Questionnaire',
          majorVersion: 1,
          minorVersion: 18,
          title: 'Questionnaire (ru)',
          restricted: true,
          uberName: 'H5P.Questionnaire 1.18'
        }
      ]);
      assert.deepEqual(calls, [
        ['cache', 'dev1', 'ru'],
        ['overview', ['H5P.Column 1.18', 'H5P.Questionnaire 1.18'], 'ru']
      ]);

      // The POST variant is the sub-content overview and stays upstream's.
      const post = await rawSend(
        port,
        'POST',
        `${CORE}/h5p/ajax?action=libraries&lang=ru`,
        { libraries: ['H5P.Column 1.18'] },
        auth
      );
      assert.equal(post.status, 599);
    },
    {
      tenant: {
        context: {
          language_code: 'ru',
          paths: { content: '/tmp/dev1/content', tmp: '/tmp/dev1/tmp' },
          h5pEditor
        }
      }
    }
  );
});

test('the host answers only with a valid shared secret', async () => {
  await withHost(async (port) => {
    const anonymous = await rawGet(port, `${CORE}/api/v1/contents`);
    assert.equal(anonymous.status, 401);
    const wrongTenant = await rawGet(port, `${CORE}/api/v1/contents`, {
      'x-h5p-host-secret': 'dev-secret',
      'x-distributor-id': '../escape'
    });
    assert.equal(wrongTenant.status, 400);
  });
});

for (const nodeEnv of [
  undefined,
  '',
  'production',
  'test',
  'staging',
  'Development'
]) {
  test(`a missing secret stops startup with NODE_ENV=${String(nodeEnv)}`, (t) => {
    withEnv(t, { NODE_ENV: nodeEnv, H5P_HOST_SHARED_SECRET: undefined });
    const tenants = stubTenants();
    t.after(() =>
      fs.rmSync(tenants.uploadStagingDirectory, {
        recursive: true,
        force: true
      })
    );
    assert.throws(
      () => createHostApp(appRoot, log, tenants),
      /H5P_HOST_SHARED_SECRET is required unless NODE_ENV=development/
    );
  });
}

test('an empty production secret stops startup', (t) => {
  withEnv(t, { NODE_ENV: 'production', H5P_HOST_SHARED_SECRET: '' });
  const tenants = stubTenants();
  t.after(() =>
    fs.rmSync(tenants.uploadStagingDirectory, { recursive: true, force: true })
  );
  assert.throws(
    () => createHostApp(appRoot, log, tenants),
    /H5P_HOST_SHARED_SECRET is required/
  );
});

for (const [nodeEnv, secret] of [
  ['development', undefined],
  [undefined, 'test-explicit-secret']
]) {
  test(`startup accepts ${secret ? 'an explicit secret without NODE_ENV' : 'the explicit development fallback'}`, (t) => {
    withEnv(t, { NODE_ENV: nodeEnv, H5P_HOST_SHARED_SECRET: secret });
    const tenants = stubTenants();
    t.after(() =>
      fs.rmSync(tenants.uploadStagingDirectory, {
        recursive: true,
        force: true
      })
    );
    assert.doesNotThrow(() => createHostApp(appRoot, log, tenants));
  });
}

// The secret is compared with the raw header bytes: a value a header cannot
// carry unchanged would make every request a 401 instead of a startup error.
for (const [label, secret] of [
  ['a Cyrillic letter', 'secret-с-кириллицей'],
  ['a space', 'two words'],
  ['a trailing space', 'secret '],
  ['a tab', 'tab\tsecret'],
  ['a non-breaking space', 'nb\u00a0space']
]) {
  test(`a secret holding ${label} stops startup`, (t) => {
    withEnv(t, { NODE_ENV: 'production', H5P_HOST_SHARED_SECRET: secret });
    const tenants = stubTenants();
    t.after(() =>
      fs.rmSync(tenants.uploadStagingDirectory, {
        recursive: true,
        force: true
      })
    );
    assert.throws(
      () => createHostApp(appRoot, log, tenants),
      /H5P_HOST_SHARED_SECRET must be printable ASCII without spaces/
    );
  });
}

test('a printable ASCII secret is accepted', (t) => {
  withEnv(t, { NODE_ENV: 'production', H5P_HOST_SHARED_SECRET: 'test-secret' });
  const tenants = stubTenants();
  t.after(() =>
    fs.rmSync(tenants.uploadStagingDirectory, { recursive: true, force: true })
  );
  assert.doesNotThrow(() => createHostApp(appRoot, log, tenants));
});

test('the correlation id is echoed even on a request rejected before a tenant is resolved', async () => {
  await withHost(async (port) => {
    const rejected = await rawGet(port, `${CORE}/api/v1/contents`, {
      'x-request-id': 'browser-req-1'
    });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers['x-request-id'], 'browser-req-1');

    const badPath = await rawGet(port, `${CORE}/%2e%2e/escape`, {
      'x-h5p-host-secret': 'dev-secret',
      'x-request-id': 'browser-req-2'
    });
    assert.equal(badPath.status, 400);
    assert.equal(badPath.headers['x-request-id'], 'browser-req-2');
  });
});

test('a system error code never makes an internal 500 message public', async () => {
  const systemError = Object.assign(
    new Error("ENOENT: no such file, open '/private/secret/data.json'"),
    { code: 'ENOENT' }
  );
  await withHost(
    async (port) => {
      const response = await rawGet(port, '/ready');
      assert.equal(response.status, 500, response.body);
      assert.deepEqual(JSON.parse(response.body), {
        error: 'Editor service request failed.'
      });
    },
    {
      readiness: async () => {
        throw systemError;
      }
    }
  );
});

test('readiness reports provisioning state; health only reports liveness', async () => {
  await withHost(async (port) => {
    const health = await rawGet(port, '/health');
    assert.equal(health.status, 200);
    const ready = await rawGet(port, '/ready');
    assert.equal(ready.status, 200);
    const body = JSON.parse(ready.body);
    assert.equal(body.libraryCount, 144);
    // The embedder compares this with the version it was built against.
    assert.equal(body.contractVersion, 12);
    // No H5P_HOST_ALLOWED_PARENTS configured: `frame-ancestors 'self'` only.
    assert.deepEqual(body.allowedParents, []);
  });

  await withHost(
    async (port) => {
      const ready = await rawGet(port, '/ready');
      assert.equal(ready.status, 503, 'no libraries means not ready');
      assert.equal(JSON.parse(ready.body).status, 'not-ready');
    },
    {
      readiness: {
        ready: false,
        libraryCount: 0,
        librariesPath: '/tmp/libs',
        storageWritable: true
      }
    }
  );
});

// The page policy is pinned as a whole string; why `base-uri` is `'self'`
// rather than `'none'` is checked in a browser by
// test/browser/core-runtime.test.js.
test('every response pins who may frame this service', async () => {
  await withHost(async (port) => {
    const { headers } = await rawGet(port, '/health');
    assert.equal(
      headers['content-security-policy'],
      "frame-ancestors 'self'; base-uri 'self'; object-src 'none'"
    );
    assert.equal(headers['x-content-type-options'], 'nosniff');
  });
});

test('a configured parent allowlist pins who the editor page may talk to', async (t) => {
  withEnv(t, { H5P_HOST_ALLOWED_PARENTS: 'https://shelf.example' });
  await withHost(async (port) => {
    const { headers } = await rawGet(port, '/health');
    assert.equal(
      headers['content-security-policy'],
      "frame-ancestors https://shelf.example; base-uri 'self'; object-src 'none'"
    );

    // The page echoes `parentOrigin` back as its postMessage target, so an
    // origin outside the allowlist must never be served.
    const foreign = await rawGet(
      port,
      `${CORE}/editor/5?parentOrigin=https%3A%2F%2Fevil.test`,
      auth
    );
    assert.equal(foreign.status, 400);

    const allowed = await rawGet(
      port,
      `${CORE}/editor/5?parentOrigin=https%3A%2F%2Fshelf.example`,
      auth
    );
    assert.equal(allowed.status, 200);
    // The editor page itself carries the page policy, not just the probes.
    assert.equal(
      allowed.headers['content-security-policy'],
      "frame-ancestors https://shelf.example; base-uri 'self'; object-src 'none'"
    );

    // Readiness advertises the same allowlist so an embedder on a sibling
    // origin can confirm at boot that it is actually permitted to frame this.
    const ready = await rawGet(port, `${CORE}/api/v1/readiness`, auth);
    assert.deepEqual(JSON.parse(ready.body).allowedParents, [
      'https://shelf.example'
    ]);
  });
});

test('CSP and readiness use the same normalized and deduplicated parent origins', async (t) => {
  withEnv(t, {
    H5P_HOST_ALLOWED_PARENTS: [
      'https://SHELF.example:443/editor',
      'https://shelf.example/another path',
      ' http://localhost:8080/path '
    ].join(',')
  });
  await withHost(async (port) => {
    const ready = await rawGet(port, '/ready');
    assert.equal(
      ready.headers['content-security-policy'],
      "frame-ancestors https://shelf.example http://localhost:8080; base-uri 'self'; object-src 'none'"
    );
    assert.deepEqual(JSON.parse(ready.body).allowedParents, [
      'https://shelf.example',
      'http://localhost:8080'
    ]);
    const rejected = await rawGet(
      port,
      `${CORE}/editor/5?parentOrigin=https%3A%2F%2Fevil.example`,
      auth
    );
    assert.equal(rejected.status, 400);
    const allowed = await rawGet(
      port,
      `${CORE}/editor/5?parentOrigin=https%3A%2F%2Fshelf.example`,
      auth
    );
    assert.equal(allowed.status, 200);
  });
});

// Dropping such an entry would leave the allowlist empty, and an empty
// allowlist accepts every parentOrigin — the opposite of what was configured.
for (const entry of [
  '*',
  'shelf.example',
  'https://shelf.example https://evil.example',
  'https://*.example',
  'ftp://files.example',
  'file:///tmp/parent',
  'data:text/plain;base64;parent',
  'blob:https://evil.example/id'
]) {
  test(`a parent allowlist entry that is not an HTTP(S) origin stops startup (${entry})`, (t) => {
    withEnv(t, {
      H5P_HOST_ALLOWED_PARENTS: `https://shelf.example,${entry}`,
      H5P_HOST_SHARED_SECRET: 'test-explicit-secret'
    });
    const tenants = stubTenants();
    t.after(() =>
      fs.rmSync(tenants.uploadStagingDirectory, {
        recursive: true,
        force: true
      })
    );
    assert.throws(
      () => createHostApp(appRoot, log, tenants),
      (error) =>
        error instanceof Error &&
        error.message.startsWith('H5P_HOST_ALLOWED_PARENTS:') &&
        error.message.includes(entry)
    );
  });
}

// A tenant whose player renders any id, for the render route's own guards.
function renderingTenant() {
  return {
    context: {
      language_code: 'en',
      paths: { content: '/tmp/dev1/content', tmp: '/tmp/dev1/tmp' },
      h5pPlayer: {
        async render(id) {
          return { integration: {}, scripts: [], styles: [], contentId: id };
        }
      }
    }
  };
}

test('the player page takes a parentOrigin only from the allowlist', async (t) => {
  withEnv(t, { H5P_HOST_ALLOWED_PARENTS: 'https://spa.example' });
  await withHost(
    async (port) => {
      const render = (query) =>
        rawGet(port, `${CORE}/api/v1/content/5/render${query}`, auth);
      // The preview bridge posts to `parentOrigin`, so a foreign or
      // unparseable one is refused like the editor's.
      for (const query of [
        '?parentOrigin=https%3A%2F%2Fevil.test',
        '?parentOrigin=not%20a%20url',
        // Repeated, it parses as an array; the page would use the first.
        '?parentOrigin=https%3A%2F%2Fevil.test&parentOrigin=https%3A%2F%2Fspa.example'
      ]) {
        const refused = await render(query);
        assert.equal(refused.status, 400, query);
        assert.equal(
          JSON.parse(refused.body).error,
          'Parent origin is not allowed.'
        );
      }
      const allowed = await render('?parentOrigin=https%3A%2F%2Fspa.example');
      assert.equal(allowed.status, 200, allowed.body);
      assert.match(allowed.body, /\/h5p-editor-core\/web\/player-bridge\.js/);
      assert.equal(
        allowed.headers['content-security-policy'],
        "frame-ancestors https://spa.example; base-uri 'self'; object-src 'none'"
      );
      // A preview without the parameter still opens.
      assert.equal((await render('')).status, 200);
    },
    { tenant: renderingTenant() }
  );
});

test('with no allowlist the player page takes any parentOrigin', async () => {
  await withHost(
    async (port) => {
      const response = await rawGet(
        port,
        `${CORE}/api/v1/content/5/render?parentOrigin=https%3A%2F%2Fany.test`,
        auth
      );
      assert.equal(response.status, 200, response.body);

      const bridge = await rawGet(port, `${CORE}/web/player-bridge.js`, auth);
      assert.equal(bridge.status, 200);
      assert.match(bridge.headers['content-type'], /javascript/);
      assert.match(bridge.body, /h5p-player-host/);
    },
    { tenant: renderingTenant() }
  );
});

test('the editor save takes the flat body shape and reports the size delta', async (t) => {
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: { content: 'x'.repeat(100) },
          metadata: { title: 'Book' }
        },
        auth
      );
      assert.equal(created.status, 200, created.body);
      const first = JSON.parse(created.body);
      assert.match(first.contentId, /^\d+$/);
      assert.equal(first.metadata.title, 'Book');
      assert.ok(first.savedBytes > 100, 'the written content is measured');
      assert.equal(
        first.deltaBytes,
        first.savedBytes,
        'new content: delta = size'
      );

      // Saving a smaller revision of the same content yields a negative delta.
      const updated = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${first.contentId}`,
        {
          library: BOOK,
          params: { content: 'x' },
          metadata: { title: 'Book' }
        },
        auth
      );
      assert.equal(updated.status, 200, updated.body);
      const second = JSON.parse(updated.body);
      assert.equal(second.contentId, first.contentId);
      assert.ok(second.savedBytes < first.savedBytes);
      assert.equal(second.deltaBytes, second.savedBytes - first.savedBytes);

      // The contract is a flat { library, params, metadata } body; the nested
      // `params.params` wrapper is rejected with a 400.
      const nested = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { params: { params: {}, metadata: {} } },
        auth
      );
      assert.equal(nested.status, 400);
      const undefinedId = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/undefined`,
        { library: 'x', params: {}, metadata: {} },
        auth
      );
      assert.equal(undefinedId.status, 400);
    },
    { tenant }
  );
});

test('an editor save or a generation gives a new book an id that later saves keep', async (t) => {
  const { tenant } = writingTenant(t);
  const { content } = tenant.context.paths;
  const stored = (id) =>
    JSON.parse(fs.readFileSync(path.join(content, id, 'h5p.json'), 'utf8'))
      .authorComments;
  const save = async (port, target, metadata, route = 'PATCH') => {
    const response =
      route === 'PATCH'
        ? await rawSend(
            port,
            'PATCH',
            `${CORE}/api/v1/content/${target}`,
            { library: BOOK, params: {}, metadata },
            auth
          )
        : await rawSend(
            port,
            'POST',
            `${CORE}/api/v1/generated-content`,
            { library: BOOK, params: {}, metadata },
            auth
          );
    assert.ok(response.status < 300, response.body);
    return JSON.parse(response.body).contentId;
  };
  const uuid =
    '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  await withHost(
    async (port) => {
      const created = await save(port, 'new', { title: 'Book' });
      const entry = stored(created);
      assert.match(entry, new RegExp(`^@id=${uuid};$`));

      // The editor form still holds the metadata it was opened with, so the
      // next save names no id: the stored one is kept, after the author's text.
      await save(port, created, {
        title: 'Book',
        authorComments: 'popup=true;'
      });
      assert.equal(stored(created), `popup=true;\n${entry}`);
      await save(port, created, { title: 'Book' });
      assert.equal(stored(created), entry);
      // An id the author wrote is theirs to change, stored in the canonical
      // form every reader finds: "@id=", lower case, a line of its own.
      const upper = '4D682A53-7E2E-4DD6-8314-D17719E5D3DC';
      await save(port, created, {
        title: 'Book',
        authorComments: `note @ID=${upper};@popup=true;`
      });
      assert.equal(
        stored(created),
        `note\n@id=${upper.toLowerCase()};\n@popup=true;`
      );
      // An invalid one (not a UUID, or several) is kept as it is, for the
      // embedder to report: the save cannot tell which book was meant.
      await save(port, created, {
        title: 'Book',
        authorComments: '@id=other;'
      });
      assert.equal(stored(created), '@id=other;');
      await save(port, created, { title: 'Book', authorComments: entry });
      assert.equal(stored(created), entry);

      // The author's comments come first, and every new book gets its own id.
      const generated = await save(
        port,
        null,
        { title: 'Docx', authorComments: 'From a .docx  \n' },
        'POST'
      );
      assert.match(
        stored(generated),
        new RegExp(`^From a \\.docx\\n@id=${uuid};$`)
      );
      assert.notEqual(stored(generated).slice(-37), entry.slice(-37));
      const named = await save(port, 'new', {
        title: 'Book',
        authorComments: '@id=4d682a53-7e2e-4dd6-8314-d17719e5d3dc;'
      });
      assert.equal(stored(named), '@id=4d682a53-7e2e-4dd6-8314-d17719e5d3dc;');

      // Author comments with no room left for the id refuse the save rather
      // than store a new book without one, or drop a stored book's: 5000
      // characters at most, of which "\n@id=<uuid>;" takes 42 — a new id or
      // the stored one alike.
      const before = fs.readdirSync(content).sort();
      for (const [target, length] of [
        ['new', 4959],
        [created, 4959]
      ]) {
        const refused = await rawSend(
          port,
          'PATCH',
          `${CORE}/api/v1/content/${target}`,
          {
            library: BOOK,
            params: {},
            metadata: { title: 'Book', authorComments: 'x'.repeat(length) }
          },
          auth
        );
        assert.equal(refused.status, 422, refused.body);
        assert.equal(JSON.parse(refused.body).code, 'author-comments-too-long');
      }
      assert.deepEqual(fs.readdirSync(content).sort(), before);
      assert.equal(stored(created), entry);
      await save(port, created, {
        title: 'Book',
        authorComments: 'x'.repeat(4958)
      });
      assert.equal(stored(created), `${'x'.repeat(4958)}\n${entry}`);

      // A book stored before ids were given out (or imported without one)
      // gets its own new id from the next editor save, which later saves
      // keep; author comments that leave no room for it refuse that save.
      await tenant.context.h5pEditor.contentStorage.addContent(
        { title: 'Old', authorComments: 'x'.repeat(4959) },
        {},
        { id: 'dev1' },
        '42'
      );
      const tooLong = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/42`,
        {
          library: BOOK,
          params: {},
          metadata: { title: 'Old', authorComments: 'x'.repeat(4959) }
        },
        auth
      );
      assert.equal(tooLong.status, 422, tooLong.body);
      assert.equal(JSON.parse(tooLong.body).code, 'author-comments-too-long');
      assert.equal(stored('42'), 'x'.repeat(4959));
      await save(port, '42', { title: 'Old' });
      const given = stored('42');
      assert.match(given, new RegExp(`^@id=${uuid};$`));
      assert.notEqual(given, entry);
      await save(port, '42', { title: 'Old', authorComments: 'popup=true;' });
      assert.equal(stored('42'), `popup=true;\n${given}`);
    },
    { tenant }
  );
});

test('a replayed editor save of a book without an id answers the id it gave the first time', async (t) => {
  const { tenant } = writingTenant(t);
  const { content } = tenant.context.paths;
  const stored = () =>
    JSON.parse(fs.readFileSync(path.join(content, '42', 'h5p.json'), 'utf8'))
      .authorComments;
  await tenant.context.h5pEditor.contentStorage.addContent(
    { title: 'Old' },
    {},
    { id: 'dev1' },
    '42'
  );
  const key = '6f0f2b1e-8f4c-4b8e-9d3a-2c1e5a7b9d10';
  await withHost(
    async (port) => {
      const send = () =>
        rawSend(
          port,
          'PATCH',
          `${CORE}/api/v1/content/42`,
          {
            library: BOOK,
            params: {},
            metadata: { title: 'Old' }
          },
          { ...auth, 'idempotency-key': key }
        );
      const first = await send();
      assert.equal(first.status, 200, first.body);
      const given = stored();
      assert.match(given, /^@id=[0-9a-f-]{36};$/);
      assert.equal(JSON.parse(first.body).metadata.authorComments, given);
      // The replay repeats the recorded answer: no second save draws
      // another id over the first.
      const replay = await send();
      assert.equal(replay.status, 200, replay.body);
      assert.deepEqual(JSON.parse(replay.body), JSON.parse(first.body));
      assert.equal(stored(), given);
    },
    { tenant }
  );
});

test('POST book-id sets a stored book id under If-Match, idempotently', async (t) => {
  const { tenant } = writingTenant(t);
  const { content } = tenant.context.paths;
  const storage = tenant.context.h5pEditor.contentStorage;
  const stored = () =>
    JSON.parse(fs.readFileSync(path.join(content, '42', 'h5p.json'), 'utf8'))
      .authorComments;
  const params = { text: 'kept as it is' };
  await storage.addContent(
    { title: 'Book', authorComments: 'note @id=not-a-uuid;@popup=true;' },
    params,
    { id: 'dev1' },
    '42'
  );
  const restored = '4d682a53-7e2e-4dd6-8314-d17719e5d3dc';
  await withHost(
    async (port) => {
      const setBookId = (body, headers = {}, id = '42') =>
        rawSend(port, 'POST', `${CORE}/api/v1/content/${id}/book-id`, body, {
          ...auth,
          ...headers
        });
      const revision = () => contentRevision(content, '42');

      // `new` draws a fresh id over the invalid one, where it stood.
      const key = crypto.randomUUID();
      const before = await revision();
      const renewed = await setBookId(
        { bookId: 'new' },
        { 'if-match': before, 'idempotency-key': key }
      );
      assert.equal(renewed.status, 200, renewed.body);
      const answer = JSON.parse(renewed.body);
      assert.deepEqual(Object.keys(answer).sort(), [
        'bookId',
        'contentId',
        'deltaBytes',
        'operationId',
        'revision',
        'savedBytes'
      ]);
      assert.equal(answer.contentId, '42');
      assert.equal(answer.operationId, key);
      assert.match(answer.bookId, /^[0-9a-f-]{36}$/);
      assert.equal(answer.revision, await revision());
      assert.notEqual(answer.revision, before);
      assert.equal(stored(), `note\n@id=${answer.bookId};\n@popup=true;`);
      assert.deepEqual(
        JSON.parse(
          fs.readFileSync(path.join(content, '42', 'content.json'), 'utf8')
        ),
        params
      );
      // A replay answers the id drawn the first time; the same key with
      // another body is another operation.
      const replay = await setBookId(
        { bookId: 'new' },
        { 'if-match': before, 'idempotency-key': key }
      );
      assert.deepEqual(JSON.parse(replay.body), answer);
      const reused = await setBookId(
        { bookId: restored },
        { 'if-match': before, 'idempotency-key': key }
      );
      assert.equal(reused.status, 409, reused.body);

      // A stale revision is refused like a save over changed content.
      const stale = await setBookId(
        { bookId: restored },
        { 'if-match': before }
      );
      assert.equal(stale.status, 409, stale.body);
      assert.equal(stored(), `note\n@id=${answer.bookId};\n@popup=true;`);

      // A UUID restores that id, lower-cased; the metadata route then
      // answers it with the revision it belongs to.
      const set = await setBookId(
        { bookId: restored.toUpperCase() },
        { 'if-match': answer.revision }
      );
      assert.equal(set.status, 200, set.body);
      assert.equal(JSON.parse(set.body).bookId, restored);
      assert.equal(stored(), `note\n@id=${restored};\n@popup=true;`);
      const metadata = JSON.parse(
        (await rawGet(port, `${CORE}/api/v1/content/42/metadata`, auth)).body
      );
      assert.equal(metadata.bookId, restored);
      assert.equal(metadata.revision, JSON.parse(set.body).revision);
      // Setting the id a book already has writes nothing new.
      const same = await setBookId({ bookId: restored });
      assert.equal(same.status, 200, same.body);
      assert.equal(JSON.parse(same.body).revision, metadata.revision);

      // Refusals change nothing.
      const current = await revision();
      for (const body of [
        {},
        { bookId: 'keep' },
        { bookId: 'not-a-uuid' },
        { bookId: '00000000-0000-0000-0000-000000000000' },
        { bookId: 42 }
      ]) {
        const refused = await setBookId(body);
        assert.equal(refused.status, 400, refused.body);
        assert.equal(JSON.parse(refused.body).code, 'invalid-book-id');
      }
      assert.equal((await setBookId({ bookId: 'new' }, {}, '987')).status, 404);
      assert.equal((await setBookId({ bookId: 'new' }, {}, 'new')).status, 400);
      assert.equal(await revision(), current);

      // Author comments with no room for the id refuse the write.
      await storage.addContent(
        { title: 'Long', authorComments: 'x'.repeat(4959) },
        {},
        { id: 'dev1' },
        '43'
      );
      const long = await setBookId({ bookId: 'new' }, {}, '43');
      assert.equal(long.status, 422, long.body);
      assert.equal(JSON.parse(long.body).code, 'author-comments-too-long');
    },
    { tenant }
  );
});

test('the edit model and the save answer carry the stored book id', async (t) => {
  const { tenant } = writingTenant(t);
  const { content } = tenant.context.paths;
  const editor = tenant.context.h5pEditor;
  // The fake editor answers empty metadata; the bridge's `ready` needs what
  // is stored.
  const getContent = editor.getContent;
  editor.getContent = async (id) => ({
    ...(await getContent(id)),
    params: {
      params: {},
      metadata: JSON.parse(
        fs.readFileSync(path.join(content, id, 'h5p.json'), 'utf8')
      )
    }
  });
  const id = '4d682a53-7e2e-4dd6-8314-d17719e5d3dc';
  await withHost(
    async (port) => {
      const saved = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: {},
          metadata: {
            title: 'Book',
            authorComments: `@ID=${id.toUpperCase()};`
          }
        },
        auth
      );
      assert.equal(saved.status, 200, saved.body);
      const answer = JSON.parse(saved.body);
      assert.equal(answer.bookId, id);
      const edit = JSON.parse(
        (
          await rawGet(
            port,
            `${CORE}/api/v1/content/${answer.contentId}/edit`,
            auth
          )
        ).body
      );
      assert.equal(edit.bookId, id);
      assert.equal(edit.revision, answer.revision);
      // An invalid id is no id to the embedder.
      const invalid = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${answer.contentId}`,
        {
          library: BOOK,
          params: {},
          metadata: { title: 'Book', authorComments: '@id=a; @id=b;' }
        },
        auth
      );
      assert.equal(JSON.parse(invalid.body).bookId, null);
      const reopened = JSON.parse(
        (
          await rawGet(
            port,
            `${CORE}/api/v1/content/${answer.contentId}/edit`,
            auth
          )
        ).body
      );
      assert.equal(reopened.bookId, null);
    },
    { tenant }
  );
});

test('the content listing names each valid book id, null for content without one', async (t) => {
  const { tenant } = writingTenant(t);
  const storage = tenant.context.h5pEditor.contentStorage;
  await storage.addContent(
    {
      title: 'Named',
      authorComments: 'popup=true;\n@id=4D682A53-7E2E-4DD6-8314-D17719E5D3DC;'
    },
    {},
    { id: 'dev1' },
    '41'
  );
  await storage.addContent(
    { title: 'Invalid', authorComments: '@id=book-1;' },
    {},
    { id: 'dev1' },
    '44'
  );
  await storage.addContent({ title: 'Old' }, {}, { id: 'dev1' }, '42');
  await storage.addContent(
    { title: 'Note', authorComments: 'no id here' },
    {},
    { id: 'dev1' },
    '43'
  );
  await withHost(
    async (port) => {
      const listed = await rawGet(port, `${CORE}/api/v1/contents`, auth);
      assert.equal(listed.status, 200, listed.body);
      const byId = Object.fromEntries(
        JSON.parse(listed.body).content.map((item) => [item.id, item])
      );
      assert.equal(byId['41'].bookId, '4d682a53-7e2e-4dd6-8314-d17719e5d3dc');
      assert.equal(byId['42'].bookId, null);
      assert.equal(byId['43'].bookId, null);
      assert.equal(byId['44'].bookId, null, 'not a UUID');
      assert.deepEqual(Object.keys(byId['41']).sort(), [
        'bookId',
        'id',
        'mainLibrary',
        'title',
        'updatedAt'
      ]);
    },
    { tenant }
  );
});

test('the content listing dates an item by its content.json, which every save rewrites', async (t) => {
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: { content: 'x' },
          metadata: { title: 'Dated' }
        },
        auth
      );
      assert.equal(created.status, 200, created.body);
      const { contentId } = JSON.parse(created.body);
      // h5p-server rewrites content.json in place: the file moves, the
      // directory's own mtime does not. Make the two disagree on purpose.
      const directory = path.join(tenant.context.paths.content, contentId);
      const savedAt = new Date('2026-01-02T03:04:05.000Z');
      fs.utimesSync(path.join(directory, 'content.json'), savedAt, savedAt);
      const listed = await rawGet(port, `${CORE}/api/v1/contents`, auth);
      assert.equal(listed.status, 200, listed.body);
      const [item] = JSON.parse(listed.body).content;
      assert.equal(item.id, contentId);
      assert.equal(item.updatedAt, savedAt.toISOString());
    },
    { tenant }
  );
});

test('a listing never observes the gap between the two publication renames', async (t) => {
  const { tenant } = writingTenant(t);
  const moved = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const live = path.join(tenant.context.paths.content, '7');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, 'h5p.json'), '{"title":"Before"}');
  fs.writeFileSync(path.join(live, 'content.json'), '{}');
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (from, to) => {
    await rename(from, to);
    if (from === live) {
      moved.resolve();
      await resume.promise;
    }
  });
  await withHost(
    async (port) => {
      const save = rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/7`,
        {
          library: BOOK,
          params: {},
          metadata: { title: 'After' }
        },
        auth
      );
      try {
        await moved.promise;
        const listing = rawGet(port, `${CORE}/api/v1/contents`, auth);
        assert.equal(
          await Promise.race([
            listing.then(() => 'answered'),
            new Promise((resolve) => setTimeout(() => resolve('waiting'), 100))
          ]),
          'waiting'
        );
        resume.resolve();
        assert.equal((await save).status, 200);
        const response = await listing;
        assert.equal(response.status, 200);
        const [item] = JSON.parse(response.body).content;
        assert.equal(item.id, '7');
        assert.equal(item.title, 'After');
      } finally {
        resume.resolve();
        await save;
      }
    },
    { tenant }
  );
});

test('tenant files are marked private for caches; the request id is echoed', async () => {
  await withHost(async (port) => {
    const headers = { ...auth, 'x-request-id': 'trace-7' };
    const content = await rawGet(
      port,
      `${CORE}/h5p/content/1/images/a.png`,
      headers
    );
    assert.equal(content.status, 599, 'reached the (stub) GPL router');
    assert.equal(content.headers['cache-control'], 'private, no-store');
    assert.equal(content.headers['x-request-id'], 'trace-7');
    const library = await rawGet(
      port,
      `${CORE}/h5p/libraries/H5P.X-1.0/x.js`,
      headers
    );
    assert.equal(library.status, 599);
    assert.equal(library.headers['cache-control'], undefined);
    // A malformed id is not echoed back.
    const odd = await rawGet(port, `${CORE}/licenses`, {
      ...auth,
      'x-request-id': 'not valid!'
    });
    assert.equal(odd.headers['x-request-id'], undefined);
  });
});

test('a crafted image upload is refused before the GPL router runs', async () => {
  await withHost(async (port) => {
    // Declared as a PNG, ICNS on the wire: the bytes are what decides.
    const response = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
      {
        filename: 'a.png',
        contentType: 'image/png',
        data: Buffer.concat([Buffer.from('icns'), Buffer.alloc(64)])
      }
    ]);
    assert.equal(response.status, 415, response.body);
    assert.match(response.body, /ICNS images are not accepted/);
  });
});

test('both save endpoints reject malformed flat payloads before calling H5P', async () => {
  await withHost(async (port) => {
    const valid = { library: BOOK, params: {}, metadata: {} };
    const invalid = [
      null,
      [],
      'text',
      {},
      ...['library', 'params', 'metadata'].flatMap((field) =>
        [null, true, 1, []].map((value) => ({ ...valid, [field]: value }))
      ),
      { ...valid, library: '  ' },
      { ...valid, params: 'text' },
      { ...valid, metadata: 'text' }
    ];
    for (const [method, endpoint] of [
      ['PATCH', 'content/new'],
      ['POST', 'generated-content']
    ]) {
      for (const body of invalid) {
        const response = await rawSend(
          port,
          method,
          `${CORE}/api/v1/${endpoint}`,
          body,
          auth
        );
        assert.equal(
          response.status,
          400,
          `${endpoint}: ${JSON.stringify(body)}: ${response.body}`
        );
      }
    }
  });
});

test('all tenant responses forbid storage in caches, including case variants', async () => {
  await withHost(async (port) => {
    for (const suffix of [
      'editor/new',
      'api/v1/contents',
      'api/v1/content/1/render',
      'h5p/params/1',
      'h5p/download/1',
      'H5P/CONTENT/1/a.png',
      'h5p/TEMP-FILES/a.png'
    ]) {
      const response = await rawGet(port, `${CORE}/${suffix}`, auth);
      assert.equal(
        response.headers['cache-control'],
        'private, no-store',
        suffix
      );
    }
  });
});

test('the temp quota includes incoming bytes on API, import and editor uploads', async (t) => {
  withEnv(t, { H5P_HOST_MAX_TEMP_BYTES: '10' });
  const { tenant } = writingTenant(t);
  fs.mkdirSync(tenant.context.paths.tmp);
  fs.writeFileSync(path.join(tenant.context.paths.tmp, 'existing'), '12345678');
  await withHost(
    async (port) => {
      for (const endpoint of [
        'api/v1/temporary-files',
        'api/v1/import/h5p',
        'h5p/ajax?action=files'
      ]) {
        const response = await multipart(port, `${CORE}/${endpoint}`, [
          { filename: 'a.h5p', data: 'abc' }
        ]);
        assert.equal(response.status, 413, response.body);
      }
      const fits = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
        { data: 'ab' }
      ]);
      assert.equal(fits.status, 599, fits.body);
    },
    { tenant }
  );
});

test('pending uploads reserve quota and release it when the response finishes', async (t) => {
  withEnv(t, { H5P_HOST_MAX_TEMP_BYTES: '10' });
  const { tenant } = writingTenant(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  tenant.h5pRouter = async (req, res) => {
    if (req.tenant.distributorId !== 'dev1') {
      res.status(204).end();
      return;
    }
    entered.resolve();
    await finish.promise;
    res.status(204).end();
  };
  await withHost(
    async (port) => {
      const first = multipart(port, `${CORE}/h5p/ajax`, [{ data: '123456' }]);
      try {
        await entered.promise;
        const second = await multipart(port, `${CORE}/api/v1/temporary-files`, [
          { data: '123456' }
        ]);
        assert.equal(second.status, 413, second.body);
        const other = await multipart(
          port,
          `${CORE}/h5p/ajax`,
          [{ data: '123456' }],
          {
            ...auth,
            'x-distributor-id': 'dev2'
          }
        );
        assert.equal(
          other.status,
          204,
          'another tenant has its own reservation budget'
        );
      } finally {
        finish.resolve();
        await first;
      }
      const retry = await multipart(port, `${CORE}/h5p/ajax`, [
        { data: '123456' }
      ]);
      assert.equal(retry.status, 204, retry.body);
    },
    { tenant }
  );
});

test('multipart cleanup removes files from every field, also on a rejected request', async () => {
  await withHost(async (port, tenants) => {
    const response = await multipart(port, `${CORE}/api/v1/temporary-files`, [
      { name: 'unexpected', data: 'one' },
      { name: 'unexpected', data: 'two' },
      { name: 'another', data: 'three' }
    ]);
    assert.equal(response.status, 400, response.body);
    // Cleanup is asynchronous after the response closes.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.readdirSync(tenants.uploadStagingDirectory).length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(fs.readdirSync(tenants.uploadStagingDirectory), []);
  });
});

test('an over-large multipart request is refused before anything is staged', async (t) => {
  withEnv(t, { H5P_HOST_MAX_MULTIPART_BYTES: '1000' });
  await withHost(async (port, tenants) => {
    const over = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
      { data: 'x'.repeat(2000) }
    ]);
    assert.equal(over.status, 413, over.body);
    // The guard runs before express-fileupload, so the request never reached
    // the staging directory at all.
    assert.deepEqual(fs.readdirSync(tenants.uploadStagingDirectory), []);
    // A request within the limit still reaches the GPL router (599 stub).
    const fits = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
      { data: 'x' }
    ]);
    assert.equal(fits.status, 599, fits.body);
  });
});

test('a multipart request over the file-count limit is refused and cleaned up', async (t) => {
  withEnv(t, { H5P_HOST_MAX_UPLOAD_FILES: '1' });
  await withHost(async (port, tenants) => {
    const many = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
      { data: 'a' },
      { data: 'b' }
    ]);
    assert.equal(many.status, 413, many.body);
    // Cleanup is asynchronous after the response closes.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.readdirSync(tenants.uploadStagingDirectory).length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(fs.readdirSync(tenants.uploadStagingDirectory), []);
    // A request within the limit reaches the GPL router (599 stub).
    const one = await multipart(port, `${CORE}/h5p/ajax?action=files`, [
      { data: 'a' }
    ]);
    assert.equal(one.status, 599, one.body);
  });
});

test('the download route packages content and streams it as an attachment', async (t) => {
  const { tenant, root } = writingTenant(t);
  // Make content id 1 exist for the getContent/exportContent stubs.
  const dir = path.join(root, 'content', '1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'content.json'), '{}');
  // The package is built in a temp file: the file holding a tenant's
  // content must be the owner's alone.
  let tempMode;
  const originalExport = tenant.context.h5pEditor.exportContent;
  tenant.context.h5pEditor.exportContent = async (id, stream) => {
    if (stream.pending) await once(stream, 'open');
    tempMode = fs.statSync(stream.path).mode & 0o777;
    return originalExport(id, stream);
  };
  await withHost(
    async (port) => {
      // `Connection: close` so the socket ends with the response instead of
      // lingering keep-alive into `withHost`'s `server.close()`; this is the
      // one streamed response in the suite, and a kept-alive one races that
      // teardown into a multi-second wait.
      const response = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
        ...auth,
        connection: 'close'
      });
      assert.equal(response.status, 200, response.body);
      // The stub writes 'h5p'; the route builds that into a temp file under a
      // brief shared lock and streams the file out with the lock released, so
      // the bytes, the download filename and the known length all survive the
      // round trip through the temp file.
      assert.equal(response.body, 'h5p');
      assert.match(
        response.headers['content-disposition'],
        /attachment; filename="Book.h5p"/
      );
      assert.equal(response.headers['content-length'], '3');
      assert.equal(tempMode, 0o600);
    },
    { tenant }
  );
});

for (const [code, exporterAlsoFails] of [
  ['ENOSPC', false],
  ['EIO', true]
]) {
  test(`an early ${code} export write failure is handled and releases the content lock`, async (t) => {
    const { tenant, root } = writingTenant(t);
    const dir = path.join(root, 'content', '1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'content.json'), '{}');
    const originalExport = tenant.context.h5pEditor.exportContent;
    let failedFile;
    tenant.context.h5pEditor.exportContent = async (_id, stream) => {
      failedFile = stream.path;
      stream.destroy(
        Object.assign(new Error(`${code}: export disk failure`), { code })
      );
      // Let Node's rejection check run while exportContent is still pending.
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (exporterAlsoFails)
        throw new Error('exporter failed after disk error');
    };
    await withHost(
      async (port) => {
        const failed = await rawGet(
          port,
          `${CORE}/api/v1/content/1/download`,
          auth
        );
        // A full volume is the staging refusal (a 503 to retry later);
        // another disk failure is the host's own, masked.
        if (code === 'ENOSPC') {
          assert.equal(failed.status, 503, failed.body);
          assert.equal(JSON.parse(failed.body).code, 'editor-staging-busy');
          assert.equal(failed.headers['retry-after'], '120');
        } else {
          assert.equal(failed.status, 500, failed.body);
          assert.deepEqual(JSON.parse(failed.body), {
            error: 'Editor service request failed.'
          });
        }
        assert.equal(
          fs.existsSync(failedFile),
          false,
          'the failed export temp file was removed'
        );
        // Another reader could coexist with a leaked shared lock; a writer
        // proves the failed request released it before answering.
        await withContentLock(tenant.context.paths.content, async () => {}, {
          mode: 'exclusive',
          waitMs: 1000
        });
        tenant.context.h5pEditor.exportContent = originalExport;
        const retry = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
          ...auth,
          connection: 'close'
        });
        assert.equal(retry.status, 200, retry.body);
        assert.equal(retry.body, 'h5p');
      },
      { tenant }
    );
  });
}

test('an unknown content id answers a uniform 404 without h5p-server internals', async (t) => {
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const attempts = [
        ['GET', 'content/404/edit'],
        ['GET', 'content/404/render'],
        ['GET', 'content/404/download'],
        ['GET', 'content/404/metadata'],
        ['GET', 'content/404/publication-preflight'],
        ['GET', 'content/404/source-snapshot'],
        ['DELETE', 'content/404']
      ];
      for (const [method, suffix] of attempts) {
        const response =
          method === 'GET'
            ? await rawGet(port, `${CORE}/api/v1/${suffix}`, auth)
            : await rawSend(port, method, `${CORE}/api/v1/${suffix}`, {}, auth);
        assert.equal(
          response.status,
          404,
          `${method} ${suffix}: ${response.body}`
        );
        assert.deepEqual(
          JSON.parse(response.body),
          {
            error: 'Content not found.',
            code: 'content-not-found',
            detail: 'Content not found.'
          },
          `${method} ${suffix} must not echo the internal error id`
        );
      }
    },
    { tenant }
  );
});

// What the embedder settles a deletion by (docs/USAGE.md, the `DELETE
// /api/v1/content/:contentId` item): a JSON object with a numeric
// `removedBytes` is a deletion made, also when its key is replayed after a
// lost answer; a 404 whose `code` is `content-not-found` (its `error` stays
// exactly `Content not found.`) is a deletion already made. The 404 of a path
// that is no route of the host says `Not found.` and carries no `code`, and
// must stay so: an embedder calling under a wrong prefix would otherwise take
// every live book for gone.
test('a delete answers removedBytes, again on a replay of its key, and its 404 carries the content-not-found code an unknown route does not', async (t) => {
  const { tenant } = writingTenant(t);
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: { content: 'x' },
          metadata: { title: 'Book' }
        },
        auth
      );
      assert.equal(created.status, 200, created.body);
      const { contentId } = JSON.parse(created.body);
      const remove = (target, key = crypto.randomUUID()) =>
        rawSend(
          port,
          'DELETE',
          target,
          {},
          { ...auth, 'idempotency-key': key }
        );

      for (const target of [
        // A mistyped route inside the host's namespace,
        `${CORE}/api/v1/contents/${contentId}`,
        `${CORE}/api/v1/content/${contentId}/no-such-action`,
        // and the right route under another prefix than the host's.
        `/api/v1/content/${contentId}`,
        `/another-prefix/api/v1/content/${contentId}`
      ]) {
        const unknown = await remove(target);
        assert.equal(unknown.status, 404, `${target}: ${unknown.body}`);
        assert.equal(
          JSON.parse(unknown.body).error,
          'Not found.',
          `${target}: an unknown route must not read as missing content`
        );
        assert.equal(
          Object.hasOwn(JSON.parse(unknown.body), 'code'),
          false,
          `${target}: an unknown route carries no code`
        );
      }
      assert.deepEqual(fs.readdirSync(tenant.context.paths.content), [
        contentId
      ]);

      const key = crypto.randomUUID();
      const target = `${CORE}/api/v1/content/${contentId}`;
      const removed = await remove(target, key);
      assert.equal(removed.status, 200, removed.body);
      const result = JSON.parse(removed.body);
      assert.equal(typeof result.removedBytes, 'number', removed.body);
      assert.ok(result.removedBytes > 0, removed.body);
      assert.deepEqual(fs.readdirSync(tenant.context.paths.content), []);

      const replay = await remove(target, key);
      assert.equal(replay.status, 200, replay.body);
      assert.deepEqual(
        JSON.parse(replay.body),
        result,
        'a replayed key repeats the recorded answer, removedBytes included'
      );
      // The record of an acknowledged operation is moved aside and still
      // answers a replay, and asking for a source snapshot adds nothing to
      // the answer of a deletion — neither may cost it `removedBytes`.
      const ack = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/${result.operationId}/ack`,
        {},
        auth
      );
      assert.equal(ack.status, 200, ack.body);
      for (const extra of [{}, { 'x-source-snapshot': 'want' }]) {
        const acked = await rawSend(
          port,
          'DELETE',
          target,
          {},
          { ...auth, ...extra, 'idempotency-key': key }
        );
        assert.equal(acked.status, 200, acked.body);
        assert.deepEqual(
          JSON.parse(acked.body),
          result,
          `after the ack, with ${JSON.stringify(extra)}`
        );
      }

      // Another operation on the content that is gone, as an embedder that
      // never learned of the deletion sends it.
      const gone = await remove(target);
      assert.equal(gone.status, 404, gone.body);
      const refusal = JSON.parse(gone.body);
      assert.equal(refusal.error, 'Content not found.');
      assert.equal(
        refusal.code,
        'content-not-found',
        'the embedder tells this refusal by its code'
      );
    },
    { tenant }
  );
});

test('a save whose size measurement fails publishes nothing, so a retry adds no copy', async (t) => {
  const { root, tenant } = writingTenant(t);
  const original = fsp.lstat;
  // Fails the measurement of the *staged* write — the last step before the
  // transaction publishes it — while the measurement of the stored content
  // that precedes it still succeeds.
  const staging = path.join(root, 'operations');
  let failStaged = false;
  t.mock.method(fsp, 'lstat', async (filename, ...args) => {
    if (failStaged && String(filename).startsWith(staging)) {
      throw Object.assign(new Error('injected I/O failure'), { code: 'EIO' });
    }
    return original(filename, ...args);
  });
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  const contentDir = tenant.context.paths.content;
  const stored = (id) =>
    JSON.parse(
      fs.readFileSync(path.join(contentDir, id, 'content.json'), 'utf8')
    );
  await withHost(
    async (port) => {
      for (const [method, endpoint, ok] of [
        ['PATCH', 'content/new', 200],
        ['POST', 'generated-content', 201]
      ]) {
        failStaged = true;
        const failed = await rawSend(
          port,
          method,
          `${CORE}/api/v1/${endpoint}`,
          body,
          auth
        );
        assert.equal(failed.status, 500, failed.body);
        assert.deepEqual(
          fs.readdirSync(contentDir),
          [],
          `${endpoint}: the item nobody can be told about never appears`
        );
        failStaged = false;
        const retried = await rawSend(
          port,
          method,
          `${CORE}/api/v1/${endpoint}`,
          body,
          auth
        );
        assert.equal(retried.status, ok, retried.body);
        const { contentId } = JSON.parse(retried.body);
        assert.deepEqual(
          fs.readdirSync(contentDir),
          [contentId],
          `${endpoint}: exactly one item after the retry`
        );
        fs.rmSync(path.join(contentDir, contentId), {
          recursive: true,
          force: true
        });
      }
      // An update that cannot be measured leaves the stored revision as it was:
      // the transaction stages the new one and discards it (contract version 3;
      // before that the half-reported update stayed written).
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      const { contentId } = JSON.parse(created.body);
      assert.deepEqual(stored(contentId), { content: 'x' });
      failStaged = true;
      const unmeasured = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'xy' } },
        auth
      );
      assert.equal(unmeasured.status, 500, unmeasured.body);
      assert.deepEqual(fs.readdirSync(contentDir), [contentId]);
      assert.deepEqual(
        stored(contentId),
        { content: 'x' },
        'the stored revision is untouched'
      );
      // And the retry, once the measurement works again, does apply it.
      failStaged = false;
      const retried = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'xy' } },
        auth
      );
      assert.equal(retried.status, 200, retried.body);
      assert.deepEqual(stored(contentId), { content: 'xy' });
    },
    { tenant }
  );
});

test('an upload whose bytes have already landed is not counted a second time against a concurrent one', async (t) => {
  withEnv(t, { H5P_HOST_MAX_TEMP_BYTES: '10' });
  const { tenant } = writingTenant(t);
  fs.mkdirSync(tenant.context.paths.tmp);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let handled = 0;
  // Like H5P's temporary storage: the bytes reach `tmp/` while the request is
  // still being answered.
  tenant.h5pRouter = async (req, res) => {
    handled += 1;
    fs.copyFileSync(
      req.files.file.tempFilePath,
      path.join(tenant.context.paths.tmp, `upload-${handled}`)
    );
    if (handled === 1) {
      entered.resolve();
      await finish.promise;
    }
    res.status(204).end();
  };
  await withHost(
    async (port) => {
      const first = multipart(port, `${CORE}/h5p/ajax`, [{ data: '123456' }]);
      try {
        await entered.promise;
        // On disk 6, reserved 6 + 1: a scan would make that 13, the truth is 7.
        const second = await multipart(port, `${CORE}/h5p/ajax`, [
          { data: '1' }
        ]);
        assert.equal(second.status, 204, second.body);
        // The first upload's reservation still counts: 6 + 1 + 4 exceeds the cap.
        const third = await multipart(port, `${CORE}/h5p/ajax`, [
          { data: '1234' }
        ]);
        assert.equal(third.status, 413, third.body);
      } finally {
        finish.resolve();
        await first;
      }
      // Idle again: measured afresh, 7 bytes on disk.
      const over = await multipart(port, `${CORE}/h5p/ajax`, [
        { data: '1234' }
      ]);
      assert.equal(over.status, 413, over.body);
      const fits = await multipart(port, `${CORE}/h5p/ajax`, [{ data: '123' }]);
      assert.equal(fits.status, 204, fits.body);
    },
    { tenant }
  );
});

// --- Contract version 3: the per-tenant mutation lock ---

test('mutations and listings wait per tenant while chrome remains available', async (t) => {
  const { tenant } = writingTenant(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const save = tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData;
  let holding = false;
  tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData = async (
    ...args
  ) => {
    if (!holding) {
      holding = true;
      entered.resolve();
      await release.promise;
    }
    return save(...args);
  };
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const first = rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      try {
        await entered.promise;
        // Chrome and readiness remain available during a save. Content
        // listings must wait for a consistent published revision.
        assert.equal(
          (await rawGet(port, `${CORE}/editor/new`, auth)).status,
          200
        );
        assert.equal(
          (await rawGet(port, `${CORE}/web/editor-host.js`, auth)).status,
          200
        );
        let listingAnswered = false;
        const listing = rawGet(port, `${CORE}/api/v1/contents`, auth).then(
          (response) => {
            listingAnswered = true;
            return response;
          }
        );
        assert.equal(
          (await rawGet(port, `${CORE}/api/v1/readiness`, auth)).status,
          200
        );

        let secondAnswered = false;
        const second = rawSend(
          port,
          'PATCH',
          `${CORE}/api/v1/content/new`,
          body,
          auth
        ).then((response) => {
          secondAnswered = true;
          return response;
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(
          secondAnswered,
          false,
          'a second mutation waits for the first'
        );
        assert.equal(listingAnswered, false, 'the listing waits for the save');
        release.resolve();
        assert.equal((await first).status, 200, (await first).body);
        assert.equal((await second).status, 200, (await second).body);
        assert.equal((await listing).status, 200);
      } finally {
        release.resolve();
        await first;
      }
    },
    { tenant }
  );
});

test('a mutation that waits too long for its turn is refused rather than hung', async (t) => {
  withEnv(t, { H5P_HOST_MUTATION_WAIT_MS: '25' });
  const { tenant } = writingTenant(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const save = tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData;
  let holding = false;
  tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData = async (
    ...args
  ) => {
    if (!holding) {
      holding = true;
      entered.resolve();
      await release.promise;
    }
    return save(...args);
  };
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const first = rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      try {
        await entered.promise;
        // 503, so the embedder retries. Unlike a generic 5xx, this one carries
        // a `code` and a `Retry-After` (createErrorHandler exposes both for
        // any error class that sets `code` — its message was written to be
        // read by an embedder).
        const queued = await rawSend(
          port,
          'PATCH',
          `${CORE}/api/v1/content/new`,
          body,
          auth
        );
        assert.equal(queued.status, 503, queued.body);
        assert.equal(JSON.parse(queued.body).code, 'content-locked');
        assert.equal(queued.headers['retry-after'], '1');
      } finally {
        release.resolve();
        assert.equal((await first).status, 200);
      }
      // Giving up the turn must not leave the queue blocked.
      const after = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      assert.equal(after.status, 200, after.body);
    },
    { tenant }
  );
});

// --- Contract version 3: operations, acknowledgement and pending usage ---

test('a completed write is pending until it is acknowledged', async (t) => {
  const { dataRoot, root, tenant } = writingTenant(t);
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const saved = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      assert.equal(saved.status, 200, saved.body);
      const { operationId, contentId, deltaBytes } = JSON.parse(saved.body);
      assert.match(operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
      assert.deepEqual(fs.readdirSync(path.join(root, 'operations')), [
        operationId
      ]);

      const read = await rawGet(
        port,
        `${CORE}/api/v1/operations/${operationId}`,
        auth
      );
      assert.equal(read.status, 200, read.body);
      assert.equal(JSON.parse(read.body).contentId, contentId);

      const pending = await rawGet(port, `${CORE}/api/v1/pending-usage`, auth);
      assert.equal(pending.status, 200, pending.body);
      assert.deepEqual(
        JSON.parse(pending.body).pending.map((item) => [
          item.distributorId,
          item.reason,
          item.operationId,
          item.deltaBytes
        ]),
        [['dev1', 'editor-save', operationId, deltaBytes]]
      );

      const ack = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/${operationId}/ack`,
        {},
        auth
      );
      assert.equal(ack.status, 200, ack.body);
      const afterAck = await rawGet(port, `${CORE}/api/v1/pending-usage`, auth);
      assert.deepEqual(JSON.parse(afterAck.body).pending, []);
      // The record survives the acknowledgement grace period, so the reconciler
      // and the request's own inline call can both acknowledge it.
      const again = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/${operationId}/ack`,
        {},
        auth
      );
      assert.equal(again.status, 200, again.body);
    },
    { tenant, dataDirectory: dataRoot }
  );
});

test('the ack settles under the content lock, so a sweep cannot delete the receipt mid-acknowledgement', async (t) => {
  // The journal janitor prunes a settled generation receipt by age under the
  // content lock. Acknowledging one takes the same lock: without it a prune
  // could delete the operation directory in the window between the ack reading
  // the record, rewriting it as acknowledged and moving it into `acked/`, and
  // the ack would answer `ok` with no receipt left — a replayed idempotency key
  // would then write the content a second time. With the lock held throughout,
  // the ack has to wait for it: it gives up with a 503 rather than settling
  // behind the holder's back, and once the lock is free it succeeds.
  const { dataRoot, root, tenant } = writingTenant(t);
  const content = path.join(root, 'content');
  withEnv(t, { H5P_HOST_MUTATION_WAIT_MS: '200' });
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const saved = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      assert.equal(saved.status, 200, saved.body);
      const { operationId } = JSON.parse(saved.body);

      // Hold the tenant's content lock, exactly as a sweep in flight would.
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      const holder = withContentLock(content, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;

      const blocked = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/${operationId}/ack`,
        {},
        auth
      );
      assert.equal(blocked.status, 503, blocked.body);
      // The receipt is untouched: still pending, still there to acknowledge.
      const pending = await rawGet(port, `${CORE}/api/v1/pending-usage`, auth);
      assert.deepEqual(
        JSON.parse(pending.body).pending.map((item) => item.operationId),
        [operationId]
      );

      release.resolve();
      await holder;

      const ack = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/${operationId}/ack`,
        {},
        auth
      );
      assert.equal(ack.status, 200, ack.body);
      const afterAck = await rawGet(port, `${CORE}/api/v1/pending-usage`, auth);
      assert.deepEqual(JSON.parse(afterAck.body).pending, []);
    },
    { tenant, dataDirectory: dataRoot }
  );
});

test('the same idempotency key answers once and writes once', async (t) => {
  const { tenant } = writingTenant(t);
  const key = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  const headers = { ...auth, 'idempotency-key': key };
  await withHost(
    async (port) => {
      const first = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        headers
      );
      assert.equal(first.status, 200, first.body);
      // The new book's id is part of the answer the replay must repeat.
      assert.match(JSON.parse(first.body).metadata.authorComments, /^@id=/);
      const replay = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        headers
      );
      assert.equal(replay.status, 200, replay.body);
      assert.deepEqual(
        JSON.parse(replay.body),
        JSON.parse(first.body),
        'the first answer is repeated'
      );
      assert.deepEqual(
        fs.readdirSync(tenant.context.paths.content),
        [JSON.parse(first.body).contentId],
        'and nothing was written a second time'
      );
      // The same key for different content is a conflict, not a silent overwrite.
      const other = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { ...body, params: { content: 'other' } },
        headers
      );
      assert.equal(other.status, 409, other.body);
    },
    { tenant }
  );
});

test('an operation that has not completed can be neither read nor acknowledged', async (t) => {
  const { root, tenant } = writingTenant(t);
  const id = '00000000-0000-4000-8000-000000000001';
  fs.mkdirSync(path.join(root, 'operations', id), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'operations', id, 'record.json'),
    JSON.stringify({
      fingerprint: 'x',
      state: 'prepared',
      reason: 'editor-save',
      deleted: false,
      result: { operationId: id, contentId: '7', savedBytes: 1, deltaBytes: 1 }
    })
  );
  await withHost(
    async (port) => {
      for (const [method, suffix] of [
        ['GET', ''],
        ['POST', '/ack']
      ]) {
        const response =
          method === 'GET'
            ? await rawGet(
                port,
                `${CORE}/api/v1/operations/${id}${suffix}`,
                auth
              )
            : await rawSend(
                port,
                method,
                `${CORE}/api/v1/operations/${id}${suffix}`,
                {},
                auth
              );
        assert.equal(
          response.status,
          404,
          `${method} ${suffix}: ${response.body}`
        );
      }
      const unknown = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/operations/00000000-0000-4000-8000-000000000002/ack`,
        {},
        auth
      );
      assert.equal(unknown.status, 404, unknown.body);
      const malformed = await rawGet(
        port,
        `${CORE}/api/v1/operations/not-a-uuid`,
        auth
      );
      assert.equal(malformed.status, 400, malformed.body);
    },
    { tenant }
  );
});

test('the usage reason is an allowlist, and the byte allowance a number', async (t) => {
  const { tenant } = writingTenant(t);
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      const { contentId } = JSON.parse(created.body);
      for (const reason of ['made-up', 'ROLLBACK', '']) {
        const refused = await rawSend(
          port,
          'DELETE',
          `${CORE}/api/v1/content/${contentId}`,
          {},
          { ...auth, 'x-usage-reason': reason }
        );
        assert.equal(refused.status, 400, `${reason}: ${refused.body}`);
      }
      const bad = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        body,
        { ...auth, 'x-max-delta-bytes': '-1' }
      );
      assert.equal(bad.status, 400, bad.body);
      const tight = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'x'.repeat(500) } },
        { ...auth, 'x-max-delta-bytes': '1' }
      );
      assert.equal(tight.status, 413, tight.body);
      const removed = await rawSend(
        port,
        'DELETE',
        `${CORE}/api/v1/content/${contentId}`,
        {},
        { ...auth, 'x-usage-reason': 'rollback' }
      );
      assert.equal(removed.status, 200, removed.body);
      assert.ok(JSON.parse(removed.body).removedBytes > 0);
      assert.deepEqual(fs.readdirSync(tenant.context.paths.content), []);
    },
    { tenant }
  );
});

test('an empty If-Match refuses saves and deletes without changing stored content', async (t) => {
  const { tenant } = writingTenant(t);
  const body = {
    library: BOOK,
    params: { content: 'original' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      assert.equal(created.status, 200, created.body);
      const { contentId, revision } = JSON.parse(created.body);
      for (const match of ['', '""', ' \t ']) {
        for (const method of ['PATCH', 'DELETE']) {
          const response = await rawSend(
            port,
            method,
            `${CORE}/api/v1/content/${contentId}`,
            { ...body, params: { content: 'replacement' } },
            { ...auth, 'if-match': match }
          );
          assert.equal(
            response.status,
            409,
            `${method} ${JSON.stringify(match)}: ${response.body}`
          );
          assert.equal(
            await contentRevision(tenant.context.paths.content, contentId),
            revision,
            'a refused condition must neither overwrite nor delete the content'
          );
        }
      }
      // Omitting the header still permits an unconditional save.
      const unconditional = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'unconditional' } },
        auth
      );
      assert.equal(unconditional.status, 200, unconditional.body);
      assert.notEqual(JSON.parse(unconditional.body).revision, revision);
    },
    { tenant }
  );
});

test('a save is refused when the content changed since the revision it matched', async (t) => {
  const { tenant } = writingTenant(t);
  const body = {
    library: BOOK,
    params: { content: 'x' },
    metadata: { title: 'Book' }
  };
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      const { contentId, revision } = JSON.parse(created.body);
      assert.match(revision, /^[0-9a-f]{64}$/);
      const edit = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.equal(
        JSON.parse(edit.body).revision,
        revision,
        'the editor is told what to match'
      );

      const updated = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'y' } },
        { ...auth, 'if-match': revision }
      );
      assert.equal(updated.status, 200, updated.body);
      const stale = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/${contentId}`,
        { ...body, params: { content: 'z' } },
        { ...auth, 'if-match': revision }
      );
      assert.equal(stale.status, 409, stale.body);
      assert.deepEqual(
        JSON.parse(
          fs.readFileSync(
            path.join(tenant.context.paths.content, contentId, 'content.json'),
            'utf8'
          )
        ),
        { content: 'y' },
        'the rejected save changed nothing'
      );
    },
    { tenant }
  );
});

test('the edit model lists the library versions it uses that are not installed, with the installed upgrade', async (t) => {
  const { tenant } = writingTenant(t);
  const { h5pEditor } = tenant.context;
  const installed = (machineName, ...versions) =>
    versions.map(([majorVersion, minorVersion]) => ({
      machineName,
      majorVersion,
      minorVersion,
      patchVersion: 0
    }));
  h5pEditor.libraryManager.listInstalledLibraries = async () => ({
    'H5P.InteractiveBook': installed('H5P.InteractiveBook', [1, 7], [1, 6]),
    'H5P.Column': installed('H5P.Column', [1, 18]),
    'H5P.Text': installed('H5P.Text', [1, 0])
  });
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: { content: 'x' },
          metadata: { title: 'Book' }
        },
        auth
      );
      const { contentId } = JSON.parse(created.body);
      const current = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.equal(current.status, 200, current.body);
      assert.deepEqual(JSON.parse(current.body).missingLibraries, []);

      h5pEditor.getContent = async () => ({
        h5p: { title: 'Book' },
        library: 'H5P.InteractiveBook 1.5',
        params: {
          metadata: {},
          params: {
            chapters: [
              {
                library: 'H5P.Column 1.13',
                params: {
                  content: [
                    { content: { library: 'H5P.Text 1.1', params: {} } },
                    { content: { library: 'H5P.Column 1.18', params: {} } },
                    { content: { library: 'not a library', params: {} } }
                  ]
                }
              },
              { library: 'H5P.Column 1.13', params: {} }
            ]
          }
        }
      });
      const old = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.equal(old.status, 200, old.body);
      // Main library first; a version newer than every installed one has no
      // upgrade (content is never downgraded); unparseable names are left to
      // the editor.
      assert.deepEqual(JSON.parse(old.body).missingLibraries, [
        {
          library: 'H5P.InteractiveBook 1.5',
          upgrade: 'H5P.InteractiveBook 1.7',
          reason: 'not-installed'
        },
        {
          library: 'H5P.Column 1.13',
          upgrade: 'H5P.Column 1.18',
          reason: 'not-installed'
        },
        { library: 'H5P.Text 1.1', upgrade: null, reason: 'not-installed' }
      ]);
    },
    { tenant }
  );
});

test('the edit model lists installed versions that the installed container no longer accepts', async (t) => {
  const { tenant } = writingTenant(t);
  const { h5pEditor } = tenant.context;
  const installed = (machineName, ...versions) =>
    versions.map(([majorVersion, minorVersion]) => ({
      machineName,
      majorVersion,
      minorVersion,
      patchVersion: 0
    }));
  h5pEditor.libraryManager.listInstalledLibraries = async () => ({
    'H5P.Book': installed('H5P.Book', [1, 2]),
    'H5P.Column': installed('H5P.Column', [1, 6]),
    'H5P.MultiChoice': installed('H5P.MultiChoice', [1, 16], [1, 17]),
    'H5P.Text': installed('H5P.Text', [1, 0], [1, 1]),
    'H5P.Image': installed('H5P.Image', [1, 1]),
    'H5P.Old': installed('H5P.Old', [1, 0]),
    'H5P.Foo': installed('H5P.Foo', [1, 14], [1, 16], [1, 17])
  });
  // A patch of the installed column moved its content field from
  // MultiChoice 1.16 to 1.17 and Text 1.1 back to 1.0, and dropped H5P.Old.
  // The book's cover is a library field in a single-field group, which holds
  // the library value directly.
  const semantics = {
    'H5P.Book 1.2': [
      {
        name: 'chapters',
        type: 'list',
        field: { name: 'chapter', type: 'library', options: ['H5P.Column 1.6'] }
      },
      {
        name: 'coverGroup',
        type: 'group',
        fields: [
          {
            name: 'cover',
            type: 'library',
            options: [{ name: 'H5P.Image 1.1' }, 'H5P.Column 1.6']
          }
        ]
      }
    ],
    'H5P.Column 1.6': [
      {
        name: 'content',
        type: 'list',
        field: {
          name: 'item',
          type: 'group',
          fields: [
            {
              name: 'content',
              type: 'library',
              options: [
                'H5P.MultiChoice 1.17',
                'H5P.Text 1.0',
                'H5P.Image 1.1',
                // The core's upgrade takes the first entry of the same name
                // and refuses when it is not newer: no upgrade for 1.16.
                'H5P.Foo 1.14',
                'H5P.Foo 1.17'
              ]
            },
            { name: 'useSeparator', type: 'select' }
          ]
        }
      }
    ]
  };
  const loaded = [];
  h5pEditor.libraryManager.getSemantics = async (name) => {
    const key = `${name.machineName} ${name.majorVersion}.${name.minorVersion}`;
    loaded.push(key);
    return semantics[key] || [];
  };
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: BOOK, params: {}, metadata: { title: 'Book' } },
        auth
      );
      const { contentId } = JSON.parse(created.body);
      const item = (library) => ({ content: { library, params: {} } });
      h5pEditor.getContent = async () => ({
        h5p: { title: 'Book' },
        library: 'H5P.Book 1.2',
        params: {
          metadata: {},
          params: {
            coverGroup: {
              library: 'H5P.Column 1.6',
              params: { content: [item('H5P.Old 1.0')] }
            },
            chapters: [
              {
                library: 'H5P.Column 1.6',
                params: {
                  content: [
                    item('H5P.MultiChoice 1.16'),
                    item('H5P.MultiChoice 1.17'),
                    item('H5P.Text 1.1'),
                    item('H5P.Old 1.0'),
                    item('H5P.Image 1.1'),
                    item('H5P.Foo 1.16')
                  ]
                }
              }
            ]
          }
        }
      });
      const edit = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.equal(edit.status, 200, edit.body);
      const missing = JSON.parse(edit.body).missingLibraries;
      // A newer accepted version is the upgrade; an older one is not (content
      // is never downgraded), nor is a library the field names in no version.
      assert.deepEqual(
        missing.sort((a, b) => a.library.localeCompare(b.library)),
        [
          { library: 'H5P.Foo 1.16', upgrade: null, reason: 'not-accepted' },
          {
            library: 'H5P.MultiChoice 1.16',
            upgrade: 'H5P.MultiChoice 1.17',
            reason: 'not-accepted'
          },
          { library: 'H5P.Old 1.0', upgrade: null, reason: 'not-accepted' },
          { library: 'H5P.Text 1.1', upgrade: null, reason: 'not-accepted' }
        ]
      );
      // Each library's semantics are read once, however often it is nested.
      assert.equal(loaded.filter((key) => key === 'H5P.Column 1.6').length, 1);
    },
    { tenant }
  );
});

test('an edit model whose library semantics cannot be read fails instead of skipping the check', async (t) => {
  const { tenant } = writingTenant(t);
  const { h5pEditor } = tenant.context;
  h5pEditor.libraryManager.listInstalledLibraries = async () => ({
    'H5P.Column': [
      { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 6 }
    ],
    'H5P.Text': [{ machineName: 'H5P.Text', majorVersion: 1, minorVersion: 0 }]
  });
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: BOOK, params: {}, metadata: { title: 'C' } },
        auth
      );
      const { contentId } = JSON.parse(created.body);
      // Only now: the save above reads the semantics too. The main library's
      // semantics fail first, then (second round) only the nested one's.
      let failing = 'H5P.Column';
      h5pEditor.libraryManager.getSemantics = async (name) => {
        if (name.machineName === failing) {
          throw Object.assign(new Error('library-file-missing /srv/x'), {
            httpStatusCode: 404
          });
        }
        return [
          { name: 'content', type: 'library', options: ['H5P.Text 1.0'] }
        ];
      };
      h5pEditor.getContent = async () => ({
        h5p: { title: 'C' },
        library: 'H5P.Column 1.6',
        params: {
          metadata: {},
          params: { content: { library: 'H5P.Text 1.0', params: {} } }
        }
      });
      for (const library of ['H5P.Column', 'H5P.Text']) {
        failing = library;
        const edit = await rawGet(
          port,
          `${CORE}/api/v1/content/${contentId}/edit`,
          auth
        );
        // Not "content not found", and no internals in the answer.
        assert.equal(edit.status, 500, `${library}: ${edit.body}`);
        assert.doesNotMatch(edit.body, /srv|not found/i);
      }
    },
    { tenant }
  );
});

test('a version both missing and no longer accepted is listed once, as missing', async (t) => {
  const { tenant } = writingTenant(t);
  const { h5pEditor } = tenant.context;
  h5pEditor.libraryManager.listInstalledLibraries = async () => ({
    'H5P.Column': [
      { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 6 }
    ],
    'H5P.Text': [{ machineName: 'H5P.Text', majorVersion: 1, minorVersion: 2 }]
  });
  h5pEditor.libraryManager.getSemantics = async () => [
    { name: 'content', type: 'library', options: ['H5P.Text 1.2'] }
  ];
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: BOOK, params: {}, metadata: { title: 'C' } },
        auth
      );
      const { contentId } = JSON.parse(created.body);
      h5pEditor.getContent = async () => ({
        h5p: { title: 'C' },
        library: 'H5P.Column 1.6',
        params: {
          metadata: {},
          params: { content: { library: 'H5P.Text 1.1', params: {} } }
        }
      });
      const edit = await rawGet(
        port,
        `${CORE}/api/v1/content/${contentId}/edit`,
        auth
      );
      assert.deepEqual(JSON.parse(edit.body).missingLibraries, [
        {
          library: 'H5P.Text 1.1',
          upgrade: 'H5P.Text 1.2',
          reason: 'not-installed'
        }
      ]);
    },
    { tenant }
  );
});

test('the edit model offers a newer installed version of the main library only for content the editor can open', async (t) => {
  const { tenant } = writingTenant(t);
  const { h5pEditor } = tenant.context;
  const installed = (machineName, ...versions) =>
    versions.map(([majorVersion, minorVersion]) => ({
      machineName,
      majorVersion,
      minorVersion,
      patchVersion: 0
    }));
  h5pEditor.libraryManager.listInstalledLibraries = async () => ({
    'H5P.Book': installed('H5P.Book', [1, 6], [1, 7], [1, 5]),
    'H5P.Column': installed('H5P.Column', [1, 6], [1, 7]),
    'H5P.Text': installed('H5P.Text', [1, 0])
  });
  h5pEditor.libraryManager.getSemantics = async () => [
    {
      name: 'chapters',
      type: 'list',
      field: { name: 'chapter', type: 'library', options: ['H5P.Column 1.6'] }
    }
  ];
  await withHost(
    async (port) => {
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { library: BOOK, params: {}, metadata: { title: 'Book' } },
        auth
      );
      const { contentId } = JSON.parse(created.body);
      const edit = async (library, params) => {
        h5pEditor.getContent = async () => ({
          h5p: { title: 'Book' },
          library,
          params: { metadata: {}, params }
        });
        const answer = await rawGet(
          port,
          `${CORE}/api/v1/content/${contentId}/edit`,
          auth
        );
        assert.equal(answer.status, 200, answer.body);
        return JSON.parse(answer.body);
      };
      const book = {
        chapters: [{ library: 'H5P.Column 1.6', params: { content: [] } }]
      };

      // The newest newer version of the main library — not the nested ones:
      // the upgrade moves those to what the new container names.
      const older = await edit('H5P.Book 1.6', book);
      assert.deepEqual(older.missingLibraries, []);
      assert.deepEqual(older.availableUpgrade, {
        library: 'H5P.Book 1.6',
        upgrade: 'H5P.Book 1.7'
      });

      // Already on the newest installed version.
      assert.equal((await edit('H5P.Book 1.7', book)).availableUpgrade, null);

      // Blocked content gets the upgrade dialog for `missingLibraries`.
      const blocked = await edit('H5P.Book 1.4', book);
      assert.equal(blocked.missingLibraries.length, 1);
      assert.equal(blocked.availableUpgrade, null);
      const nestedMissing = await edit('H5P.Book 1.6', {
        chapters: [{ library: 'H5P.Column 1.5', params: { content: [] } }]
      });
      assert.equal(nestedMissing.missingLibraries.length, 1);
      assert.equal(nestedMissing.availableUpgrade, null);

      // An encrypted exam chapter cannot be upgraded with the book; a root
      // `vmbExam` of any shape keeps the offer away.
      for (const vmbExam of [
        { page: 2, iv: 'aXY=', data: 'ZGF0YQ==', mac: 'bWFj' },
        {}
      ]) {
        assert.equal(
          (await edit('H5P.Book 1.6', { ...book, vmbExam })).availableUpgrade,
          null
        );
      }
    },
    { tenant }
  );
});

test('incomplete content is rejected without issuing a misleading revision', async (t) => {
  const { tenant } = writingTenant(t);
  // A directory H5P created but did not finish filling in.
  const partial = path.join(tenant.context.paths.content, '4242');
  fs.mkdirSync(partial, { recursive: true });
  fs.writeFileSync(path.join(partial, 'content.json'), '{}');
  await withHost(
    async (port) => {
      const edit = await rawGet(port, `${CORE}/api/v1/content/4242/edit`, auth);
      assert.equal(edit.status, 500, edit.body);
    },
    { tenant }
  );
});

test('authenticated readiness reports the contract without the library path', async () => {
  await withHost(async (port) => {
    const response = await rawGet(port, `${CORE}/api/v1/readiness`, auth);
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(JSON.parse(response.body), {
      status: 'ready',
      contractVersion: 12,
      libraryCount: 144,
      storageWritable: true,
      allowedParents: [],
      publication: {
        snapshotPolicyVersion: 2,
        fingerprintPolicyVersion: 2,
        archiveReadPolicyVersion: 1,
        exportTimeoutMs: 300000
      },
      source: {
        snapshotPolicyVersion: 2,
        libraryManifestVersion: 2,
        saveStreamVersion: 1,
        snapshotTimeoutMs: 300000
      }
    });
  });
});

test('the container capability route resolves both ubername spellings', async () => {
  const semantics = [
    {
      name: 'content',
      type: 'list',
      field: { type: 'library', options: ['H5P.Column 1.18'] }
    }
  ];
  const asked = [];
  const tenant = {
    context: {
      language_code: 'en',
      paths: { content: '/tmp/dev1/content', tmp: '/tmp/dev1/tmp' },
      h5pEditor: {
        libraryManager: {
          async getSemantics(library) {
            asked.push(
              `${library.machineName} ${library.majorVersion}.${library.minorVersion}`
            );
            if (library.machineName !== 'H5P.Column') {
              throw Object.assign(new Error('library-missing'), {
                httpStatusCode: 404
              });
            }
            return semantics;
          }
        }
      }
    }
  };
  await withHost(
    async (port) => {
      for (const library of ['H5P.Column 1.18', 'H5P.Column-1.18']) {
        const response = await rawSend(
          port,
          'POST',
          `${CORE}/api/v1/libraries/capabilities`,
          { library },
          auth
        );
        assert.equal(response.status, 200, response.body);
        assert.deepEqual(JSON.parse(response.body), {
          allowed: ['H5P.Column 1.18']
        });
      }
      assert.deepEqual(asked, ['H5P.Column 1.18', 'H5P.Column 1.18']);

      const unknown = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/libraries/capabilities`,
        { library: 'H5P.Missing 1.0' },
        auth
      );
      assert.equal(unknown.status, 404, unknown.body);
      assert.deepEqual(
        JSON.parse(unknown.body),
        { error: 'Unknown library.', detail: 'Unknown library.' },
        'no h5p-server error id'
      );

      const malformed = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/libraries/capabilities`,
        { library: 'nonsense' },
        auth
      );
      assert.equal(malformed.status, 400, malformed.body);
      const missing = await rawSend(
        port,
        'POST',
        `${CORE}/api/v1/libraries/capabilities`,
        {},
        auth
      );
      assert.equal(missing.status, 400, missing.body);
    },
    { tenant }
  );
});

test('a nested library the container filtered out is refused, and nothing is saved', async (t) => {
  const { tenant } = writingTenant(t);
  const save = tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData;
  // What H5P does with sub-content the container's semantics do not allow: it
  // drops it, silently, and only after the parameters have been written.
  tenant.context.h5pEditor.saveOrUpdateContentReturnMetaData = (
    id,
    params,
    ...rest
  ) =>
    save(
      id,
      {
        ...params,
        content: (params.content || []).filter(
          (item) => item.library !== 'H5P.Video 1.6'
        )
      },
      ...rest
    );
  const supported = { library: 'H5P.Text 1.1', params: { text: 'ok' } };
  const body = {
    library: BOOK,
    metadata: { title: 'Book' },
    params: {
      content: [
        supported,
        { library: 'H5P.Video 1.6', params: { sources: [] } }
      ]
    }
  };
  await withHost(
    async (port) => {
      const refused = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        body,
        auth
      );
      assert.equal(refused.status, 422, refused.body);
      assert.match(JSON.parse(refused.body).error, /H5P\.Video 1\.6/);
      assert.deepEqual(
        fs.readdirSync(tenant.context.paths.content),
        [],
        'the transaction discards the write the author was told about'
      );

      const accepted = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        { ...body, params: { content: [supported] } },
        auth
      );
      assert.equal(accepted.status, 200, accepted.body);
    },
    { tenant }
  );
});

test('a package import that never finishes unpacking fails and releases the tenant', async (t) => {
  withEnv(t, { H5P_HOST_IMPORT_TIMEOUT_MS: '100' });
  const { tenant } = writingTenant(t);
  const metadata = {
    title: 'Imported',
    mainLibrary: 'H5P.Column',
    preloadedDependencies: [
      { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 }
    ]
  };
  let stall = true;
  tenant.context.h5pEditor.uploadPackage = () =>
    stall
      ? new Promise(() => {})
      : Promise.resolve({ metadata, parameters: {} });
  await withHost(
    async (port) => {
      // One key for both: the embedder retries a 504 as the same operation.
      const idempotencyKey = crypto.randomUUID();
      const importPackage = () =>
        multipart(
          port,
          `${CORE}/api/v1/import/h5p`,
          [
            { filename: 'book.h5p', contentType: 'application/zip', data: 'PK' }
          ],
          { ...auth, 'idempotency-key': idempotencyKey }
        );
      const stalled = await importPackage();
      assert.equal(stalled.status, 504, stalled.body);
      assert.equal(JSON.parse(stalled.body).code, 'import-timeout');

      // The stalled import no longer holds the content lock, and left no
      // receipt behind: the retry imports rather than replaying a failure.
      stall = false;
      const next = await importPackage();
      assert.equal(next.status, 201, next.body);
    },
    { tenant }
  );
});

test('a package imported over existing content keeps its id and replaces it', async (t) => {
  const { tenant } = writingTenant(t);
  const book = '@id=4d682a53-7e2e-4dd6-8314-d17719e5d3dc;';
  const packageOf = (title, content) => ({
    metadata: {
      title,
      mainLibrary: 'H5P.Column',
      authorComments: book,
      preloadedDependencies: [
        { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 }
      ]
    },
    parameters: { content }
  });
  const packages = [];
  tenant.context.h5pEditor.uploadPackage = async () => {
    const next = packages.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  await withHost(
    async (port) => {
      const importOver = (contentId) =>
        multipart(
          port,
          `${CORE}/api/v1/import/h5p/${contentId}`,
          [
            { filename: 'book.h5p', contentType: 'application/zip', data: 'PK' }
          ],
          { ...auth, 'idempotency-key': crypto.randomUUID() }
        );
      const metadataOf = (contentId) =>
        rawGet(port, `${CORE}/api/v1/content/${contentId}/metadata`, auth);
      const v1 = packageOf('Book v1', 'x'.repeat(500));
      const created = await rawSend(
        port,
        'PATCH',
        `${CORE}/api/v1/content/new`,
        {
          library: BOOK,
          params: v1.parameters,
          metadata: v1.metadata
        },
        auth
      );
      assert.equal(created.status, 200, created.body);
      const first = JSON.parse(created.body);

      const before = await metadataOf(first.contentId);
      assert.equal(before.status, 200, before.body);
      // With the revision the answer describes, which the caller presents as
      // `If-Match` to the import it decides on, and the book id it parsed.
      assert.deepEqual(JSON.parse(before.body), {
        contentId: first.contentId,
        title: 'Book v1',
        mainLibrary: 'H5P.Column',
        authorComments: book,
        revision: first.revision,
        bookId: '4d682a53-7e2e-4dd6-8314-d17719e5d3dc'
      });

      // A package that cannot be unpacked leaves the stored content alone.
      packages.push(new Error('not a zip'));
      const broken = await importOver(first.contentId);
      assert.ok(broken.status >= 400, broken.body);
      assert.equal(
        JSON.parse((await metadataOf(first.contentId)).body).title,
        'Book v1'
      );

      packages.push(packageOf('Book v2', 'y'));
      const replaced = await importOver(first.contentId);
      assert.equal(replaced.status, 200, replaced.body);
      const second = JSON.parse(replaced.body);
      assert.equal(second.contentId, first.contentId);
      assert.match(second.operationId, /^[0-9a-f-]{36}$/);
      assert.ok(second.deltaBytes < 0, 'the smaller version frees bytes');
      assert.equal(second.deltaBytes, second.savedBytes - first.savedBytes);
      assert.equal(
        JSON.parse((await metadataOf(first.contentId)).body).title,
        'Book v2'
      );
      const listing = JSON.parse(
        (await rawGet(port, `${CORE}/api/v1/contents`, auth)).body
      );
      assert.deepEqual(
        listing.content.map((item) => item.id),
        [first.contentId],
        'replaced, not imported beside it'
      );

      // An import over a content that does not exist creates nothing.
      packages.push(packageOf('Stray', 'z'));
      assert.equal((await importOver('987654')).status, 404);
      assert.equal((await importOver('new')).status, 400);
      assert.equal((await metadataOf('987654')).status, 404);
      assert.equal((await metadataOf('abc')).status, 400);
      assert.equal((await metadataOf('new')).status, 400);
      // A file that is not a package is refused before it is unpacked.
      const notPackage = await multipart(
        port,
        `${CORE}/api/v1/import/h5p/${first.contentId}`,
        [{ filename: 'book.zip', contentType: 'application/zip', data: 'PK' }],
        { ...auth, 'idempotency-key': crypto.randomUUID() }
      );
      assert.equal(notPackage.status, 415, notPackage.body);
      assert.equal(packages.length, 1, 'the stray package was never consumed');
    },
    { tenant }
  );
});

for (const [name, min] of [
  ['H5P_HOST_IMPORT_TIMEOUT_MS', 1],
  ['H5P_HOST_MUTATION_WAIT_MS', 1]
]) {
  test(`${name} past what a Node timer can hold stops app construction`, (t) => {
    // Node would cut the timeout to 1 ms instead.
    withEnv(t, {
      [name]: String(2 ** 31),
      H5P_HOST_SHARED_SECRET: 'test-explicit-secret'
    });
    const tenants = stubTenants();
    t.after(() =>
      fs.rmSync(tenants.uploadStagingDirectory, {
        recursive: true,
        force: true
      })
    );
    assert.throws(
      () => createHostApp(appRoot, log, tenants),
      new RegExp(
        `${name} must be a number of at least ${min} and at most 2147483647`
      )
    );
  });
}

test('a zero H5P_HOST_MUTATION_WAIT_MS stops app construction', (t) => {
  // The content lock reads a zero budget as "no limit": a write would have
  // been refused at once and a read left waiting for ever.
  withEnv(t, {
    H5P_HOST_MUTATION_WAIT_MS: '0',
    H5P_HOST_SHARED_SECRET: 'test-explicit-secret'
  });
  const tenants = stubTenants();
  t.after(() =>
    fs.rmSync(tenants.uploadStagingDirectory, {
      recursive: true,
      force: true
    })
  );
  assert.throws(
    () => createHostApp(appRoot, log, tenants),
    /H5P_HOST_MUTATION_WAIT_MS must be a number of at least 1/
  );
});

test('a conditional download refuses changed content before exporting any bytes', async (t) => {
  const { tenant, root } = writingTenant(t);
  const dir = path.join(root, 'content', '1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'content.json'), '{}');
  fs.writeFileSync(path.join(dir, 'h5p.json'), '{}');
  const revision = await contentRevision(path.join(root, 'content'), '1');
  let exports = 0;
  const originalExport = tenant.context.h5pEditor.exportContent;
  tenant.context.h5pEditor.exportContent = async (...args) => {
    exports++;
    return originalExport(...args);
  };
  await withHost(
    async (port) => {
      for (const match of [revision, `"${revision}"`]) {
        const response = await rawGet(
          port,
          `${CORE}/api/v1/content/1/download`,
          {
            ...auth,
            connection: 'close',
            'if-match': match
          }
        );
        assert.equal(response.status, 200, response.body);
        assert.equal(response.body, 'h5p');
      }
      fs.writeFileSync(path.join(dir, 'content.json'), '{"text":"newer"}');
      for (const match of [revision, '', '""', ' \t ']) {
        const stale = await rawGet(port, `${CORE}/api/v1/content/1/download`, {
          ...auth,
          connection: 'close',
          'if-match': match
        });
        assert.equal(stale.status, 412, stale.body);
        assert.equal(JSON.parse(stale.body).code, 'ContentRevisionMismatch');
      }
      assert.equal(
        exports,
        2,
        'no package was exported for a stale or empty condition'
      );
    },
    { tenant }
  );
});

test('metadata answers a field-less h5p.json with nulls and a corrupt one with 500', async (t) => {
  const { tenant, root } = writingTenant(t);
  const dir = path.join(root, 'content', '1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'content.json'), '{}');
  await withHost(
    async (port) => {
      const metadata = () =>
        rawGet(port, `${CORE}/api/v1/content/1/metadata`, auth);
      for (const stored of ['null', '[]', '"text"']) {
        fs.writeFileSync(path.join(dir, 'h5p.json'), stored);
        const response = await metadata();
        assert.equal(response.status, 200, response.body);
        const { revision, ...fields } = JSON.parse(response.body);
        assert.match(revision, /^[0-9a-f]{64}$/);
        assert.deepEqual(fields, {
          contentId: '1',
          title: null,
          mainLibrary: null,
          authorComments: null,
          bookId: null
        });
      }
      fs.writeFileSync(path.join(dir, 'h5p.json'), '{"title": "Book"');
      assert.equal((await metadata()).status, 500);
      // No `content.json`, no stored revision: as unknown as a missing id.
      fs.writeFileSync(path.join(dir, 'h5p.json'), '{}');
      fs.rmSync(path.join(dir, 'content.json'));
      const missing = await metadata();
      assert.equal(missing.status, 404, missing.body);
    },
    { tenant }
  );
});

test('metadata finishes before a writer queued behind its shared lock', async (t) => {
  withEnv(t, { H5P_HOST_MUTATION_WAIT_MS: '500' });
  const { tenant } = writingTenant(t);
  const content = tenant.context.paths.content;
  const file = path.join(content, '1', 'h5p.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ title: 'Before' }));
  fs.writeFileSync(path.join(content, '1', 'content.json'), '{}');
  let reads = 0;
  let writer;
  await withHost(
    async (port) => {
      Object.defineProperty(tenant.context.paths, 'content', {
        get() {
          // First access: the middleware takes its shared lock. Second:
          // the route starts reading. Queue a writer at that boundary,
          // as can happen while the middleware awaits the process lock.
          if (++reads === 2) {
            writer = withContentLock(content, async () => {
              await fsp.writeFile(file, JSON.stringify({ title: 'After' }));
            }).then(
              () => 'saved',
              (error) => error
            );
          }
          return content;
        }
      });
      const response = await rawGet(
        port,
        `${CORE}/api/v1/content/1/metadata`,
        auth
      );
      const written = await writer;
      assert.equal(response.status, 200, response.body);
      assert.equal(JSON.parse(response.body).title, 'Before');
      assert.equal(written, 'saved');
      const after = await rawGet(
        port,
        `${CORE}/api/v1/content/1/metadata`,
        auth
      );
      assert.equal(JSON.parse(after.body).title, 'After');
    },
    { tenant }
  );
});

test('/h5p/params takes the shared content lock like metadata; other h5p reads take none', async (t) => {
  // The GPL router answers `GET /h5p/params/:id` from `H5PEditor.getContent`,
  // which reads `h5p.json` and `content.json` separately — a two-file read
  // that could straddle the rename publishing a save, exactly like
  // `.../metadata`. It is not called by the bridge, but the embedder proxies
  // it, so it has to wait for a writer, and a writer has to wait for it.
  // A single-file read under `/h5p` stays lock-free (a streamed file is
  // consistent on its own) and must not queue behind a writer.
  withEnv(t, { H5P_HOST_MUTATION_WAIT_MS: '500' });
  const { tenant, root } = writingTenant(t);
  const content = path.join(root, 'content');
  fs.mkdirSync(path.join(content, '1'), { recursive: true });
  fs.writeFileSync(
    path.join(content, '1', 'h5p.json'),
    JSON.stringify({ title: 'Book' })
  );
  fs.writeFileSync(path.join(content, '1', 'content.json'), '{}');
  // Stands in for the GPL router: a `params` read stalls until the test lets
  // it finish, so the shared lock it holds can be observed from outside.
  let stall = Promise.resolve();
  let entered = () => {};
  tenant.h5pRouter = async (req, res) => {
    if (/^\/params\//.test(req.path)) {
      entered();
      await stall;
    }
    res.json({ path: req.path });
  };
  await withHost(
    async (port) => {
      // Whatever assertion fails, the stalled request and the held lock are
      // let go before `withHost` closes the server, or it would wait for the
      // open socket for ever.
      const release = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const inFlight = [];
      try {
        // A writer holds the exclusive lock: `params` waits, a file read
        // does not.
        const held = Promise.withResolvers();
        const writer = withContentLock(content, async () => {
          held.resolve();
          await release.promise;
        });
        inFlight.push(writer);
        // Each wait for a signal from inside an operation is raced against
        // the operation itself: one that ends without ever sending it (a
        // refused lock, a 503) must fail the test, not hang it.
        await Promise.race([held.promise, writer]);
        let paramsAnswered = false;
        const params = rawGet(port, `${CORE}/h5p/params/1`, auth).then(
          (response) => {
            paramsAnswered = true;
            return response;
          }
        );
        inFlight.push(params);
        const file = await rawGet(port, `${CORE}/h5p/content/1/a.png`, auth);
        assert.equal(file.status, 200, file.body);
        assert.deepEqual(JSON.parse(file.body), { path: '/content/1/a.png' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(paramsAnswered, false, 'params waits for the writer');
        release.resolve();
        await writer;
        const answered = await params;
        assert.equal(answered.status, 200, answered.body);
        assert.deepEqual(JSON.parse(answered.body), { path: '/params/1' });

        // A `params` read in flight holds the lock shared: a writer queues
        // behind it, another shared reader runs alongside it.
        const stalled = Promise.withResolvers();
        entered = stalled.resolve;
        stall = finish.promise;
        let stalledAnswered = false;
        const reading = rawGet(port, `${CORE}/h5p/params/1`, auth).then(
          (response) => {
            stalledAnswered = true;
            return response;
          }
        );
        inFlight.push(reading);
        await Promise.race([stalled.promise, reading]);
        assert.equal(stalledAnswered, false, 'params reached the router');
        // Issued before the writer: a writer closes the open shared phase,
        // so a reader arriving after it would queue behind it.
        const alongside = await rawGet(
          port,
          `${CORE}/api/v1/content/1/metadata`,
          auth
        );
        assert.equal(alongside.status, 200, alongside.body);
        assert.equal(JSON.parse(alongside.body).title, 'Book');
        let written = false;
        const queued = withContentLock(content, async () => {
          written = true;
        }).then(
          () => 'written',
          (error) => error
        );
        inFlight.push(queued);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(written, false, 'the writer waits for the params read');
        assert.equal(stalledAnswered, false);
        finish.resolve();
        assert.equal((await reading).status, 200);
        assert.equal(await queued, 'written');
      } finally {
        release.resolve();
        finish.resolve();
        await Promise.allSettled(inFlight);
      }
    },
    { tenant }
  );
});

test('a save body nested too deeply is refused before any transaction starts', async (t) => {
  const { tenant } = writingTenant(t);
  const operations = path.join(
    path.dirname(tenant.context.paths.content),
    'operations'
  );
  let params = { text: 'leaf' };
  for (let level = 0; level < 300; level += 1) {
    params = { child: { library: 'H5P.Text 1.1', params } };
  }
  const body = { library: BOOK, params, metadata: {} };
  await withHost(
    async (port) => {
      for (const [method, route] of [
        ['PATCH', 'content/new'],
        ['POST', 'generated-content']
      ]) {
        const response = await rawSend(
          port,
          method,
          `${CORE}/api/v1/${route}`,
          body,
          auth
        );
        assert.equal(response.status, 400, route);
        assert.match(response.body, /nested too deeply/);
      }
    },
    { tenant }
  );
  // A transaction would have created the journal directory on its way in.
  assert.equal(fs.existsSync(operations), false);
});
