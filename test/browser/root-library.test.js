const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { chromium } = require('playwright');

// The book is the only content this host creates (src/root-library.ts), so
// the editor page hides the choice of the main library. In a real browser:
// the committed page and bridge (web/), and in the form iframe the vendored
// library selector, legacy selector, confirmation dialog and core jQuery —
// only the editor shell that frames them and the form's semantics load are
// stand-ins. The parent page frames the editor on the same origin and
// records what the bridge posts to it.

const root = path.resolve(__dirname, '../..');
const origin = 'https://h5p-root.test';

// The content-type list the host serves with the hub off (offline-ajax.ts):
// more than the book, as a host with other libraries installed lists them.
// With tutorial and example links, which the selector shows for the chosen
// type when they are there (the host lists none today).
const links = (name) => ({
  tutorialUrl: `https://docs.test/${name}/tutorial`,
  exampleUrl: `https://docs.test/${name}/example`
});
const libraryList = [
  {
    name: 'H5P.InteractiveBook',
    majorVersion: 1,
    minorVersion: 15,
    title: 'Interactive Book',
    restricted: false,
    uberName: 'H5P.InteractiveBook 1.15',
    ...links('H5P.InteractiveBook')
  },
  {
    name: 'VMB.InteractiveBook',
    majorVersion: 1,
    minorVersion: 8,
    title: 'VMB Interactive Book',
    restricted: false,
    uberName: 'VMB.InteractiveBook 1.8',
    ...links('VMB.InteractiveBook')
  },
  {
    name: 'H5P.Column',
    majorVersion: 1,
    minorVersion: 18,
    title: 'Column',
    restricted: false,
    uberName: 'H5P.Column 1.18',
    ...links('H5P.Column')
  }
];

const editModel = (library, stored) => ({
  ...(stored ? { revision: 'rev-1', missingLibraries: [] } : {}),
  h5p: {
    integration: {
      libraryUrl: '/core/js',
      pluginCacheBuster: '?v=1',
      l10n: { H5P: {} },
      editor: { assets: {}, ajaxPath: '/ajax?action=' }
    },
    styles: [],
    // The outer chrome the bridge loads: the vendored editor script and its
    // strings (the form iframe copies `H5PEditor.t` and `language` from
    // them), then the stand-in for its editor shell.
    scripts: [
      '/editor/scripts/h5peditor-editor.js',
      '/editor/language/en.js',
      '/core/js/editor-stand-in.js'
    ],
    library,
    ...(stored ? { params: { chapters: [] }, metadata: { title: 'Book' } } : {})
  }
});

// `H5PEditor.Editor` as the vendored h5peditor-editor.js builds it, minus
// the asset loading: a form iframe, the bridge's `onIframeLoaded`, then the
// content-type list and the selector appended to `body > .h5p-editor`, set
// to the content's library.
const standIn = `
  window.H5P = window.H5P || { jQuery: function () {} };
  window.H5PEditor.Editor = function (library, state, mount, onIframeLoaded) {
      const self = this;
      const iframe = document.createElement('iframe');
      iframe.src = '/form';
      iframe.style.width = '700px';
      iframe.style.height = '400px';
      iframe.addEventListener('load', function () {
        const win = iframe.contentWindow;
        onIframeLoaded.call(win);
        win.H5P.jQuery.ajax({ url: '/ajax?action=libraries' }).done(
          function (data) {
            self.selector = new win.H5PEditor.LibrarySelector(
              data,
              library,
              state
            );
            self.selector.appendTo(
              win.H5P.jQuery('body > .h5p-editor').html('')
            );
            if (library) self.selector.setLibrary(library);
          }
        );
      });
      mount.appendChild(iframe);
      this.getLibrary = function () {
        return self.selector && self.selector.getCurrentLibrary();
      };
  };`;

// The form's semantics load: what the selector loads and when is the
// vendored code's; the form is a placeholder holding a nested library
// field's copy/paste buttons, which must stay.
const formPage = `<!doctype html>
<html>
  <body>
    <div class="h5p-editor"></div>
    <script src="/core/js/jquery.js"></script>
    <script src="/core/js/h5p.js"></script>
    <script src="/core/js/h5p-event-dispatcher.js"></script>
    <script src="/core/js/h5p-x-api-event.js"></script>
    <script src="/core/js/h5p-x-api.js"></script>
    <script src="/core/js/h5p-confirmation-dialog.js"></script>
    <script src="/editor/scripts/h5peditor.js"></script>
    <script src="/editor/scripts/h5peditor-library-selector.js"></script>
    <script src="/editor/scripts/h5peditor-selector-legacy.js"></script>
    <script>
      H5PEditor.LibrarySelector.prototype.loadSemantics = function (library) {
        const form = H5PEditor.$('<div class="form"><div class="tree"></div></div>');
        form.find('.tree').append(H5PEditor.createCopyPasteButtons());
        this.$parent.append(form);
        this.form = { library: library };
        window.loadedLibrary = library;
        this.trigger('editorloaded', library);
      };
    </script>
  </body>
</html>`;

const parentPage = (contentId, query) => `<!doctype html>
<html>
  <body>
    <script>
      window.messages = [];
      addEventListener('message', (event) => window.messages.push(event.data));
    </script>
    <iframe src="/editor/${contentId}${query}" style="width: 800px; height: 600px"></iframe>
  </body>
</html>`;

let browser;
test.before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  });
});
test.after(async () => {
  await browser?.close();
});

// `editAnswer`: the edit model's answer in place of the model, `query`: the
// editor page's, `until`: the parent message type to wait for.
async function editorPage(
  t,
  contentId,
  library,
  { editAnswer, query = '', until = 'ready' } = {}
) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'browser JavaScript errors'));
  await page.route(`${origin}/**`, (route) => {
    const url = new URL(route.request().url());
    const json = (body) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify(body)
      });
    if (url.pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: parentPage(contentId, query)
      });
    }
    if (url.pathname === `/editor/${contentId}`) {
      return route.fulfill({ path: path.join(root, 'web/editor-host.html') });
    }
    if (url.pathname.startsWith('/web/')) {
      return route.fulfill({ path: path.join(root, url.pathname) });
    }
    if (url.pathname === `/api/v1/content/${contentId}/edit`) {
      return editAnswer
        ? route.fulfill({
            status: editAnswer.status,
            contentType: 'application/json',
            body: JSON.stringify(editAnswer.body)
          })
        : json(editModel(library, contentId !== 'new'));
    }
    if (url.pathname === '/core/js/editor-stand-in.js') {
      return route.fulfill({
        contentType: 'text/javascript',
        body: standIn
      });
    }
    if (url.pathname === '/form') {
      return route.fulfill({ contentType: 'text/html', body: formPage });
    }
    if (url.pathname.startsWith('/core/js/')) {
      return route.fulfill({
        path: path.join(root, 'assets/h5p', url.pathname)
      });
    }
    if (url.pathname.startsWith('/editor/')) {
      return route.fulfill({
        path: path.join(root, 'assets/h5p', url.pathname)
      });
    }
    if (
      url.pathname === '/ajax' &&
      url.searchParams.get('action') === 'libraries'
    ) {
      return json(libraryList);
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin);
  await page.waitForFunction(
    (type) => window.messages.some((message) => message.type === type),
    until
  );
  const form = page.frameLocator('iframe').frameLocator('iframe');
  return { page, form };
}

async function assertRootChoiceHidden(form) {
  const select = form.locator('select[name=h5peditor-library]');
  assert.equal(await select.count(), 1, 'the selector still loads the form');
  assert.equal(await select.isVisible(), false);
  const rootButtons = form.locator(
    'body > .h5p-editor > .h5peditor-copypaste-wrap'
  );
  assert.equal(await rootButtons.count(), 1);
  assert.equal(
    await rootButtons.isVisible(),
    false,
    'the top-level copy/paste stays hidden once the form has loaded'
  );
  for (const link of ['.h5p-tutorial-url', '.h5p-example-url']) {
    assert.equal(
      await form.locator(link).isVisible(),
      false,
      `${link} stays out of sight although the type names one`
    );
  }
  assert.equal(
    await form.locator('.tree .h5peditor-copypaste-wrap').isVisible(),
    true,
    "a nested library field's copy/paste is untouched"
  );
}

test('a new content opens on the book with no choice of the main library', async (t) => {
  const { page, form } = await editorPage(t, 'new', 'VMB.InteractiveBook 1.8');
  assert.equal(
    await form.locator('body').evaluate(() => window.loadedLibrary),
    'VMB.InteractiveBook 1.8'
  );
  await assertRootChoiceHidden(form);
  assert.deepEqual(
    (await page.evaluate(() => window.messages)).map((message) => message.type),
    ['ready'],
    'opening on the book is no edit'
  );
});

test('a stored content on another root still opens on it, without the choice', async (t) => {
  const { page, form } = await editorPage(t, '7', 'H5P.InteractiveBook 1.15');
  assert.equal(
    await form.locator('body').evaluate(() => window.loadedLibrary),
    'H5P.InteractiveBook 1.15'
  );
  await assertRootChoiceHidden(form);
  const [ready] = await page.evaluate(() => window.messages);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.revision, 'rev-1');
});

test('without a book root installed, a new content fails to load with the host code, in the page language', async (t) => {
  const message =
    'VMB.InteractiveBook is not installed on the editor service, so no book can be created. Contact the administrator.';
  const { page } = await editorPage(t, 'new', undefined, {
    editAnswer: {
      status: 503,
      body: { error: message, code: 'rootLibraryUnavailable', detail: message }
    },
    query: '?lang=ru',
    until: 'error'
  });
  const [error] = await page.evaluate(() => window.messages);
  assert.equal(error.type, 'error');
  assert.equal(error.status, 503);
  assert.equal(error.code, 'rootLibraryUnavailable');
  assert.match(error.message, /^На сервисе редактора не установлена/);
  assert.match(
    await page.frameLocator('iframe').locator('#host-error').textContent(),
    /VMB\.InteractiveBook/
  );
});
