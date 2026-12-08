import { H5PEditor, LibraryName } from '@lumieducation/h5p-server';

import HostError from './errors';
import resolveLibraries from './library-resolution';

/**
 * The one main ("root") library a content this host creates may have: the
 * book, `VMB.InteractiveBook`. The editor page offers no other — a new
 * content opens on the newest installed version (`newContentLibrary`) and
 * the page hides the top-level content-type selector (web/editor-host.js) —
 * and the writes an author or a generator makes refuse any other
 * (`assertSaveRoot`), so a crafted request cannot store one either. A
 * content stored before the rule keeps its own root: it opens and saves as
 * it did, and may move to the book root, but not to a third library.
 *
 * The import routes are not bound by it: the embedder imports published
 * packages as they are (its preview copies), and converts the stock
 * `H5P.InteractiveBook` of an author's import itself before the host sees
 * it. The codes are the embedder's own for the same refusals, so it words
 * them for the author whichever side refused.
 */
export const BOOK_ROOT = 'VMB.InteractiveBook';

/** `422`: a write would store a content on another root library. */
export const ROOT_LIBRARY_NOT_ALLOWED = 'rootLibraryNotAllowed';

/** `503`: no version of the book root is installed to create a book on. */
export const ROOT_LIBRARY_UNAVAILABLE = 'rootLibraryUnavailable';

/**
 * The library a new content opens on: the newest installed version of the
 * book root, `Name major.minor` — the version the editor's own save would
 * upgrade an older one to. No installed version is the deployment's
 * configuration, not the author's doing: a `503` with its code, before any
 * editor is built on a content type the author could not save.
 */
export async function newContentLibrary(editor: H5PEditor): Promise<string> {
  const library = (await resolveLibraries(editor, [BOOK_ROOT]))[BOOK_ROOT];
  if (!library) {
    throw new HostError(
      `${BOOK_ROOT} is not installed on the editor service, so no book can ` +
        'be created. Contact the administrator.',
      503,
      { code: ROOT_LIBRARY_UNAVAILABLE }
    );
  }
  return library;
}

/**
 * The root check of a save body's `library` (`Name major.minor`, already
 * a string): the book root; for a stored content (`contentId`) also the
 * machine name its `h5p.json` names as `mainLibrary`, read through the
 * caller's content transaction, so under the lock its write holds. Any
 * other is `422 rootLibraryNotAllowed`, before anything is written.
 */
export async function assertSaveRoot(
  editor: H5PEditor,
  contentId: string | undefined,
  library: string
): Promise<void> {
  let machineName: string;
  try {
    ({ machineName } = LibraryName.fromUberName(library, {
      useWhitespace: true
    }));
  } catch {
    throw new HostError('Invalid library name.', 400);
  }
  if (machineName === BOOK_ROOT) {
    return;
  }
  if (
    contentId !== undefined &&
    (await editor.contentStorage.getMetadata(contentId)).mainLibrary ===
      machineName
  ) {
    return;
  }
  // The machine name only: it parsed, so it is a plain identifier the
  // author can recognise, never a path — named while it is of a sane length.
  throw new HostError(
    `Only ${BOOK_ROOT} books can be created or saved here` +
      (machineName.length <= 200 ? `; this content is ${machineName}.` : '.') +
      ' No changes were saved.',
    422,
    { code: ROOT_LIBRARY_NOT_ALLOWED }
  );
}
