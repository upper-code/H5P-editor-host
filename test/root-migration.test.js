const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  convertBook,
  resolveBookRootPair
} = require('../build/src/root-migration');
const {
  contentRevision,
  withContentLock
} = require('../build/src/content-transactions');
const { runScript, script, tmpDir, writeLibrary } = require('./helpers');

const migrate = script('migrate-root-to-vmb.mjs');

const library = (machineName, major, minor, files = {}) => [
  `${machineName}-${major}.${minor}`,
  {
    machineName,
    majorVersion: major,
    minorVersion: minor,
    patchVersion: 0,
    runnable: machineName.endsWith('InteractiveBook') ? 1 : 0
  },
  files
];

// The book's own shape (VMB.InteractiveBook 1.6): a list of a one-field
// group, `chapters` → `item` → `chapter`, beside other library fields.
const bookSemantics = (columns, cover = ['H5P.Image 1.1']) =>
  JSON.stringify([
    { name: 'coverMedium', type: 'library', options: cover },
    {
      name: 'chapters',
      type: 'list',
      field: {
        name: 'item',
        type: 'group',
        fields: [{ name: 'chapter', type: 'library', options: columns }]
      }
    }
  ]);

/**
 * A data directory with installed libraries — the newest book accepting
 * VMB.Column 1.6 and 1.7, of which 1.6 is installed — and the given books,
 * `{ tenant, id, metadata, content }`, as raw file contents when strings.
 */
async function dataDir(t, books, { libraries = true } = {}) {
  const root = tmpDir(t, 'host-root-migration-');
  const librariesDir = path.join(root, 'libraries');
  fs.mkdirSync(librariesDir, { recursive: true });
  if (libraries) {
    for (const entry of [
      library('VMB.InteractiveBook', 1, 6, {
        'semantics.json': bookSemantics(['VMB.Column 1.5'])
      }),
      library('VMB.InteractiveBook', 1, 8, {
        'semantics.json': bookSemantics(['VMB.Column 1.6', 'VMB.Column 1.7'])
      }),
      library('VMB.Column', 1, 5),
      library('VMB.Column', 1, 6),
      library('H5P.InteractiveBook', 1, 15, {
        'semantics.json': bookSemantics(['H5P.Column 1.18'])
      })
    ]) {
      await writeLibrary(librariesDir, ...entry);
    }
  }
  fs.mkdirSync(path.join(root, 'tenants'), { recursive: true });
  for (const { tenant = 'dev1', id, metadata, content } of books) {
    const dir = path.join(root, 'tenants', tenant, 'content', id);
    fs.mkdirSync(dir, { recursive: true });
    const text = (value) =>
      typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    fs.writeFileSync(path.join(dir, 'h5p.json'), text(metadata));
    fs.writeFileSync(path.join(dir, 'content.json'), text(content));
  }
  return root;
}

const stockMetadata = (extra = {}) => ({
  title: 'Stock',
  language: 'en',
  mainLibrary: 'H5P.InteractiveBook',
  authorComments: '@id=0b0e6c86-3d0e-4c4c-9a55-8d6a3a8c1f10;',
  preloadedDependencies: [
    { machineName: 'H5P.InteractiveBook', majorVersion: 1, minorVersion: 15 },
    { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 18 },
    { machineName: 'H5P.AdvancedText', majorVersion: 1, minorVersion: 1 },
    { machineName: 'H5P.Column', majorVersion: 1, minorVersion: 16 }
  ],
  ...extra
});

const stockContent = () => ({
  chapters: [
    {
      library: 'H5P.Column 1.18',
      subContentId: 'a',
      params: {
        content: [
          {
            content: {
              library: 'H5P.AdvancedText 1.1',
              params: { text: '<p>Kept</p>' }
            }
          },
          // Nested content is left as it is, whatever it is.
          { content: { library: 'H5P.Column 1.18', params: {} } }
        ]
      }
    },
    { library: 'VMB.Column 1.5', params: { content: [] } },
    { library: 'VMB.Column 1.6', params: { content: [] } }
  ],
  behaviour: { defaultTableOfContents: true }
});

const read = (root, tenant, id, file) =>
  JSON.parse(
    fs.readFileSync(
      path.join(root, 'tenants', tenant, 'content', id, file),
      'utf8'
    )
  );

const files = (root) => {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
};

test('the pair is the newest installed book and the newest installed column it accepts', async (t) => {
  const root = await dataDir(t, []);
  assert.deepEqual(await resolveBookRootPair(path.join(root, 'libraries')), {
    book: 'VMB.InteractiveBook 1.8',
    column: 'VMB.Column 1.6'
  });
  const bare = await dataDir(t, [], { libraries: false });
  await assert.rejects(
    resolveBookRootPair(path.join(bare, 'libraries')),
    /VMB\.InteractiveBook is not installed/
  );
});

test('a stock book converts like the embedder import: root, both pairs, chapters', () => {
  const pair = { book: 'VMB.InteractiveBook 1.8', column: 'VMB.Column 1.6' };
  const converted = convertBook(stockMetadata(), stockContent(), pair);
  assert.equal(converted.metadata.mainLibrary, 'VMB.InteractiveBook');
  assert.deepEqual(converted.metadata.preloadedDependencies, [
    { machineName: 'VMB.InteractiveBook', majorVersion: 1, minorVersion: 8 },
    { machineName: 'VMB.Column', majorVersion: 1, minorVersion: 6 },
    { machineName: 'H5P.AdvancedText', majorVersion: 1, minorVersion: 1 }
  ]);
  assert.equal(converted.metadata.title, 'Stock');
  assert.equal(
    converted.metadata.authorComments,
    stockMetadata().authorComments
  );
  assert.deepEqual(
    converted.content.chapters.map((chapter) => chapter.library),
    ['VMB.Column 1.6', 'VMB.Column 1.6', 'VMB.Column 1.6']
  );
  assert.deepEqual(
    converted.content.chapters[0].params,
    stockContent().chapters[0].params
  );
  assert.equal(converted.content.chapters[0].subContentId, 'a');
  assert.deepEqual(converted.content.behaviour, stockContent().behaviour);
  assert.equal(converted.chapters, 2, 'the chapter on 1.6 already was');
});

test('a dry run lists the stock books and writes nothing', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() },
    {
      id: '8',
      metadata: { ...stockMetadata(), mainLibrary: 'VMB.InteractiveBook' },
      content: { chapters: [] }
    },
    { tenant: 'other', id: '3', metadata: stockMetadata(), content: {} }
  ]);
  const before = files(root);
  const run = await runScript(migrate, ['--data-dir', root]);
  assert.equal(run.code ?? 0, 0, run.stderr);
  assert.match(run.stdout, /^would-convert tenant=dev1 content=7 chapters=2$/m);
  assert.match(
    run.stdout,
    /^would-convert tenant=other content=3 chapters=0$/m
  );
  assert.doesNotMatch(run.stdout, /content=8/);
  assert.match(
    run.stdout,
    /Dry run: target VMB\.InteractiveBook 1\.8 \+ VMB\.Column 1\.6; stock books 2, to convert 2, preview copies left 0, failed 0\./
  );
  // No path, no title, no content in the output.
  assert.doesNotMatch(run.stdout + run.stderr, new RegExp(root));
  assert.doesNotMatch(run.stdout, /Stock|Kept/);
  assert.deepEqual(files(root), before);
});

test('apply converts under the content lock, backs both files up and is idempotent', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() },
    {
      id: '8',
      metadata: { ...stockMetadata(), mainLibrary: 'VMB.InteractiveBook' },
      content: { chapters: [{ library: 'H5P.Column 1.18', params: {} }] }
    },
    // Unreadable JSON: journalled, the run goes on.
    { id: '9', metadata: '{"mainLibrary": "H5P.', content: {} },
    { id: '10', metadata: stockMetadata(), content: '{"chapters": [' },
    { id: '11', metadata: stockMetadata(), content: stockContent() }
  ]);
  const shelf = tmpDir(t, 'shelf-tenants-');
  fs.mkdirSync(path.join(shelf, 'dev1'));
  fs.writeFileSync(
    path.join(shelf, 'dev1', 'preview-slots.json'),
    JSON.stringify({
      slots: {
        'a3c1f9de-6b2e-4f7a-8c1d-2e5b7a9c0d13': {
          current: { contentId: '11' },
          previous: [{ contentId: '12' }]
        }
      }
    })
  );
  const contentRoot = path.join(root, 'tenants', 'dev1', 'content');
  const revisionBefore = await contentRevision(contentRoot, '7');
  const stockFiles = {
    'h5p.json': fs.readFileSync(path.join(contentRoot, '7', 'h5p.json')),
    'content.json': fs.readFileSync(path.join(contentRoot, '7', 'content.json'))
  };
  const backup = path.join(tmpDir(t, 'root-backup-'), 'run-1');

  const applied = await runScript(migrate, [
    '--data-dir',
    root,
    '--shelf-tenants-dir',
    shelf,
    '--apply',
    '--backup-dir',
    backup
  ]);
  assert.equal(applied.code, 1, 'a failed book fails the run');
  assert.match(applied.stdout, /^converted tenant=dev1 content=7 chapters=2$/m);
  assert.match(applied.stdout, /^skipped-preview tenant=dev1 content=11$/m);
  assert.match(
    applied.stderr,
    /^failed tenant=dev1 content=9 reason=h5p-json-invalid$/m
  );
  assert.match(
    applied.stderr,
    /^failed tenant=dev1 content=10 reason=content-json-invalid$/m
  );
  assert.match(
    applied.stdout,
    /Applied: .*stock books 3, converted 1, preview copies left 1, failed 2\./
  );

  const metadata = read(root, 'dev1', '7', 'h5p.json');
  assert.equal(metadata.mainLibrary, 'VMB.InteractiveBook');
  assert.deepEqual(
    read(root, 'dev1', '7', 'content.json').chapters.map((c) => c.library),
    ['VMB.Column 1.6', 'VMB.Column 1.6', 'VMB.Column 1.6']
  );
  assert.notEqual(await contentRevision(contentRoot, '7'), revisionBefore);
  for (const [name, bytes] of Object.entries(stockFiles)) {
    assert.deepEqual(
      fs.readFileSync(path.join(backup, 'dev1', '7', name)),
      bytes,
      `${name} backed up as it was`
    );
  }
  // An already converted book and the preview copy are left alone.
  assert.equal(
    read(root, 'dev1', '8', 'content.json').chapters[0].library,
    'H5P.Column 1.18'
  );
  assert.equal(
    read(root, 'dev1', '11', 'h5p.json').mainLibrary,
    'H5P.InteractiveBook'
  );
  assert.equal(
    fs.readFileSync(path.join(backup, 'migration.log'), 'utf8'),
    [
      'converted tenant=dev1 content=7 chapters=2',
      'failed tenant=dev1 content=9 reason=h5p-json-invalid',
      'failed tenant=dev1 content=10 reason=content-json-invalid',
      'skipped-preview tenant=dev1 content=11',
      ''
    ].join('\n')
  );
  // No temporary file or lock left in the content directory.
  assert.deepEqual(fs.readdirSync(path.join(contentRoot, '7')).sort(), [
    'content.json',
    'h5p.json'
  ]);

  // A second run changes nothing.
  const after = files(root);
  const again = await runScript(migrate, [
    '--data-dir',
    root,
    '--shelf-tenants-dir',
    shelf,
    '--apply',
    '--backup-dir',
    path.join(path.dirname(backup), 'run-2')
  ]);
  assert.equal(again.code, 1);
  assert.match(again.stdout, /converted 0, preview copies left 1, failed 2\./);
  assert.deepEqual(files(root), after);
});

test('apply refuses without its safeguards, and without the VMB pair writes nothing', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() }
  ]);
  const before = files(root);
  const backups = tmpDir(t, 'root-backup-');
  for (const args of [
    ['--apply', '--include-previews'],
    ['--apply', '--backup-dir', path.join(backups, 'a')],
    ['--unknown'],
    [
      '--apply',
      '--include-previews',
      '--backup-dir',
      backups // exists already
    ]
  ]) {
    const run = await runScript(migrate, ['--data-dir', root, ...args]);
    assert.equal(run.code, 2, `${args.join(' ')}: ${run.stdout}`);
  }
  assert.deepEqual(files(root), before);

  const bare = await dataDir(
    t,
    [{ id: '7', metadata: stockMetadata(), content: stockContent() }],
    { libraries: false }
  );
  const bareBefore = files(bare);
  const refused = await runScript(migrate, [
    '--data-dir',
    bare,
    '--apply',
    '--include-previews',
    '--backup-dir',
    path.join(backups, 'b')
  ]);
  assert.equal(refused.code, 2);
  assert.match(
    refused.stderr,
    /Nothing was changed: VMB\.InteractiveBook is not installed\./
  );
  assert.deepEqual(files(bare), bareBefore);
  assert.equal(fs.existsSync(path.join(backups, 'b')), false);
});

test('a tenant whose content lock another process holds is journalled and left as it was', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() }
  ]);
  const contentRoot = path.join(root, 'tenants', 'dev1', 'content');
  const before = files(path.join(contentRoot, '7'));
  const run = await withContentLock(contentRoot, () =>
    runScript(
      migrate,
      [
        '--data-dir',
        root,
        '--include-previews',
        '--apply',
        '--backup-dir',
        path.join(tmpDir(t, 'root-backup-'), 'run')
      ],
      { H5P_HOST_MUTATION_WAIT_MS: '300' }
    )
  );
  assert.equal(run.code, 1, run.stdout);
  assert.match(
    run.stderr,
    /^failed tenant=dev1 content=- reason=content-locked$/m
  );
  assert.match(run.stdout, /stock books 0, converted 0, .*failed 1\./);
  assert.deepEqual(files(path.join(contentRoot, '7')), before);
});

test('a preview journal of another shape, or a malformed lock setting, stops the run before any book', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() }
  ]);
  const before = files(root);
  const backups = tmpDir(t, 'root-backup-');
  let run = 0;
  for (const journal of [
    { slots: 'damaged' },
    null,
    { slots: { book: { current: { contentId: 7 }, previous: [] } } },
    { slots: { book: { current: { contentId: '7' }, previous: {} } } }
  ]) {
    const shelf = tmpDir(t, 'shelf-tenants-');
    fs.mkdirSync(path.join(shelf, 'dev1'));
    fs.writeFileSync(
      path.join(shelf, 'dev1', 'preview-slots.json'),
      JSON.stringify(journal)
    );
    const refused = await runScript(migrate, [
      '--data-dir',
      root,
      '--shelf-tenants-dir',
      shelf,
      '--apply',
      '--backup-dir',
      path.join(backups, `run-${(run += 1)}`)
    ]);
    assert.equal(refused.code, 2, JSON.stringify(journal));
    assert.match(
      refused.stderr,
      /preview journal of tenant dev1 is not in the form/
    );
  }
  const malformed = await runScript(
    migrate,
    [
      '--data-dir',
      root,
      '--include-previews',
      '--apply',
      '--backup-dir',
      path.join(backups, 'malformed')
    ],
    { H5P_HOST_MUTATION_WAIT_MS: '30_000' }
  );
  assert.equal(malformed.code, 2);
  assert.match(malformed.stderr, /Nothing was changed: A content lock setting/);
  assert.equal(fs.existsSync(path.join(backups, 'malformed')), false);
  assert.doesNotMatch(malformed.stderr, /30_000/);
  assert.deepEqual(files(root), before);
});

test('the column is the one the chapter field accepts, whatever other fields name', async (t) => {
  const librariesDir = tmpDir(t, 'host-root-libraries-');
  await writeLibrary(
    librariesDir,
    ...library('VMB.InteractiveBook', 1, 9, {
      'semantics.json': bookSemantics(['VMB.Column 1.6'], ['VMB.Column 1.7'])
    })
  );
  await writeLibrary(librariesDir, ...library('VMB.Column', 1, 6));
  await writeLibrary(librariesDir, ...library('VMB.Column', 1, 7));
  assert.deepEqual(await resolveBookRootPair(librariesDir), {
    book: 'VMB.InteractiveBook 1.9',
    column: 'VMB.Column 1.6'
  });
});

test('a chapter named in the hyphen spelling moves too, and metadata that is no object fails', async (t) => {
  const pair = { book: 'VMB.InteractiveBook 1.8', column: 'VMB.Column 1.6' };
  const converted = convertBook(
    stockMetadata(),
    { chapters: [{ library: 'H5P.Column-1.18', params: {} }] },
    pair
  );
  assert.equal(converted.content.chapters[0].library, 'VMB.Column 1.6');
  assert.equal(converted.chapters, 1);

  const root = await dataDir(t, [
    { id: '7', metadata: '[]', content: {} },
    { id: '8', metadata: { title: 'No root' }, content: {} }
  ]);
  const run = await runScript(migrate, ['--data-dir', root]);
  assert.equal(run.code, 1);
  assert.match(
    run.stderr,
    /^failed tenant=dev1 content=7 reason=h5p-json-invalid$/m
  );
  assert.match(
    run.stderr,
    /^failed tenant=dev1 content=8 reason=h5p-json-invalid$/m
  );
});

test('--include-previews converts the preview copies like any book', async (t) => {
  const root = await dataDir(t, [
    { id: '11', metadata: stockMetadata(), content: stockContent() }
  ]);
  const run = await runScript(migrate, [
    '--data-dir',
    root,
    '--include-previews',
    '--apply',
    '--backup-dir',
    path.join(tmpDir(t, 'root-backup-'), 'run')
  ]);
  assert.equal(run.code ?? 0, 0, run.stderr);
  assert.match(run.stdout, /^converted tenant=dev1 content=11 chapters=2$/m);
  assert.equal(
    read(root, 'dev1', '11', 'h5p.json').mainLibrary,
    'VMB.InteractiveBook'
  );
});

test('a book directory without h5p.json fails under the lock and is not counted as a stock book', async (t) => {
  const root = await dataDir(t, [
    { id: '7', metadata: stockMetadata(), content: stockContent() }
  ]);
  fs.mkdirSync(path.join(root, 'tenants', 'dev1', 'content', '8'));
  const run = await runScript(migrate, [
    '--data-dir',
    root,
    '--include-previews',
    '--apply',
    '--backup-dir',
    path.join(tmpDir(t, 'root-backup-'), 'run')
  ]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /^converted tenant=dev1 content=7 chapters=2$/m);
  assert.match(
    run.stderr,
    /^failed tenant=dev1 content=8 reason=h5p-json-unreadable$/m
  );
  assert.match(run.stdout, /stock books 1, converted 1, .*failed 1\./);
});
