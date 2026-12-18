#!/usr/bin/env node
// [INPUT]: Compiled godwit-maild binary (--bin) and Sqlitecore shared library (--sqlite).
// [OUTPUT]: Exit 0 after verifying stdin init, ready-line, /health, 401 auth gate, /rpc, and stdin-EOF exit.
// [POS]: Black-box runtime smoke test executed locally and in CI after build-sidecar.mjs.
// [PROTOCOL]: Update this header and scripts/CLAUDE.md if the sidecar ready-line or auth contract changes.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

function defaultBin() {
  if (process.platform === "win32") {
    return ".upstream/diehao/src-tauri/binaries/godwit-maild-x86_64-pc-windows-msvc.exe";
  }
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "darwin") {
    return `.upstream/diehao/src-tauri/binaries/godwit-maild-${arch}-apple-darwin`;
  }
  return `.upstream/diehao/src-tauri/binaries/godwit-maild-${arch}-unknown-linux-gnu`;
}

function defaultSqlite() {
  if (process.platform === "win32") return ".upstream/diehao/src-tauri/resources/native/Sqlitecore.dll";
  if (process.platform === "darwin") return ".upstream/diehao/src-tauri/resources/native/libSqlitecore.dylib";
  return ".upstream/diehao/src-tauri/resources/native/libSqlitecore.so";
}

const bin = resolve(REPO_ROOT, flag("--bin") ?? defaultBin());
const sqlite = resolve(REPO_ROOT, flag("--sqlite") ?? defaultSqlite());
if (!existsSync(bin)) throw new Error(`Sidecar binary missing: ${bin}`);
if (!existsSync(sqlite)) throw new Error(`Sqlitecore library missing: ${sqlite}`);

const dataDir = mkdtempSync(join(tmpdir(), "dm-smoke-"));
const token = randomBytes(24).toString("hex");
let stderr = "";
let readyHandled = false;

const child = spawn(bin, ["--profile", "smoke", "--data-dir", dataDir, "--lang", "zh-CN"], {
  env: { ...process.env, MYGO_NATIVE_SQLITECORE: sqlite },
  stdio: ["pipe", "pipe", "pipe"],
});

const timeout = setTimeout(() => {
  child.kill("SIGKILL");
  rmSync(dataDir, { recursive: true, force: true });
  console.error("[smoke] timed out waiting for sidecar", stderr);
  process.exit(1);
}, 15000);

child.stderr.on("data", (d) => {
  stderr += d.toString();
});
child.stdin.write(`${JSON.stringify({ token, proxyMode: "direct", proxyUrl: "" })}\n`);

let buf = "";
child.stdout.on("data", async (chunk) => {
  if (readyHandled) return;
  buf += chunk.toString();
  const nl = buf.indexOf("\n");
  if (nl < 0) return;
  readyHandled = true;
  try {
    const ready = JSON.parse(buf.slice(0, nl));
    if (!ready.port || ready.profile !== "smoke") {
      throw new Error(`Unexpected ready line: ${buf.slice(0, nl)}`);
    }
    const base = `http://127.0.0.1:${ready.port}`;
    const health = await fetch(`${base}/health`).then((r) => r.json());
    if (!health.ok) throw new Error(`Health failed: ${JSON.stringify(health)}`);

    const unauth = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "ListAccounts", params: [] }),
    });
    if (unauth.status !== 401) throw new Error(`Expected 401, got ${unauth.status}`);

    const rpc = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ method: "ListProviders", params: [] }),
    }).then((r) => r.json());
    if (!rpc.ok || !Array.isArray(rpc.result) || rpc.result.length < 5) {
      throw new Error(`ListProviders failed: ${JSON.stringify(rpc)}`);
    }

    const t0 = Date.now();
    child.stdin.end();
    await new Promise((resolveExit, rejectExit) => {
      child.once("exit", (code) => {
        const ms = Date.now() - t0;
        if (code !== 0) {
          rejectExit(new Error(`Expected exit code 0 after stdin EOF, got ${code}: ${stderr}`));
          return;
        }
        console.log(
          `[smoke] OK (port=${ready.port}, version=${ready.version}, providers=${rpc.result.length}, exitMs=${ms})`
        );
        resolveExit();
      });
    });
    clearTimeout(timeout);
    rmSync(dataDir, { recursive: true, force: true });
  } catch (err) {
    clearTimeout(timeout);
    child.kill("SIGKILL");
    rmSync(dataDir, { recursive: true, force: true });
    console.error("[smoke] FAILED:", err, stderr);
    process.exit(1);
  }
});

child.once("exit", (code) => {
  if (!readyHandled) {
    clearTimeout(timeout);
    rmSync(dataDir, { recursive: true, force: true });
    console.error(`[smoke] exited before ready (code=${code}): ${stderr}`);
    process.exit(1);
  }
});
