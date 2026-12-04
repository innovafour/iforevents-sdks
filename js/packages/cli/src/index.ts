import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { Readable } from "node:stream";

/** What the error api accepts at `POST /v1/errors/debug-files`. */
export type DebugFileKind = "sourcemap" | "symbols" | "dsym" | "elf" | "macho" | "proguard" | "dart_obfuscation_map";

export interface Credentials {
  /** API origin, `https://api.iforevents.com` by default. */
  baseUrl: string;
  projectKey: string;
  /** The project secret: CI only, never in an app. */
  projectSecret: string;
}

export interface UploadTarget {
  path: string;
  kind: DebugFileKind;
  /** For source maps: the minified file's URL path (`~/assets/app.js`). */
  name: string;
  release?: string;
  dist?: string;
}

export interface UploadResult {
  target: UploadTarget;
  ok: boolean;
  status: number;
  /** What the api indexed (debug ids, names), or its error. */
  detail: string;
}

/** Every `.map` under a directory, skipping `node_modules`. */
export async function findSourceMaps(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const p = join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && entry.name.endsWith(".map")) out.push(p);
    }
  };
  await walk(dir);
  return out.sort();
}

/**
 * The name a source map is stored under: the URL path of the file it maps,
 * `~/` meaning any origin. `dist/assets/app.js.map` uploaded from `dist`
 * with the prefix `~/` is `~/assets/app.js`.
 */
export function sourceMapName(root: string, file: string, urlPrefix = "~/"): string {
  const rel = relative(root, file).split(sep).join("/").replace(/\.map$/, "");
  const prefix = urlPrefix.endsWith("/") ? urlPrefix : `${urlPrefix}/`;
  return prefix + rel;
}

const ELF = [0x7f, 0x45, 0x4c, 0x46];
const MACHO = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
];
const ZIP = [0x50, 0x4b, 0x03, 0x04];

async function magic(path: string): Promise<number[]> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return [...buf.subarray(0, bytesRead)];
  } finally {
    await fh.close();
  }
}

const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * The kind of a debug file from its name and first bytes: Flutter
 * `.symbols`, `.so` and dSYM DWARF files are `symbols`, a zip is `dsym`,
 * `mapping.txt` is `proguard` and a Flutter obfuscation map (`.json`) is
 * `dart_obfuscation_map`. Null when the file is none of them.
 */
export async function detectKind(path: string): Promise<DebugFileKind | null> {
  const name = basename(path).toLowerCase();
  if (name.endsWith(".map")) return "sourcemap";
  if (name === "mapping.txt" || name.endsWith("-mapping.txt")) return "proguard";
  if (name.endsWith(".json")) return "dart_obfuscation_map";
  const m = await magic(path);
  if (same(m, ELF) || MACHO.some((x) => same(m, x))) return "symbols";
  if (same(m, ZIP)) return "dsym";
  return null;
}

/**
 * The debug files under the given paths: files as they are, directories
 * (a `.dSYM` bundle, Flutter's `--split-debug-info` folder, Android's
 * `merged_native_libs`) walked for ELF and Mach-O files.
 */
export async function collectDebugFiles(paths: string[], kind?: DebugFileKind): Promise<Array<{ path: string; kind: DebugFileKind }>> {
  const out: Array<{ path: string; kind: DebugFileKind }> = [];
  const visit = async (p: string, explicit: boolean): Promise<void> => {
    const s = await stat(p);
    if (s.isDirectory()) {
      for (const entry of await readdir(p)) {
        if (entry.startsWith(".") && !entry.endsWith(".dSYM")) continue;
        await visit(join(p, entry), false);
      }
      return;
    }
    if (!s.isFile() || s.size === 0) return;
    const detected = await detectKind(p);
    // Inside directories only real binaries count; a named file takes the kind it was given.
    if (explicit && kind) out.push({ path: p, kind });
    else if (explicit && detected) out.push({ path: p, kind: detected });
    else if (!explicit && detected === "symbols") out.push({ path: p, kind: kind ?? "symbols" });
  };
  for (const p of paths) await visit(p, true);
  return out;
}

/** Uploads one file as the raw request body, streamed. */
export async function uploadFile(creds: Credentials, target: UploadTarget, fetchImpl: typeof fetch = fetch): Promise<UploadResult> {
  const params = new URLSearchParams({ kind: target.kind, name: target.name });
  if (target.release) params.set("release", target.release);
  if (target.dist) params.set("dist", target.dist);
  const url = `${creds.baseUrl.replace(/\/+$/, "")}/v1/errors/debug-files?${params}`;
  const size = (await stat(target.path)).size;
  let last: UploadResult = { target, ok: false, status: 0, detail: "not sent" };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const body = Readable.toWeb(createReadStream(target.path)) as unknown as ReadableStream<Uint8Array>;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size), "X-Project-Key": creds.projectKey, "X-Project-Secret": creds.projectSecret },
        body,
        duplex: "half",
      } as RequestInit);
      const text = await res.text();
      last = { target, ok: res.ok, status: res.status, detail: describe(text) };
      if (res.ok || res.status < 500) return last;
    } catch (error) {
      last = { target, ok: false, status: 0, detail: error instanceof Error ? error.message : String(error) };
    }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return last;
}

function describe(text: string): string {
  try {
    const body = JSON.parse(text) as { files?: Array<{ debug_id?: string; name?: string; kind?: string }>; error?: string; message?: string };
    if (Array.isArray(body.files)) return body.files.map((f) => f.debug_id || f.name || f.kind || "file").join(", ") || "stored";
    return body.message ?? body.error ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

/** Runs uploads a few at a time. */
export async function uploadAll(creds: Credentials, targets: UploadTarget[], options: { concurrency?: number; fetch?: typeof fetch; onResult?: (r: UploadResult) => void } = {}): Promise<UploadResult[]> {
  const results: UploadResult[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const target = targets[next++]!;
      const result = await uploadFile(creds, target, options.fetch);
      results.push(result);
      options.onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, targets.length)) }, worker));
  return results;
}
