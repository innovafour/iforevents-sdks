#!/usr/bin/env node
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { collectDebugFiles, findSourceMaps, sourceMapName, uploadAll, type Credentials, type DebugFileKind, type UploadResult, type UploadTarget } from "./index";

const HELP = `iforevents: upload what makes error stack traces readable.

Usage:
  iforevents sourcemaps upload <dir> --release <release> [--dist <dist>] [--url-prefix ~/]
  iforevents debug-files upload <path>... [--kind <kind>] [--release <release>] [--dist <dist>]

  sourcemaps upload   every .map under <dir>, named after the file it maps:
                      dist/assets/app.js.map -> ~/assets/app.js. Use the release
                      your app reports (release option of the SDK).
  debug-files upload  Flutter --split-debug-info folders and .symbols files,
                      iOS .dSYM bundles (or a zip of them), Android .so files
                      with debug info, R8/ProGuard mapping.txt and Flutter
                      obfuscation maps (.json). Folders are searched for ELF and
                      Mach-O files. mapping.txt and obfuscation maps need --release.

Kinds: symbols, dsym, elf, macho, proguard, dart_obfuscation_map.

Credentials (CI secrets; the project secret never goes in an app):
  --project-key     or IFOREVENTS_PROJECT_KEY
  --project-secret  or IFOREVENTS_PROJECT_SECRET
  --url             or IFOREVENTS_URL (default https://api.iforevents.com)
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      release: { type: "string" },
      dist: { type: "string" },
      "url-prefix": { type: "string", default: "~/" },
      kind: { type: "string" },
      "project-key": { type: "string" },
      "project-secret": { type: "string" },
      url: { type: "string" },
      concurrency: { type: "string", default: "4" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, action, ...paths] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  if (action !== "upload" || !["sourcemaps", "debug-files"].includes(command)) {
    process.stderr.write(`unknown command: ${positionals.join(" ")}\n\n${HELP}`);
    return 2;
  }
  const creds: Credentials = {
    baseUrl: values.url ?? process.env.IFOREVENTS_URL ?? "https://api.iforevents.com",
    projectKey: values["project-key"] ?? process.env.IFOREVENTS_PROJECT_KEY ?? "",
    projectSecret: values["project-secret"] ?? process.env.IFOREVENTS_PROJECT_SECRET ?? "",
  };
  if (!creds.projectKey || !creds.projectSecret) {
    process.stderr.write("the project key and secret are required (IFOREVENTS_PROJECT_KEY, IFOREVENTS_PROJECT_SECRET)\n");
    return 2;
  }
  if (paths.length === 0) {
    process.stderr.write("nothing to upload: give a directory or files\n");
    return 2;
  }

  let targets: UploadTarget[] = [];
  if (command === "sourcemaps") {
    if (!values.release) {
      process.stderr.write("--release is required for source maps: use the release your app reports\n");
      return 2;
    }
    for (const dir of paths) {
      for (const file of await findSourceMaps(dir)) targets.push({ path: file, kind: "sourcemap", name: sourceMapName(dir, file, values["url-prefix"]), release: values.release, dist: values.dist });
    }
  } else {
    const kind = values.kind as DebugFileKind | undefined;
    const files = await collectDebugFiles(paths, kind);
    targets = files.map((f) => ({ path: f.path, kind: f.kind, name: basename(f.path), release: values.release, dist: values.dist }));
    const needsRelease = targets.filter((t) => (t.kind === "proguard" || t.kind === "dart_obfuscation_map") && !t.release);
    if (needsRelease.length > 0) {
      process.stderr.write(`--release is required for ${needsRelease.map((t) => basename(t.path)).join(", ")}\n`);
      return 2;
    }
  }
  if (targets.length === 0) {
    process.stderr.write("found nothing to upload\n");
    return 1;
  }
  const print = (r: UploadResult): void => {
    const line = `${r.ok ? "ok    " : "failed"} ${r.target.kind.padEnd(20)} ${r.target.kind === "sourcemap" ? r.target.name : r.target.path}  ${r.ok ? r.detail : `${r.status || ""} ${r.detail}`.trim()}\n`;
    (r.ok ? process.stdout : process.stderr).write(line);
  };
  const results = await uploadAll(creds, targets, { concurrency: Number(values.concurrency) || 4, onResult: print });
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`${results.length - failed} uploaded, ${failed} failed\n`);
  return failed > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
