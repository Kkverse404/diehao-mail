#!/usr/bin/env node
// [INPUT]: sidecar/ Go module, a local godwit checkout (--godwit-dir), and target triples (--targets, --out-dir).
// [OUTPUT]: Compiled godwit-maild-<triple>[.exe] sidecar binaries (plus optional macOS universal lipo binary).
// [POS]: Build script invoked locally and by CI to embed Godwit's core engine without modifying upstream godwit.
// [PROTOCOL]: Update this header and scripts/CLAUDE.md when target mappings or go.work synthesis rules change.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SIDECAR_DIR = resolve(REPO_ROOT, "sidecar");
const UPSTREAM_FILE = resolve(REPO_ROOT, "upstream.json");

const TARGET_SPECS = {
  "x86_64-pc-windows-msvc": { goos: "windows", goarch: "amd64", ext: ".exe" },
  "aarch64-pc-windows-msvc": { goos: "windows", goarch: "arm64", ext: ".exe" },
  "aarch64-apple-darwin": { goos: "darwin", goarch: "arm64", ext: "" },
  "x86_64-apple-darwin": { goos: "darwin", goarch: "amd64", ext: "" },
  "x86_64-unknown-linux-gnu": { goos: "linux", goarch: "amd64", ext: "" },
};

function defaultHostTarget() {
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return "x86_64-unknown-linux-gnu";
  }
  throw new Error(`Unsupported host platform ${process.platform}/${process.arch}; pass --targets`);
}

function parseGodwitGoMod(godwitDir) {
  const modPath = resolve(godwitDir, "go.mod");
  if (!existsSync(modPath)) {
    throw new Error(`godwit go.mod not found at ${modPath}`);
  }
  const text = readFileSync(modPath, "utf8");
  const goMatch = text.match(/^go\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/m);
  if (!goMatch) {
    throw new Error(`Could not determine Go version from ${modPath}`);
  }
  const replaces = [];
  let inBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    const pushReplace = (entry) => {
      const m = entry.match(/^(\S+(?:\s+\S+)?)\s*=>\s*(\S+)$/);
      if (m && (m[2].startsWith("./") || m[2].startsWith("../"))) {
        const abs = resolve(godwitDir, m[2]).replaceAll("\\", "/");
        replaces.push(`${m[1]} => "${abs}"`);
        return;
      }
      replaces.push(entry);
    };
    if (line === "replace (") {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (line === ")") {
        inBlock = false;
      } else {
        pushReplace(line);
      }
      continue;
    }
    if (line.startsWith("replace ")) {
      pushReplace(line.slice("replace ".length).trim());
    }
  }
  return { goVersion: goMatch[1], replaces };
}

function writeTempGoWork(godwitDir, goVersion, replaces) {
  const workDir = resolve(REPO_ROOT, ".work");
  mkdirSync(workDir, { recursive: true });
  const workFile = resolve(workDir, "sidecar.go.work");
  const toUse = (p) => {
    const rel = relative(workDir, p).replaceAll("\\", "/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  };
  const lines = [
    `go ${goVersion}`,
    "",
    "use (",
    `\t"${toUse(SIDECAR_DIR)}"`,
    `\t"${toUse(godwitDir)}"`,
    ")",
  ];
  if (replaces.length > 0) {
    lines.push("", "replace (");
    for (const r of replaces) {
      lines.push(`\t${r}`);
    }
    lines.push(")");
  }
  lines.push("");
  writeFileSync(workFile, lines.join("\n"), "utf8");
  return workFile;
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function readSqlitecoreManifest(godwitDir) {
  const mygoDir = execFileSync("go", ["list", "-m", "-f", "{{.Dir}}", "github.com/egoist/mygo"], {
    cwd: godwitDir,
    encoding: "utf8",
  }).trim();
  const manifestPath = resolve(mygoDir, "plugins/sqlite/internal/sqlitecore/mygo-plugin.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Sqlitecore plugin manifest not found at ${manifestPath}`);
  }
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  const lib = (parsed.libraries ?? []).find((entry) => entry.name === "Sqlitecore");
  if (!lib || !lib.files) {
    throw new Error(`Sqlitecore entry missing from ${manifestPath}`);
  }
  return lib.files;
}

async function fetchVerifiedSqlitecore(files, goos, goarch, destPath) {
  const key = `${goos}-${goarch}`;
  const entry = files[key];
  if (!entry || !entry.url || !entry.sha256) {
    throw new Error(`No Sqlitecore artifact entry for ${key}`);
  }
  if (existsSync(destPath)) {
    const existing = readFileSync(destPath);
    if (sha256Hex(existing) === entry.sha256) {
      console.log(`[sqlitecore] ${key} already verified at ${destPath}`);
      return entry.name;
    }
  }
  console.log(`[sqlitecore] downloading ${key} from ${entry.url}`);
  const resp = await fetch(entry.url, { headers: { "User-Agent": "diehao-mail-build" } });
  if (!resp.ok) {
    throw new Error(`Failed downloading Sqlitecore (${key}): ${resp.status} ${resp.statusText}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const actual = sha256Hex(buf);
  if (actual !== entry.sha256) {
    throw new Error(`Sqlitecore SHA-256 mismatch for ${key}: expected ${entry.sha256}, got ${actual}`);
  }
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, buf);
  return entry.name;
}

function ensureGodwitGenerated(godwitDir) {
  const catalog = resolve(godwitDir, "internal/i18n/catalog_gen.go");
  if (existsSync(catalog)) return;
  console.log("[sidecar] godwit catalog_gen.go missing; checking web dependencies and running mygo generate");
  const webNodeModules = resolve(godwitDir, "web/node_modules");
  if (!existsSync(webNodeModules)) {
    execFileSync("bun", ["install", "--frozen-lockfile"], {
      cwd: resolve(godwitDir, "web"),
      stdio: "inherit",
    });
  }
  execFileSync("go", ["tool", "mygo", "generate"], {
    cwd: godwitDir,
    stdio: "inherit",
  });
  if (!existsSync(catalog)) {
    throw new Error(`Expected ${catalog} after running go tool mygo generate`);
  }
}

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const manifest = JSON.parse(readFileSync(UPSTREAM_FILE, "utf8"));
const version = flag("--version") ?? `${manifest.overlayVersion}+godwit-${manifest.godwit.ref}`;
if (!version || /[\s"'`]/.test(version)) {
  throw new Error(`Invalid version string "${version}" (must be non-empty without whitespace or quotes)`);
}
const godwitDir = resolve(
  REPO_ROOT,
  flag("--godwit-dir") ??
    (existsSync(resolve(REPO_ROOT, ".upstream/godwit/go.mod"))
      ? ".upstream/godwit"
      : "../mail")
);
const outDir = resolve(REPO_ROOT, flag("--out-dir") ?? "sidecar/bin");
const resourcesDir = flag("--resources-dir") ? resolve(REPO_ROOT, flag("--resources-dir")) : null;
const rawTargets = flag("--targets") ?? defaultHostTarget();
const targets = rawTargets
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

for (const t of targets) {
  if (!TARGET_SPECS[t]) {
    throw new Error(`Unknown target triple "${t}". Supported: ${Object.keys(TARGET_SPECS).join(", ")}`);
  }
}

ensureGodwitGenerated(godwitDir);
const { goVersion, replaces } = parseGodwitGoMod(godwitDir);
const workFile = writeTempGoWork(godwitDir, goVersion, replaces);
mkdirSync(outDir, { recursive: true });

try {
  for (const target of targets) {
    const spec = TARGET_SPECS[target];
    const outPath = resolve(outDir, `godwit-maild-${target}${spec.ext}`);
    console.log(`[sidecar] building ${target} (${version}) -> ${outPath}`);
    execFileSync(
      "go",
      [
        "build",
        "-trimpath",
        `-ldflags=-s -w -X main.buildVersion=${version}`,
        "-o",
        outPath,
        ".",
      ],
      {
        cwd: SIDECAR_DIR,
        stdio: "inherit",
        env: {
          ...process.env,
          GOWORK: workFile,
          CGO_ENABLED: "0",
          GOOS: spec.goos,
          GOARCH: spec.goarch,
        },
      }
    );
  }

  const hasArm = targets.includes("aarch64-apple-darwin");
  const hasX64 = targets.includes("x86_64-apple-darwin");
  if (process.platform === "darwin" && hasArm && hasX64) {
    const armBin = resolve(outDir, "godwit-maild-aarch64-apple-darwin");
    const x64Bin = resolve(outDir, "godwit-maild-x86_64-apple-darwin");
    const uniBin = resolve(outDir, "godwit-maild-universal-apple-darwin");
    const uniTmp = `${uniBin}.tmp`;
    console.log(`[sidecar] creating universal macOS binary -> ${uniBin}`);
    execFileSync("lipo", ["-create", "-output", uniTmp, armBin, x64Bin], { stdio: "inherit" });
    rmSync(uniBin, { force: true });
    renameSync(uniTmp, uniBin);
  }

  if (resourcesDir) {
    const sqliteFiles = readSqlitecoreManifest(godwitDir);
    if (process.platform === "darwin" && hasArm && hasX64) {
      const stageDir = resolve(REPO_ROOT, ".work/sqlitecore");
      const armLib = resolve(stageDir, "libSqlitecore-arm64.dylib");
      const x64Lib = resolve(stageDir, "libSqlitecore-amd64.dylib");
      await fetchVerifiedSqlitecore(sqliteFiles, "darwin", "arm64", armLib);
      await fetchVerifiedSqlitecore(sqliteFiles, "darwin", "amd64", x64Lib);
      mkdirSync(resourcesDir, { recursive: true });
      const uniLib = resolve(resourcesDir, "libSqlitecore.dylib");
      const uniTmp = `${uniLib}.tmp`;
      execFileSync("lipo", ["-create", "-output", uniTmp, armLib, x64Lib], { stdio: "inherit" });
      rmSync(uniLib, { force: true });
      renameSync(uniTmp, uniLib);
    } else {
      const primary = TARGET_SPECS[targets[0]];
      const entry = sqliteFiles[`${primary.goos}-${primary.goarch}`];
      if (!entry) {
        throw new Error(`No Sqlitecore entry for ${primary.goos}-${primary.goarch}`);
      }
      await fetchVerifiedSqlitecore(
        sqliteFiles,
        primary.goos,
        primary.goarch,
        resolve(resourcesDir, entry.name)
      );
    }
  }
} finally {
  if (!args.includes("--keep-gowork")) {
    rmSync(workFile, { force: true });
  }
}
