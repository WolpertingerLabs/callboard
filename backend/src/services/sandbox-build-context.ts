/**
 * Docker build contexts as a tar stream, for `docker build -`: built from
 * bytes this process holds (or reads once, through an open descriptor), never
 * from a directory Docker reads by path later. A directory can be rewritten
 * between the moment its files were checked and the moment Docker reads them;
 * a stream cannot.
 *
 * Imported by sandbox-image.ts and sandbox-profiles.ts, so (like them) node
 * builtins only: `bin/callboard.js` loads it for `callboard sandbox build`.
 *
 * The archive is POSIX ustar, deterministic (mtime 0, uid and gid 0, a fixed
 * mode per entry), so the same bytes make the same context and the build cache
 * still works. Entry names are checked ({@link tarNameProblem}): relative,
 * no `.` or `..` segment, no NUL or other control character, within ustar's
 * limits, no duplicate. Names are generated, never taken from a recipe as
 * they are, but a recipe-derived name must still never escape the context.
 */
import { Readable } from "node:stream";

/** An entry whose bytes are in memory. */
export interface TarBytes {
  name: string;
  data: Buffer | string;
  /** Default 0o644. */
  mode?: number;
}
/**
 * An entry streamed from elsewhere: exactly `size` bytes from `body`. More or
 * fewer fails the archive (and so the build). A `body` that throws fails it
 * too, before the entry is complete.
 */
export interface TarStreamed {
  name: string;
  size: number;
  body: AsyncIterable<Buffer>;
  mode?: number;
}
export type TarEntry = TarBytes | TarStreamed;

/** ustar's size field: 11 octal digits. */
export const TAR_MAX_ENTRY_SIZE = 0o77777777777;
const BLOCK = 512;
const NAME_MAX = 100;
const PREFIX_MAX = 155;

/** Why `name` may not be an entry's name, or undefined. */
export function tarNameProblem(name: string): string | undefined {
  if (typeof name !== "string" || !name) return "is empty";
  // eslint-disable-next-line no-control-regex -- refusing control characters (NUL among them) is the point
  if (/[\u0000-\u001f\u007f]/.test(name)) return "contains a control character";
  if (name.includes("\\")) return "contains a backslash";
  if (name.startsWith("/")) return "is absolute";
  const segments = name.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return "has an empty, . or .. segment";
  if (!split(name)) return `is longer than ustar allows (${NAME_MAX} bytes, or a ${PREFIX_MAX}-byte directory prefix and a ${NAME_MAX}-byte name)`;
  return undefined;
}

/** ustar's name and prefix fields for `name`, or undefined if it does not fit. */
function split(name: string): { name: string; prefix: string } | undefined {
  if (Buffer.byteLength(name) <= NAME_MAX) return { name, prefix: "" };
  for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) {
    const prefix = name.slice(0, at);
    const rest = name.slice(at + 1);
    if (Buffer.byteLength(prefix) <= PREFIX_MAX && Buffer.byteLength(rest) <= NAME_MAX) return { name: rest, prefix };
  }
  return undefined;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

/** One ustar header block. */
export function tarHeader(name: string, size: number, mode: number, type: "file" | "dir"): Buffer {
  const fields = split(name);
  if (!fields) throw new Error(`Invalid build context entry name ${JSON.stringify(name)}`);
  if (!Number.isSafeInteger(size) || size < 0 || size > TAR_MAX_ENTRY_SIZE) throw new Error(`Build context entry ${name} is too large for ustar`);
  const header = Buffer.alloc(BLOCK);
  header.write(fields.name, 0, NAME_MAX, "utf8");
  header.write(octal(mode & 0o7777, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write(type === "dir" ? "5" : "0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(fields.prefix, 345, PREFIX_MAX, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/**
 * Check a whole context's names before any of it is written: each one
 * ({@link tarNameProblem}), no duplicate, and no entry inside another entry's
 * file. Returns the directories to emit before each entry, in order.
 */
function plan(entries: readonly TarEntry[]): string[][] {
  const files = new Set<string>();
  for (const entry of entries) {
    const problem = tarNameProblem(entry.name);
    if (problem) throw new Error(`Invalid build context entry name ${JSON.stringify(entry.name)}: it ${problem}`);
    if (files.has(entry.name)) throw new Error(`Duplicate build context entry ${entry.name}`);
    files.add(entry.name);
  }
  const dirs = new Set<string>();
  return entries.map((entry) => {
    const segments = entry.name.split("/");
    const parents: string[] = [];
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      if (files.has(dir)) throw new Error(`Build context entry ${entry.name} is inside the file ${dir}`);
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      parents.push(dir);
    }
    return parents;
  });
}

/**
 * The archive of `entries`, in order, each parent directory first (once).
 * Every name is checked before the first byte is produced (a bad name, a
 * duplicate, or a file where a directory is needed fails it with nothing
 * written); a streamed entry's size and body are checked as it is written.
 */
export async function* tarChunks(entries: readonly TarEntry[]): AsyncGenerator<Buffer> {
  const parents = plan(entries);
  for (const [i, entry] of entries.entries()) {
    for (const dir of parents[i]!) yield tarHeader(split(`${dir}/`) ? `${dir}/` : dir, 0, 0o755, "dir");
    const mode = entry.mode ?? 0o644;
    if ("data" in entry) {
      const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
      yield tarHeader(entry.name, data.length, mode, "file");
      if (data.length) yield data;
      const pad = padding(data.length);
      if (pad.length) yield pad;
      continue;
    }
    yield tarHeader(entry.name, entry.size, mode, "file");
    let sent = 0;
    for await (const chunk of entry.body) {
      sent += chunk.length;
      if (sent > entry.size) throw new Error(`Build context entry ${entry.name} is longer than its ${entry.size} bytes`);
      if (chunk.length) yield chunk;
    }
    if (sent !== entry.size) throw new Error(`Build context entry ${entry.name} is shorter than its ${entry.size} bytes`);
    const pad = padding(entry.size);
    if (pad.length) yield pad;
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** {@link tarChunks} as a stream: `runDockerBuild`'s `input`. It errors, unfinished, if the archive fails. */
export function tarStream(entries: readonly TarEntry[]): Readable {
  return Readable.from(tarChunks(entries), { objectMode: false });
}

/** In-memory entries for a compiled context (path → content), in a fixed order, each 0644 (the Dockerfiles run every script through `/bin/sh`). */
export function contextEntries(files: Readonly<Record<string, string>>): TarBytes[] {
  return Object.keys(files)
    .sort()
    .map((path) => ({ name: path, data: files[path]! }));
}
