#!/usr/bin/env node
// [INPUT]: upstream.json, overlay/ config/Rust/TS files, and optional --diehao-dir checkout.
// [OUTPUT]: Exit 0 when all command/capability/config/anchor contracts align; non-zero with exact drift details.
// [POS]: Mechanical guard script executed locally and in CI to detect drift before slow Rust builds.
// [PROTOCOL]: Update this header and scripts/CLAUDE.md whenever a new overlay contract invariant is added.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANCHOR_PATCHES } from "./apply-pro.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function check(cond, msg) {
  if (!cond) errors.push(msg);
}

function read(rel) {
  return readFileSync(resolve(REPO_ROOT, rel), "utf8");
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

// 1. Validate upstream.json.
const manifest = JSON.parse(read("upstream.json"));
check(typeof manifest.overlayVersion === "string" && manifest.overlayVersion.length > 0, "upstream.json missing overlayVersion");
for (const key of ["diehao", "godwit"]) {
  const e = manifest[key];
  check(e && /^[^/]+\/[^/]+$/.test(e.repo), `upstream.json invalid ${key}.repo`);
  check(e && typeof e.ref === "string" && e.ref.length > 0, `upstream.json missing ${key}.ref`);
  check(e && /^[0-9a-f]{40}$/.test(e.commit), `upstream.json ${key}.commit must be a 40-char SHA`);
}

// 2. Validate commands.txt <-> capabilities-patch.json <-> mod.rs <-> api.ts parity.
const commandsTxt = read("overlay/rust/commands.txt")
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter((s) => s && !s.startsWith("#"));
const cmdSet = new Set(commandsTxt);
check(cmdSet.size === commandsTxt.length, "overlay/rust/commands.txt contains duplicate command names");
check(cmdSet.size > 0, "overlay/rust/commands.txt is empty");

const cap = JSON.parse(read("overlay/config/capabilities-patch.json"));
check(cap.local === true, "capabilities-patch.json must set local: true");
check(
  JSON.stringify(cap.webviews) === JSON.stringify(["manager"]),
  'capabilities-patch.json must restrict webviews strictly to ["manager"]'
);
const capCmds = new Set();
for (const perm of cap.permissions ?? []) {
  check(perm.startsWith("pro:allow-"), `Unexpected capability permission "${perm}"`);
  capCmds.add(perm.slice("pro:allow-".length).replaceAll("-", "_"));
}
check(
  sameSet(cmdSet, capCmds),
  `commands.txt vs capabilities-patch.json mismatch: txt=[${[...cmdSet]}] cap=[${[...capCmds]}]`
);

const modRs = read("overlay/rust/mod.rs");
const modCmds = new Set(Array.from(modRs.matchAll(/commands::(mail_[a-z0-9_]+)/g), (m) => m[1]));
check(
  sameSet(cmdSet, modCmds),
  `commands.txt vs mod.rs generate_handler mismatch: txt=[${[...cmdSet]}] mod=[${[...modCmds]}]`
);

const apiTs = read("overlay/web/api.ts");
const apiCmds = new Set(Array.from(apiTs.matchAll(/\$\{PLUGIN\}\|(mail_[a-z0-9_]+)/g), (m) => m[1]));
check(
  sameSet(cmdSet, apiCmds),
  `commands.txt vs api.ts invoke mismatch: txt=[${[...cmdSet]}] api=[${[...apiCmds]}]`
);

// Never expose upstream closed-source Pro license commands.
check(!cmdSet.has("get_pro_license_status"), "Must not register get_pro_license_status");
check(!cmdSet.has("sync_pro_license_from_account"), "Must not register sync_pro_license_from_account");

// 3. Validate tauri.desktop.pro.conf.json keeps sing-box alongside godwit-maild.
const tauriConf = JSON.parse(read("overlay/config/tauri.desktop.pro.conf.json"));
const extBins = new Set(tauriConf?.bundle?.externalBin ?? []);
check(extBins.has("binaries/sing-box"), "tauri.desktop.pro.conf.json must retain binaries/sing-box");
check(extBins.has("binaries/godwit-maild"), "tauri.desktop.pro.conf.json must include binaries/godwit-maild");
check(
  tauriConf.identifier && tauriConf.identifier !== "com.ldjx.accountmanager",
  "tauri.desktop.pro.conf.json identifier must differ from upstream com.ldjx.accountmanager"
);

// 3b. Validate release workflow normalizes Windows installer to ASCII before checksums/latest.json.
const releaseYml = read(".github/workflows/release.yml");
check(
  releaseYml.includes("diehao-mail-windows-x64-setup.exe"),
  "release.yml must rename Windows installer to ASCII diehao-mail-windows-x64-setup.exe"
);
check(
  releaseYml.includes("Non-ASCII release asset filename forbidden"),
  "release.yml must enforce ASCII-only release asset filenames before hashing/publishing"
);
check(
  /^permissions:\s*\r?\n\s+contents:\s*read\b/m.test(releaseYml),
  "release.yml top-level permissions must be contents: read"
);

// 4. Optional upstream anchor check when Diehao checkout is present.
const args = process.argv.slice(2);
const idx = args.indexOf("--diehao-dir");
const diehaoDir = resolve(REPO_ROOT, idx >= 0 && idx + 1 < args.length ? args[idx + 1] : ".upstream/diehao");
if (existsSync(resolve(diehaoDir, "src-tauri/tauri.conf.json"))) {
  for (const patch of ANCHOR_PATCHES) {
    const full = resolve(diehaoDir, patch.file);
    if (!existsSync(full)) {
      errors.push(`Upstream file missing: ${patch.file}`);
      continue;
    }
    const text = readFileSync(full, "utf8");
    const hasFind = text.split(patch.find).length - 1;
    const hasReplace = text.split(patch.replace).length - 1;
    if (!(hasFind === 1 || (hasReplace === 1 && hasFind === 0))) {
      errors.push(`Anchor drift in ${patch.file} (${patch.label}): find=${hasFind}, replace=${hasReplace}`);
    }
  }
  // Ensure every local:: hook referenced in upstream extensions.rs exists in overlay/rust/mod.rs.
  const extRs = readFileSync(resolve(diehaoDir, "src-tauri/src/extensions.rs"), "utf8");
  for (const match of extRs.matchAll(/local::(?:([a-z0-9_]+)::)?([a-z0-9_]+)\s*\(/g)) {
    const modName = match[1];
    const fnName = match[2];
    if (modName) {
      check(modRs.includes(`pub mod ${modName}`), `overlay/rust/mod.rs missing stub module "pub mod ${modName}"`);
    }
    check(
      modRs.includes(`fn ${fnName}(`),
      `overlay/rust/mod.rs missing required hook function "fn ${fnName}"`
    );
  }
}

if (errors.length > 0) {
  console.error("[verify] FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}
console.log(`[verify] OK (${cmdSet.size} IPC commands, ${ANCHOR_PATCHES.length} anchor patches)`);
