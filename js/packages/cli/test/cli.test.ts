import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collectDebugFiles, detectKind, findSourceMaps, sourceMapName, uploadAll } from "../src/index";

interface Hit {
  query: Record<string, string>;
  key: string;
  secret: string;
  body: string;
}
const hits: Hit[] = [];
let server: Server;
let baseUrl = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "", "http://x");
      hits.push({ query: Object.fromEntries(url.searchParams), key: String(req.headers["x-project-key"]), secret: String(req.headers["x-project-secret"]), body: Buffer.concat(chunks).toString("latin1") });
      if (req.headers["x-project-secret"] !== "sk_test") {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "invalid project credentials" }));
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ files: [{ kind: url.searchParams.get("kind"), name: url.searchParams.get("name"), debug_id: "abc" }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  hits.length = 0;
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "iforevents-cli-"));
  await mkdir(join(root, "dist/assets"), { recursive: true });
  await mkdir(join(root, "dist/node_modules/x"), { recursive: true });
  await writeFile(join(root, "dist/assets/app.min.js"), "x");
  await writeFile(join(root, "dist/assets/app.min.js.map"), '{"version":3}');
  await writeFile(join(root, "dist/chunk.js.map"), '{"version":3,"file":"chunk.js"}');
  await writeFile(join(root, "dist/node_modules/x/ignored.js.map"), "{}");
  await mkdir(join(root, "symbols"), { recursive: true });
  await writeFile(join(root, "symbols/app.android-arm64.symbols"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
  await writeFile(join(root, "symbols/README.txt"), "not a binary");
  await mkdir(join(root, "Runner.app.dSYM/Contents/Resources/DWARF"), { recursive: true });
  await writeFile(join(root, "Runner.app.dSYM/Contents/Resources/DWARF/Runner"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0]));
  await writeFile(join(root, "Runner.app.dSYM/Contents/Info.plist"), "<plist/>");
  await writeFile(join(root, "mapping.txt"), "com.shop.Cart -> a:\n");
  await writeFile(join(root, "app.obfuscation.json"), '["Cart","a"]');
  return root;
}

describe("@iforevents/cli", () => {
  it("finds source maps and names them after the file they map", async () => {
    const root = await fixture();
    const maps = await findSourceMaps(join(root, "dist"));
    expect(maps.map((m) => sourceMapName(join(root, "dist"), m))).toEqual(["~/assets/app.min.js", "~/chunk.js"]);
    expect(sourceMapName("/b/dist", "/b/dist/a.js.map", "https://cdn.shop.example/static")).toBe("https://cdn.shop.example/static/a.js");
  });

  it("detects debug files by name and by their first bytes, inside folders and bundles", async () => {
    const root = await fixture();
    expect(await detectKind(join(root, "mapping.txt"))).toBe("proguard");
    expect(await detectKind(join(root, "app.obfuscation.json"))).toBe("dart_obfuscation_map");
    expect(await detectKind(join(root, "symbols/README.txt"))).toBeNull();
    const files = await collectDebugFiles([join(root, "symbols"), join(root, "Runner.app.dSYM"), join(root, "mapping.txt")]);
    expect(files.map((f) => [f.path.slice(root.length + 1), f.kind])).toEqual([
      ["symbols/app.android-arm64.symbols", "symbols"],
      ["Runner.app.dSYM/Contents/Resources/DWARF/Runner", "symbols"],
      ["mapping.txt", "proguard"],
    ]);
  });

  it("streams each file as the raw body with the key, secret and release", async () => {
    const root = await fixture();
    const results = await uploadAll({ baseUrl, projectKey: "pk_test", projectSecret: "sk_test" }, [
      { path: join(root, "dist/assets/app.min.js.map"), kind: "sourcemap", name: "~/assets/app.min.js", release: "shop@2.0.0", dist: "web" },
      { path: join(root, "symbols/app.android-arm64.symbols"), kind: "symbols", name: "app.android-arm64.symbols" },
    ]);
    expect(results.every((r) => r.ok && r.status === 201)).toBe(true);
    const map = hits.find((h) => h.query.kind === "sourcemap")!;
    expect(map).toEqual({ query: { kind: "sourcemap", name: "~/assets/app.min.js", release: "shop@2.0.0", dist: "web" }, key: "pk_test", secret: "sk_test", body: '{"version":3}' });
    expect(hits.find((h) => h.query.kind === "symbols")!.body.slice(0, 4)).toBe("\x7fELF");
  });

  it("reports refusals without retrying them", async () => {
    const root = await fixture();
    const [r] = await uploadAll({ baseUrl, projectKey: "pk_test", projectSecret: "wrong" }, [{ path: join(root, "mapping.txt"), kind: "proguard", name: "mapping.txt", release: "1.0.0" }]);
    expect(r).toMatchObject({ ok: false, status: 401, detail: "invalid project credentials" });
    expect(hits).toHaveLength(1);
  });

  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  it.skipIf(!existsSync(cli))("runs as a command for CI", async () => {
    const root = await fixture();
    const run = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, IFOREVENTS_URL: baseUrl, IFOREVENTS_PROJECT_KEY: "pk_test", IFOREVENTS_PROJECT_SECRET: "sk_test", ...env } });
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.stderr.on("data", (d: Buffer) => (err += d.toString()));
        child.on("exit", (code) => resolve({ code, out, err }));
      });
    const maps = await run(["sourcemaps", "upload", join(root, "dist"), "--release", "shop@2.0.0"]);
    expect(maps.code).toBe(0);
    expect(maps.out).toContain("2 uploaded, 0 failed");
    const missing = await run(["sourcemaps", "upload", join(root, "dist")]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("--release is required");
    const debug = await run(["debug-files", "upload", join(root, "symbols"), join(root, "mapping.txt"), "--release", "2.0.0+45"]);
    expect(debug.code).toBe(0);
    expect(debug.out).toContain("2 uploaded, 0 failed");
    const bad = await run(["debug-files", "upload", join(root, "symbols")], { IFOREVENTS_PROJECT_SECRET: "wrong" });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("invalid project credentials");
  });
});
