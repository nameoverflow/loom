import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SH = path.join(ROOT, "site", "install.sh");
const ROOT_INSTALL_SH = path.join(ROOT, "install.sh");

function hostAssetName() {
  const osMap = { darwin: "darwin", linux: "linux" };
  const archMap = { arm64: "arm64", x64: "x86_64" };
  const os = osMap[process.platform];
  const arch = archMap[process.arch];
  assert(os && arch, `Unsupported test host: ${process.platform}/${process.arch}`);
  return `loom-${os}-${arch}`;
}

function runSh(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function startMockReleaseServer(files) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const key = (req.url || "/").replace(/^\/+/, "");
      if (Object.prototype.hasOwnProperty.call(files, key)) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(files[key]);
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(done);
        }),
      });
    });
  });
}

test("site/install.sh passes POSIX sh syntax check and matches root install.sh", () => {
  execFileSync("/bin/sh", ["-n", INSTALL_SH], { stdio: "pipe" });
  execFileSync("/bin/sh", ["-n", ROOT_INSTALL_SH], { stdio: "pipe" });
  assert.equal(readFileSync(ROOT_INSTALL_SH, "utf8"), readFileSync(INSTALL_SH, "utf8"));
});

test("install.sh --dry-run prints resolved target without touching disk", async (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "loom-install-dry-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const binDir = path.join(work, "custom-bin");
  const res = await runSh([ROOT_INSTALL_SH, "--dry-run", "--dir", binDir, "--version", "v0.1.0"], {
    PATH: "/usr/bin:/bin",
    HOME: work,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry run/);
  assert.match(res.stdout, new RegExp(hostAssetName()));
  assert.match(res.stdout, /SHA256SUMS/);
  assert.match(res.stdout, /v0\.1\.0/);
  assert.equal(existsSync(binDir), false);
});

test("site/install.sh downloads, verifies SHA256SUMS, installs binary, and prints PATH / next steps", async (t) => {
  const asset = hostAssetName();
  const payload = Buffer.from("#!/bin/sh\necho 'loom mock ok'\n", "utf8");
  const digest = createHash("sha256").update(payload).digest("hex");
  const sums = `${digest}  ${asset}\n${"0".repeat(64)}  loom-other-arch\n`;

  const srv = await startMockReleaseServer({ [asset]: payload, SHA256SUMS: sums });
  const work = mkdtempSync(path.join(tmpdir(), "loom-install-test-"));
  t.after(async () => {
    await srv.close();
    rmSync(work, { recursive: true, force: true });
  });

  // 1. Install into a directory NOT in PATH (with trailing slash) -> prints PATH hint
  const binDir = path.join(work, "custom-bin");
  const res1 = await runSh([INSTALL_SH], {
    PATH: "/usr/bin:/bin",
    HOME: work,
    SHELL: "/bin/zsh",
    LOOM_INSTALL_DIR: `${binDir}/`,
    LOOM_RELEASE_BASE_URL: srv.url,
  });
  assert.equal(res1.status, 0, res1.stderr);
  const installed = path.join(binDir, "loom");
  assert.equal(existsSync(installed), true);
  assert.equal(execFileSync(installed, [], { encoding: "utf8" }).trim(), "loom mock ok");
  assert.match(res1.stdout, /Verified SHA-256 checksum/);
  assert.match(res1.stdout, /Add .*custom-bin to your PATH/);
  assert.match(res1.stdout, /loom serve/);
  assert.match(res1.stdout, /loom pair/);

  // 2. Install when LOOM_INSTALL_DIR is ALREADY in PATH -> omits PATH hint
  const res2 = await runSh([INSTALL_SH], {
    PATH: `${binDir}:/usr/bin:/bin`,
    HOME: work,
    SHELL: "/bin/zsh",
    LOOM_INSTALL_DIR: binDir,
    LOOM_RELEASE_BASE_URL: srv.url,
  });
  assert.equal(res2.status, 0, res2.stderr);
  assert.doesNotMatch(res2.stdout, /to your PATH/);
});

test("site/install.sh rejects tampered binary or missing checksum entry without installing", async (t) => {
  const asset = hostAssetName();
  const payload = Buffer.from("#!/bin/sh\necho tampered\n", "utf8");
  const wrongSums = `${"a".repeat(64)}  ${asset}\n`;
  const missingSums = `${"b".repeat(64)}  loom-other-arch\n`;

  const badHashSrv = await startMockReleaseServer({ [asset]: payload, SHA256SUMS: wrongSums });
  const missingSrv = await startMockReleaseServer({ [asset]: payload, SHA256SUMS: missingSums });
  const work = mkdtempSync(path.join(tmpdir(), "loom-install-bad-"));
  t.after(async () => {
    await badHashSrv.close();
    await missingSrv.close();
    rmSync(work, { recursive: true, force: true });
  });

  const targetDir = path.join(work, "bin");
  const resBad = await runSh([INSTALL_SH], {
    PATH: "/usr/bin:/bin",
    HOME: work,
    LOOM_INSTALL_DIR: targetDir,
    LOOM_RELEASE_BASE_URL: badHashSrv.url,
  });
  assert.notEqual(resBad.status, 0);
  assert.match(resBad.stderr, /SHA-256 verification failed/);
  assert.equal(existsSync(path.join(targetDir, "loom")), false);

  const resMissing = await runSh([INSTALL_SH], {
    PATH: "/usr/bin:/bin",
    HOME: work,
    LOOM_INSTALL_DIR: targetDir,
    LOOM_RELEASE_BASE_URL: missingSrv.url,
  });
  assert.notEqual(resMissing.status, 0);
  assert.match(resMissing.stderr, /no checksum entry/);
  assert.equal(existsSync(path.join(targetDir, "loom")), false);
});

test("cf-site worker serves /install.sh as plain text with no-cache", async () => {
  const mod = await import(new URL("../cf-site/worker.js", import.meta.url));
  const worker = mod.default;
  const fakeEnv = {
    ASSETS: {
      async fetch() {
        return new Response("#!/bin/sh\n", {
          status: 200,
          headers: { "Content-Type": "application/x-sh" },
        });
      },
    },
  };
  const res = await worker.fetch(new Request("https://loomd.dev/install.sh"), fakeEnv);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(res.headers.get("Cache-Control"), "no-cache, no-transform");
});

test("ui/web/index.html preserves #nodes onboarding steps and strict selector invariants", () => {
  const html = readFileSync(path.join(ROOT, "ui", "web", "index.html"), "utf8");
  const dialogMatch = html.match(/<dialog id="nodes"[\s\S]*?<\/dialog>/);
  assert(dialogMatch, "Expected #nodes dialog");
  const dialogHtml = dialogMatch[0];

  // Step 1 install command & copy button
  assert(dialogHtml.includes("curl -fsSL https://loomd.dev/install.sh | sh &amp;&amp; loom serve"));
  assert(dialogHtml.includes("data-copy-install"));
  // Step 2 pairing & collapsed local direct connect
  assert(dialogHtml.includes("data-scan"));
  assert(dialogHtml.includes("data-pair"));
  assert(dialogHtml.includes("data-legacy"));
  // Strict Playwright selector invariants used by shell_direct_spec.mjs
  assert.equal((dialogHtml.match(/<summary\b/g) || []).length, 1, "Expected exactly one <summary> inside #nodes");
  const formMatch = dialogHtml.match(/<form\b[\s\S]*?<\/form>/);
  assert(formMatch, "Expected <form> inside #nodes");
  assert.equal((formMatch[0].match(/<button\b/g) || []).length, 1, "Expected exactly one <button> inside #nodes form");
});
