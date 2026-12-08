const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The zip writer under h5p-server, resolved from its tree.
const yazl = require(
  require.resolve('yazl', {
    paths: [
      path.dirname(require.resolve('@lumieducation/h5p-server/package.json'))
    ]
  })
);

const {
  FINGERPRINT_POLICY_VERSION,
  FingerprintBuilder,
  PackageFingerprintError,
  canonicalH5pJson
} = require('../build/src/archive-fingerprint');
const { readPackage } = require('./helpers');

// A verbatim copy of the catalogue's shared fixture
// (DistributorApp.IntegrationTests/TestAssets/h5p-json-canonical-fixture.json):
// replace it with the catalogue's file, never edit it here.
const fixture = require('./fixtures/h5p-json-canonical-fixture.json');

const sha256 = (bytes) =>
  crypto.createHash('sha256').update(bytes).digest('hex');

/** The fingerprint of a fixture package, entry by entry as a reader adds it. */
function fingerprintOf(files) {
  const builder = new FingerprintBuilder();
  for (const { path: name, text } of files) {
    if (!FingerprintBuilder.counts(name)) continue;
    const bytes = Buffer.from(text, 'utf8');
    if (name === 'h5p.json') builder.addH5pJson(bytes);
    else builder.add(name, bytes.length, sha256(bytes));
  }
  return builder.build();
}

/** A real ZIP of `files` (a name ending in `/` is a directory entry). */
async function zipOf(t, files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-zip-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'package.h5p');
  const zip = new yazl.ZipFile();
  for (const { path: name, text } of files) {
    if (name.endsWith('/')) zip.addEmptyDirectory(name);
    else zip.addBuffer(Buffer.from(text, 'utf8'), name);
  }
  zip.end();
  await new Promise((resolve, reject) => {
    zip.outputStream
      .pipe(fs.createWriteStream(file))
      .on('close', resolve)
      .on('error', reject);
  });
  return file;
}

test('the shared fixture is the policy version this host implements', () => {
  assert.equal(fixture.schema, 1);
  assert.equal(fixture.fingerprintPolicyVersion, FINGERPRINT_POLICY_VERSION);
});

for (const item of fixture.canonicalH5pJson) {
  test(`canonical h5p.json: ${item.name}`, () => {
    // A leading U+FEFF in the fixture text is the UTF-8 byte order mark.
    const canonical = canonicalH5pJson(Buffer.from(item.input, 'utf8'));
    assert.equal(canonical.toString('utf8'), item.canonical);
    assert.equal(canonical.length, item.canonicalBytes);
    assert.equal(sha256(canonical), item.canonicalSha256);
  });
}

test('author logs keep unfinished version markers and remove complete ones', () => {
  const changes = [
    { log: 'start @version=1;@version=2; end' },
    { log: 'start @version=prefix@version=2; end' },
    { log: 'unfinished @version=prefix@version=2' }
  ];
  const canonical = canonicalH5pJson(Buffer.from(JSON.stringify({ changes })));
  assert.deepEqual(JSON.parse(canonical), {
    changes: [
      { log: 'start  end' },
      { log: 'start  end' },
      { log: 'unfinished @version=prefix@version=2' }
    ]
  });
});

for (const item of fixture.invalidH5pJson) {
  test(`an invalid h5p.json refuses the package: ${item.name}`, () => {
    assert.throws(
      () => canonicalH5pJson(Buffer.from(item.input, 'utf8')),
      (error) =>
        error instanceof PackageFingerprintError &&
        error.statusCode === 422 &&
        error.code === 'publication-package-invalid'
    );
  });
}

for (const item of fixture.fingerprints) {
  test(`fingerprint: ${item.name}`, async (t) => {
    assert.equal(fingerprintOf(item.files), item.fingerprint);
    // The same package read back from a real archive.
    const read = await readPackage(await zipOf(t, item.files));
    assert.equal(read.fingerprint, item.fingerprint);
  });
}

test('strict JSON: what JSON.parse tolerates or the catalogue refuses', () => {
  const refused = [
    '{"a":01}',
    '{"a":1,}',
    '{"a":.5}',
    '{"a":+1}',
    '{"a":"\\x41"}',
    '{"a":"tab\there"}',
    '{"a":1} x',
    '{"a":tru}',
    '{"a":"\\udc00"}',
    '{"\\ud800":1}',
    `${'['.repeat(256)}${']'.repeat(256)}`
  ];
  for (const text of refused) {
    assert.throws(
      () => canonicalH5pJson(Buffer.from(text, 'utf8')),
      PackageFingerprintError,
      text
    );
  }
  // Invalid UTF-8 is not JSON either.
  assert.throws(
    () => canonicalH5pJson(Buffer.from([0x7b, 0xff, 0x7d])),
    PackageFingerprintError
  );
  // Nesting up to the catalogue's depth of 256 is fine (the root is level 1),
  // one level more is not.
  const deep = `{"a":${'['.repeat(255)}${']'.repeat(255)}}`;
  assert.equal(canonicalH5pJson(Buffer.from(deep)).toString(), deep);
  assert.throws(
    () =>
      canonicalH5pJson(
        Buffer.from(`{"a":${'['.repeat(256)}${']'.repeat(256)}}`)
      ),
    PackageFingerprintError
  );
});

test('a service entry whose date ends in a line feed is one, as for the catalogue', () => {
  const entry = (date) =>
    JSON.stringify({
      changes: [{ date, author: 'Catalogue export', log: '@version=1.2.3;' }]
    });
  assert.equal(
    canonicalH5pJson(Buffer.from(entry('01-02-03 4:05:06\n'))).toString(),
    '{}'
  );
  assert.notEqual(
    canonicalH5pJson(Buffer.from(entry('01-02-03 4:05:06\n\n'))).toString(),
    '{}'
  );
});

test('a package naming one file twice is refused', async (t) => {
  const file = await zipOf(t, [
    { path: 'h5p.json', text: '{}' },
    { path: 'content/a.png', text: 'a' },
    { path: 'content/a.png', text: 'b' }
  ]);
  await assert.rejects(readPackage(file), PackageFingerprintError);
});
