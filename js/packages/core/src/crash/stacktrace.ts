/** One frame of a stack trace, in the shape of the error api (Sentry's frame). */
export interface StackFrame {
  function?: string;
  module?: string;
  filename?: string;
  abs_path?: string;
  lineno?: number;
  colno?: number;
  /** false for library and runtime code; left out when the api should decide. */
  in_app?: boolean;
}

/** Frames kept per exception, counted from the one that threw. */
export const MAX_FRAMES = 100;

const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/;

/**
 * Parses `error.stack` of V8 (Chrome, Edge, Node, Deno, Bun), SpiderMonkey
 * (Firefox) and JavaScriptCore (Safari) into frames, oldest first as the
 * api expects. Lines that are not frames (the message, `    ...`) are
 * skipped.
 */
export function parseStack(stack: string | undefined | null): StackFrame[] {
  if (!stack || typeof stack !== "string") return [];
  const frames: StackFrame[] = [];
  for (const raw of stack.split("\n")) {
    const frame = parseLine(raw);
    if (frame) frames.push(frame);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.reverse();
}

function parseLine(raw: string): StackFrame | null {
  const line = raw.trim();
  if (!line) return null;
  if (line.startsWith("at ")) return parseV8(line.slice(3).trim());
  // SpiderMonkey and JavaScriptCore: `fn@url:line:col`, `@url:line:col`,
  // `fn@[native code]`. A line with spaces and no @ is the message.
  const at = line.indexOf("@");
  if (at < 0) {
    // JavaScriptCore prints frames without a function as a bare url.
    return /^(?:https?|file|blob|webpack|app|capacitor|ionic):\/\//.test(line) ? location(line, undefined) : null;
  }
  const fn = line.slice(0, at);
  return location(line.slice(at + 1), cleanGeckoFunction(fn));
}

function parseV8(rest: string): StackFrame | null {
  let fn: string | undefined;
  let loc = rest;
  if (rest.endsWith(")")) {
    const open = openingParen(rest);
    if (open > 0) {
      fn = rest.slice(0, open).trim();
      loc = rest.slice(open + 1, -1);
    }
  }
  // eval frames: `eval at fn (url:1:2), <anonymous>:3:4` -> the url of the caller.
  const evalAt = loc.match(/^eval at [^(]*\((.*?)\)/);
  if (evalAt?.[1]) loc = evalAt[1];
  if (fn) fn = fn.replace(/^async /, "").replace(/^new /, "new ").trim();
  if (fn === "<anonymous>") fn = undefined;
  return location(loc, fn);
}

/** The parenthesis that opens the location: the last top-level `(`. */
function openingParen(s: string): number {
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    if (c === ")") depth++;
    else if (c === "(") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function cleanGeckoFunction(fn: string): string | undefined {
  // `fn/<`, `outer/inner<` and `fn*` are anonymous closures and generators.
  const cleaned = fn.replace(/\/<+$/, "").replace(/<+$/, "").replace(/\*$/, "").trim();
  return cleaned || undefined;
}

function location(loc: string, fn: string | undefined): StackFrame {
  const frame: StackFrame = {};
  if (fn) frame.function = fn;
  const m = loc.match(LOCATION);
  const path = m ? m[1]! : loc;
  if (m) {
    frame.lineno = Number(m[2]);
    if (m[3]) frame.colno = Number(m[3]);
  }
  if (path) {
    frame.abs_path = path;
    frame.filename = filenameOf(path);
  }
  if (!isInApp(path)) frame.in_app = false;
  return frame;
}

/** The path of a url (`https://shop.example/assets/app.js` -> `/assets/app.js`), or the path as it is. */
export function filenameOf(path: string): string {
  const m = path.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/[^?#]*)/i);
  if (m?.[1] && !path.startsWith("file:")) return m[1];
  if (path.startsWith("file://")) return path.slice(7);
  return path;
}

/** Library and runtime code; everything else is left for the api to decide. */
export function isInApp(path: string): boolean {
  if (!path) return false;
  return !(
    path.includes("/node_modules/") ||
    path.startsWith("node:") ||
    path.startsWith("internal/") ||
    path === "native" ||
    path === "[native code]" ||
    path === "<anonymous>" ||
    path.startsWith("chrome-extension://") ||
    path.startsWith("moz-extension://") ||
    path.startsWith("safari-extension://") ||
    path.startsWith("safari-web-extension://")
  );
}
