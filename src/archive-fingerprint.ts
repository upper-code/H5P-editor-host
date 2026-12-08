import crypto from 'crypto';

import HostError from './errors';

/**
 * The archive fingerprint of a book package, policy version 2 ("fp2"), as the
 * catalogue (DistributorApp) computes it for a publication: the manifest of
 * every file of the package except exactly `content/content.json` — its path,
 * the size and the SHA-256 of its inflated bytes — sorted by path, hashed into
 * `fp2:<sha256 hex>`. Entry order, timestamps and the deflate level do not
 * change it; added, removed or renamed files, media, library files and
 * `h5p.json` do.
 *
 * The catalogue is the authority: it fingerprints every package it receives
 * and decides the version series from its own value. The host computes the
 * same value for the publication preflight so the embedder can propose a
 * patch (same base) or a minor (changed base) before it sends anything, and
 * so a content-only publication can be refused when the base changed. A value
 * that differs from the catalogue's is therefore not a safety problem — the
 * catalogue raises the series itself — but every rule here is a 1:1 port, and
 * `test/fixtures/h5p-json-canonical-fixture.json`, a verbatim copy of the
 * catalogue's shared fixture, pins the bytes. A change of any rule is a new
 * policy version on both sides, never an edit in place.
 *
 * `h5p.json` counts by its canonical form (`canonicalH5pJson`). Its rules,
 * all of which a stock `JSON.parse`/`JSON.stringify` round trip would break:
 * - object keys sorted recursively by UTF-16 code units (JavaScript's default
 *   sort), array order kept (`preloadedDependencies` order is part of the
 *   base: the player loads scripts and styles in that order);
 * - number tokens exactly as written (`1.0` stays `1.0`; `JSON.stringify`
 *   would write `1`);
 * - strings written as `JSON.stringify` writes them;
 * - a key named twice in one object, an unpaired surrogate escape, invalid
 *   JSON or UTF-8, or a root that is not an object refuses the package (the
 *   catalogue refuses it too, so publishing it is pointless);
 * - in the root `changes` array, every export-only service entry (the version
 *   stamp a catalogue export writes, `isServiceVersionEntry`) is removed;
 *   version markers in the other direct entries' string `log` are removed,
 *   keeping their author text and other fields; and
 *   a `changes` left empty — or empty to begin with — is left out, so a
 *   re-imported export and the original have one fingerprint.
 */
export const FINGERPRINT_POLICY_VERSION = 2;

/** The entry the fingerprint leaves out: the content changes per version. */
export const CONTENT_JSON_ENTRY = 'content/content.json';

/** The entry fingerprinted by its canonical form. */
export const H5P_JSON_ENTRY = 'h5p.json';

/**
 * The largest `h5p.json` the catalogue reads (`SplitPackage.MaxH5pJsonBytes`):
 * a larger one refuses the package there.
 */
export const MAX_H5P_JSON_BYTES = 1024 * 1024;

/** The catalogue's JsonDocument `MaxDepth`: nesting deeper is invalid JSON. */
const MAX_DEPTH = 256;

/**
 * A package the catalogue would refuse while fingerprinting it. The message is
 * written for the author (no paths of this host), so it is answered as is.
 */
export class PackageFingerprintError extends HostError {
  public constructor(message: string) {
    super(message, 422, { code: 'publication-package-invalid' });
  }
}

/** A surrogate code unit that is not half of a pair. */
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A parsed JSON value that remembers each number's source token. */
type Value =
  | { kind: 'object'; entries: [string, Value][] }
  | { kind: 'array'; items: Value[] }
  | { kind: 'string'; value: string }
  | { kind: 'number'; token: string }
  | { kind: 'literal'; token: 'true' | 'false' | 'null' };

/**
 * A strict RFC 8259 parser — what the catalogue's `JsonDocument` accepts, no
 * comments, no trailing commas — that keeps number tokens raw and refuses a
 * duplicate key or an unpaired surrogate escape where `JSON.parse` would
 * silently keep the last key and the lone surrogate.
 */
class StrictJsonParser {
  private at = 0;

  public constructor(private readonly text: string) {}

  public parse(): Value {
    this.skipWhitespace();
    const value = this.value(0);
    this.skipWhitespace();
    if (this.at !== this.text.length) this.fail();
    return value;
  }

  private fail(): never {
    throw new PackageFingerprintError('h5p.json is not valid JSON.');
  }

  private skipWhitespace(): void {
    while (this.at < this.text.length) {
      const c = this.text.charCodeAt(this.at);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      this.at++;
    }
  }

  private value(depth: number): Value {
    const c = this.text[this.at];
    if (c === '{' || c === '[') {
      // The catalogue reads the root at depth 1; nesting past its MaxDepth is
      // invalid JSON there.
      if (depth + 1 > MAX_DEPTH) this.fail();
      return c === '{' ? this.object(depth + 1) : this.array(depth + 1);
    }
    if (c === '"') return { kind: 'string', value: this.string() };
    for (const token of ['true', 'false', 'null'] as const) {
      if (this.text.startsWith(token, this.at)) {
        this.at += token.length;
        return { kind: 'literal', token };
      }
    }
    return this.number();
  }

  private object(depth: number): Value {
    this.at++;
    const entries: [string, Value][] = [];
    const names = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.at] === '}') {
      this.at++;
      return { kind: 'object', entries };
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.at] !== '"') this.fail();
      const name = this.string();
      if (names.has(name)) {
        throw new PackageFingerprintError(
          'h5p.json names one key twice in one object.'
        );
      }
      names.add(name);
      this.skipWhitespace();
      if (this.text[this.at] !== ':') this.fail();
      this.at++;
      this.skipWhitespace();
      entries.push([name, this.value(depth)]);
      this.skipWhitespace();
      const next = this.text[this.at++];
      if (next === '}') return { kind: 'object', entries };
      if (next !== ',') this.fail();
    }
  }

  private array(depth: number): Value {
    this.at++;
    const items: Value[] = [];
    this.skipWhitespace();
    if (this.text[this.at] === ']') {
      this.at++;
      return { kind: 'array', items };
    }
    for (;;) {
      this.skipWhitespace();
      items.push(this.value(depth));
      this.skipWhitespace();
      const next = this.text[this.at++];
      if (next === ']') return { kind: 'array', items };
      if (next !== ',') this.fail();
    }
  }

  private number(): Value {
    const match = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
    match.lastIndex = this.at;
    const found = match.exec(this.text);
    if (!found || found[0] === '' || found[0] === '-') this.fail();
    this.at += found[0].length;
    return { kind: 'number', token: found[0] };
  }

  /** A string literal's value, with every escape resolved. */
  private string(): string {
    this.at++;
    let out = '';
    for (;;) {
      if (this.at >= this.text.length) this.fail();
      const c = this.text.charCodeAt(this.at++);
      if (c === 0x22) break;
      if (c < 0x20) this.fail();
      if (c !== 0x5c) {
        out += String.fromCharCode(c);
        continue;
      }
      const escape = this.text[this.at++];
      switch (escape) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          const hex = this.text.slice(this.at, this.at + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail();
          this.at += 4;
          out += String.fromCharCode(parseInt(hex, 16));
          break;
        }
        default:
          this.fail();
      }
    }
    // Raw surrogates cannot reach here from valid UTF-8, so a lone one came
    // from an escape — which the catalogue refuses (its GetString throws).
    if (loneSurrogate.test(out)) {
      throw new PackageFingerprintError(
        'h5p.json holds a string that is not valid Unicode (an unpaired ' +
          'surrogate escape).'
      );
    }
    return out;
  }
}

/**
 * `dd-MM-yy H:mm:ss`, as the catalogue's .NET pattern matches it: there `$`
 * also matches before a final line feed, so a date ending in one is accepted
 * there and must be here.
 */
const changeDatePattern =
  /^[0-9]{2}-[0-9]{2}-[0-9]{2} [0-9]{1,2}:[0-9]{2}:[0-9]{2}\n?$/;

/** The author of every export-only service entry. */
export const SERVICE_ENTRY_AUTHOR = 'Catalogue export';

/**
 * Whether a `changes` entry is the version stamp a catalogue export writes:
 * exactly the keys `date`, `author` and `log`, all strings, the author
 * `Catalogue export`, a `dd-MM-yy H:mm:ss` date and a log that is exactly one
 * `@version=<v>;`. Anything else — a fourth key, another author, a second
 * declaration — is the author's own entry and keeps its influence.
 */
function isServiceVersionEntry(entry: Value): boolean {
  if (entry.kind !== 'object' || entry.entries.length !== 3) return false;
  const fields = new Map(entry.entries);
  const text = (name: string) => {
    const value = fields.get(name);
    return value?.kind === 'string' ? value.value : undefined;
  };
  const log = text('log');
  const author = text('author');
  const date = text('date');
  if (log === undefined || author === undefined || date === undefined) {
    return false;
  }
  return (
    author === SERVICE_ENTRY_AUTHOR &&
    changeDatePattern.test(date) &&
    log.startsWith('@version=') &&
    log.endsWith(';') &&
    log.indexOf(';') === log.length - 1 &&
    log.indexOf('=') === '@version'.length &&
    log.indexOf('=', '@version='.length) < 0 &&
    log.length > '@version=;'.length
  );
}

/** Remove each version marker through its first semicolon in a single scan. */
function withoutVersionMarkers(log: string): string {
  const marker = '@version=';
  const parts: string[] = [];
  let offset = 0;
  for (;;) {
    const start = log.indexOf(marker, offset);
    if (start < 0) break;
    const end = log.indexOf(';', start + marker.length);
    if (end < 0) break;
    parts.push(log.slice(offset, start));
    offset = end + 1;
  }
  parts.push(log.slice(offset));
  return parts.join('');
}

function writeCanonical(
  value: Value,
  isRoot = false,
  changelogEntry = false
): string {
  switch (value.kind) {
    case 'object': {
      const sorted = [...value.entries].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      );
      const parts: string[] = [];
      for (const [name, member] of sorted) {
        let written: string;
        if (isRoot && name === 'changes' && member.kind === 'array') {
          const authored = member.items.filter(
            (item) => !isServiceVersionEntry(item)
          );
          if (authored.length === 0) continue;
          written = `[${authored.map((item) => writeCanonical(item, false, true)).join(',')}]`;
        } else if (
          changelogEntry &&
          name === 'log' &&
          member.kind === 'string'
        ) {
          written = JSON.stringify(withoutVersionMarkers(member.value));
        } else {
          written = writeCanonical(member);
        }
        parts.push(`${JSON.stringify(name)}:${written}`);
      }
      return `{${parts.join(',')}}`;
    }
    case 'array':
      return `[${value.items.map((item) => writeCanonical(item)).join(',')}]`;
    case 'string':
      // ES2019 well-formed JSON.stringify: \" \\ \b \t \n \f \r, other
      // controls as lower-case \u00xx, nothing else escaped — the catalogue's
      // writer reproduces exactly this.
      return JSON.stringify(value.value);
    case 'number':
    case 'literal':
      return value.token;
  }
}

/**
 * The canonical UTF-8 bytes of an `h5p.json` (see the module comment). A
 * leading UTF-8 byte order mark is not part of the document.
 */
export function canonicalH5pJson(bytes: Buffer): Buffer {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(start)
    );
  } catch {
    throw new PackageFingerprintError('h5p.json is not valid JSON.');
  }
  const root = new StrictJsonParser(text).parse();
  if (root.kind !== 'object') {
    throw new PackageFingerprintError('h5p.json is not a JSON object.');
  }
  return Buffer.from(writeCanonical(root, true), 'utf8');
}

const sha256Hex = (bytes: Buffer | string) =>
  crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * Collects the manifest lines of a package while it is read, then hashes them
 * into the fingerprint.
 */
export class FingerprintBuilder {
  private readonly lines = new Map<string, string>();

  /**
   * Whether an entry takes part: every file except `content/content.json`;
   * no directory entry (a name ending in `/`).
   */
  public static counts(name: string): boolean {
    return !name.endsWith('/') && name !== CONTENT_JSON_ENTRY;
  }

  public add(name: string, size: number, sha256: string): void {
    if (this.lines.has(name)) {
      throw new PackageFingerprintError(
        'The package names one file more than once.'
      );
    }
    this.lines.set(name, `${size}\t${sha256}`);
  }

  /** `h5p.json` by its canonical bytes: their size and hash. */
  public addH5pJson(bytes: Buffer): void {
    const canonical = canonicalH5pJson(bytes);
    this.add(H5P_JSON_ENTRY, canonical.length, sha256Hex(canonical));
  }

  public build(): string {
    // Sorted by UTF-16 code units (the default comparison of strings), the
    // catalogue's ordinal order.
    const names = [...this.lines.keys()].sort();
    const text = names
      .map((name) => `${name}\t${this.lines.get(name)}\n`)
      .join('');
    return `fp2:${sha256Hex(Buffer.from(text, 'utf8'))}`;
  }
}

/** The shape of a fingerprint of this policy version. */
export const fingerprintPattern = /^fp2:[0-9a-f]{64}$/;
