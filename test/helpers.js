/*
 * Fixtures shared by the test files here.
 *
 * Everything that creates state takes the test context and undoes itself
 * through `t.after`: a temp tree or an environment variable left behind is
 * invisible until it makes another test fail — or fills the disk.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

/** The repository root; the scripts and tracked assets live under it. */
const repoRoot = path.resolve(__dirname, '..');

/** One of the repository's scripts, by file name. */
const script = (name) => path.join(repoRoot, 'scripts', name);

/** A temp directory of this test's own, removed when the test ends. */
function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Sets environment variables for one test and puts the previous values back
 * afterwards — including "was not set at all", which every variable the host
 * reads treats differently from an empty one.
 */
function withEnv(t, values) {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]])
  );
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/**
 * Writes one H5P library directory under `root`: `library.json` from `meta`,
 * plus any `{ 'relative/path': contents }` files. Returns its path.
 */
async function writeLibrary(root, name, meta, files = {}) {
  const dir = path.join(root, name);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, 'library.json'),
    JSON.stringify(meta, null, 2)
  );
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(dir, file);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents);
  }
  return dir;
}

/**
 * Runs one of the scripts/ to completion. A non-zero exit is not an exception
 * here: the exit code and the output are what these tests assert on, so a
 * failure comes back like a result.
 */
function runScript(scriptPath, args = [], env = {}) {
  return execFileAsync(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env }
  }).catch((error) => error);
}

/**
 * A `.h5p` package read entry by entry with the ZIP reader under h5p-server:
 * its archive fingerprint (src/archive-fingerprint.ts), the bytes of
 * `content/content.json` and the entry names. The tests' own reader — the
 * host never reads a package back: it derives the fingerprint and the
 * content JSON of an export from the stored files, and these tests hold that
 * model against real packages. It measures a package and applies none of a
 * catalogue's limits (an `h5p.json` over 1 MiB is fingerprinted like any
 * other); a file named twice is refused by the fingerprint itself.
 */
async function readPackage(file) {
  // Compiled by `npm test` before any test file loads; required here so a
  // test file that needs only the helpers above loads without the build.
  const {
    CONTENT_JSON_ENTRY,
    FingerprintBuilder,
    H5P_JSON_ENTRY
  } = require('../build/src/archive-fingerprint');
  require('../build/src/zip-stream-patch').default();
  const yauzl = require(
    path.dirname(
      require.resolve('yauzl-promise/package.json', {
        paths: [
          path.dirname(
            require.resolve('@lumieducation/h5p-server/package.json')
          )
        ]
      })
    )
  );
  const builder = new FingerprintBuilder();
  const names = [];
  let contentJson;
  const zip = await yauzl.open(file);
  try {
    for (const entry of await zip.readEntries()) {
      const name = entry.fileName;
      if (name.endsWith('/')) continue;
      names.push(name);
      const chunks = [];
      for await (const chunk of await entry.openReadStream()) {
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (name === CONTENT_JSON_ENTRY) {
        assert.equal(contentJson, undefined, 'content.json named twice');
        contentJson = bytes;
      } else if (name === H5P_JSON_ENTRY) {
        builder.addH5pJson(bytes);
      } else {
        builder.add(
          name,
          bytes.length,
          crypto.createHash('sha256').update(bytes).digest('hex')
        );
      }
    }
  } finally {
    await zip.close();
  }
  return { fingerprint: builder.build(), contentJson, names: names.sort() };
}

module.exports = {
  readPackage,
  repoRoot,
  runScript,
  script,
  tmpDir,
  withEnv,
  writeLibrary
};
