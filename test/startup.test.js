const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { repoRoot, tmpDir } = require('./helpers');

async function runHost(t, settings, stopWhenStarted = false) {
  const dataDir = tmpDir(t, 'host-start-');
  if (stopWhenStarted) {
    // Exercise recovery's wait timer and the process-lock heartbeat at startup.
    fs.mkdirSync(path.join(dataDir, 'tenants', 'existing', 'content'), {
      recursive: true
    });
  }
  const child = spawn(process.execPath, ['build/src/main.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'info',
      H5P_HOST_SHARED_SECRET: 'startup-test-secret',
      H5P_HOST_DATA_DIR: dataDir,
      H5P_LIBRARIES_DIR: path.join(dataDir, 'libraries'),
      H5P_HOST_UPLOAD_TMP_DIR: path.join(dataDir, 'upload-tmp'),
      ...settings
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let stopping = false;
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (
      stopWhenStarted &&
      !stopping &&
      output.includes('H5P editor host started')
    ) {
      stopping = true;
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  t.after(() => {
    clearTimeout(timer);
    child.kill('SIGKILL');
  });
  const code = await exited;
  clearTimeout(timer);
  return { code, output };
}

const timerSettings = [
  'H5P_HOST_MUTATION_WAIT_MS',
  'H5P_HOST_RECOVERY_WAIT_MS',
  'H5P_HOST_TEMP_SWEEP_INTERVAL_MS',
  'H5P_HOST_JOURNAL_SWEEP_INTERVAL_MS',
  'H5P_HOST_SHUTDOWN_GRACE_MS',
  'H5P_HOST_IMPORT_TIMEOUT_MS'
];

// Invalid limits must stop the process before it listens, including on a fresh
// deployment where no request has acquired a content lock yet.
for (const [name, value] of [
  ['H5P_HOST_SHUTDOWN_GRACE_MS', '30_000'],
  // The content lock reads a zero budget as "no limit".
  ['H5P_HOST_MUTATION_WAIT_MS', '0'],
  ...timerSettings.map((name) => [name, String(2 ** 31)]),
  ['H5P_HOST_LOCK_STALE_MS', String(3 * (2 ** 31 - 1) + 1)],
  ['H5P_HOST_LOCK_MAX_HOLD_MS', '1h'],
  ['H5P_HOST_RAW_ARCHIVE_MAX_BYTES', '1GB'],
  ['H5P_HOST_MAX_BOOK_BYTES', '500MiB'],
  ['H5P_HOST_MAX_BOOK_BYTES', '0'],
  ['H5P_HOST_MAX_BOOK_BYTES', '1.5']
]) {
  test(`${name}=${value} stops startup before the port opens`, async (t) => {
    const { code, output } = await runHost(t, { [name]: value });
    assert.equal(code, 1, `the start failed: ${output}`);
    assert.match(output, new RegExp(`${name} must be a (?:whole )?number`));
    assert.doesNotMatch(output, /H5P editor host started/);
    assert.doesNotMatch(output, /TimeoutOverflowWarning/);
  });
}

for (const limit of [0, 2 ** 31 - 1]) {
  test(`timer budgets of ${limit} allow startup and graceful shutdown`, async (t) => {
    const settings = Object.fromEntries(
      timerSettings.map((name) => [name, String(limit)])
    );
    settings.H5P_HOST_IMPORT_TIMEOUT_MS = String(Math.max(1, limit));
    settings.H5P_HOST_MUTATION_WAIT_MS = String(Math.max(1, limit));
    settings.H5P_HOST_LOCK_STALE_MS = String(Math.max(1000, 3 * limit));
    // These values are ages, not timer delays; they may exceed 2^31 - 1.
    for (const name of [
      'H5P_HOST_TENANT_CACHE_TTL_MS',
      'H5P_HOST_READINESS_CACHE_MS',
      'H5P_HOST_OPERATION_RETENTION_MS',
      'H5P_HOST_TEMP_FILE_LIFETIME_MS',
      'H5P_HOST_LOCK_MAX_HOLD_MS'
    ]) {
      settings[name] = String(2 ** 32);
    }
    const { code, output } = await runHost(t, settings, true);
    assert.equal(code, 0, output);
    assert.match(output, /H5P editor host started/);
    assert.match(output, /H5P editor host stopped/);
    assert.doesNotMatch(output, /TimeoutOverflowWarning/);
  });
}

// The temporary-file janitor sweeps the export directory by modification
// time, and an export that waits on a slow read writes nothing meanwhile: a
// lifetime below the publication export timeout could remove the package of
// an export that is still running. A blank timeout is the default (300 s).
for (const [lifetime, timeout] of [
  ['59999', '60000'],
  ['299999', '']
]) {
  test(`a temporary-file lifetime of ${lifetime} below the publication export timeout (${timeout || 'default'}) stops startup before the port opens`, async (t) => {
    const { code, output } = await runHost(t, {
      H5P_HOST_TEMP_FILE_LIFETIME_MS: lifetime,
      H5P_HOST_TEMP_SWEEP_INTERVAL_MS: '900000',
      H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: timeout
    });
    assert.equal(code, 1, `the start failed: ${output}`);
    assert.match(
      output,
      new RegExp(
        `H5P_HOST_TEMP_FILE_LIFETIME_MS \\(${lifetime}\\) must be at least ` +
          `H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS \\(${timeout || '300000'}\\)`
      )
    );
    assert.doesNotMatch(output, /H5P editor host started/);
  });
}

// Only a lifetime the janitor would apply is refused: one that covers the
// timeout starts, and so does any value while the janitor is off (a lifetime
// or a sweep interval of 0).
for (const [name, lifetime, interval, janitor] of [
  ['equal to the publication export timeout', '60000', '900000', true],
  ['above the publication export timeout', '60001', '900000', true],
  ['of 0', '0', '900000', false],
  ['below the timeout with a sweep interval of 0', '59999', '0', false]
]) {
  test(`a temporary-file lifetime ${name} allows startup`, async (t) => {
    const { code, output } = await runHost(
      t,
      {
        H5P_HOST_TEMP_FILE_LIFETIME_MS: lifetime,
        H5P_HOST_TEMP_SWEEP_INTERVAL_MS: interval,
        H5P_HOST_PUBLICATION_EXPORT_TIMEOUT_MS: '60000'
      },
      true
    );
    assert.equal(code, 0, output);
    assert.match(output, /H5P editor host started/);
    assert.match(output, /H5P editor host stopped/);
    const disabled = /Temporary-file janitor disabled by configuration/;
    if (janitor) assert.doesNotMatch(output, disabled);
    else assert.match(output, disabled);
  });
}
