#!/usr/bin/env node
// [INPUT]: upstream.json pinned refs and optional CLI flags (--check-latest, --godwit-dir, --diehao-dir).
// [OUTPUT]: Shallow-cloned/updated .upstream/diehao and .upstream/godwit checkouts matching upstream.json.
// [POS]: Repo-level bootstrap script used by local developers and CI before applying the overlay or building.
// [PROTOCOL]: Update this header and scripts/CLAUDE.md when flags or upstream.json fields change.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM_FILE = resolve(REPO_ROOT, "upstream.json");

function readManifest() {
  const raw = readFileSync(UPSTREAM_FILE, "utf8");
  const data = JSON.parse(raw);
  for (const key of ["diehao", "godwit"]) {
    const entry = data[key];
    if (!entry || !entry.repo || !entry.ref || !entry.commit) {
      throw new Error(`upstream.json missing required fields for "${key}"`);
    }
  }
  return data;
}

function run(cmd, args, cwd = REPO_ROOT) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function gitOut(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function syncOne(name, entry, targetDir, allowDirty) {
  const url = `https://github.com/${entry.repo}.git`;
  if (!existsSync(resolve(targetDir, ".git"))) {
    mkdirSync(dirname(targetDir), { recursive: true });
    console.log(`[sync] cloning ${entry.repo} @ ${entry.ref} -> ${targetDir}`);
    run("git", ["clone", "--depth", "1", "--branch", entry.ref, url, targetDir]);
  } else {
    if (!allowDirty) {
      const dirty = gitOut(["status", "--porcelain"], targetDir);
      if (dirty) {
        throw new Error(`${name} checkout at ${targetDir} has tracked changes:\n${dirty}`);
      }
    }
    const head = gitOut(["rev-parse", "HEAD"], targetDir);
    if (head !== entry.commit) {
      console.log(`[sync] fetching ${entry.repo} @ ${entry.ref} (${entry.commit.slice(0, 7)})`);
      run("git", ["fetch", "--depth", "1", "origin", "tag", entry.ref, "--force"], targetDir);
      run("git", ["checkout", "--detach", entry.commit], targetDir);
    } else {
      console.log(`[sync] ${name} already at ${entry.ref} (${head.slice(0, 7)})`);
    }
  }
  const actual = gitOut(["rev-parse", "HEAD"], targetDir);
  if (actual !== entry.commit) {
    throw new Error(
      `[sync] ${name} HEAD mismatch: expected ${entry.commit} (${entry.ref}), got ${actual}`
    );
  }
}

async function checkLatest(manifest) {
  let hasUpdate = false;
  for (const key of ["diehao", "godwit"]) {
    const entry = manifest[key];
    const resp = await fetch(`https://api.github.com/repos/${entry.repo}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "diehao-mail-sync",
        ...(process.env.GITHUB_TOKEN
          ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
          : {}),
      },
    });
    if (!resp.ok) {
      throw new Error(`GitHub API failed for ${entry.repo}: ${resp.status} ${resp.statusText}`);
    }
    const rel = await resp.json();
    const tag = rel.tag_name;
    const status = tag === entry.ref ? "up-to-date" : "UPDATE AVAILABLE";
    if (tag !== entry.ref) hasUpdate = true;
    console.log(`${key.padEnd(8)} pinned=${entry.ref.padEnd(10)} latest=${tag.padEnd(10)} [${status}] (${rel.published_at})`);
  }
}

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const manifest = readManifest();
if (args.includes("--check-latest")) {
  await checkLatest(manifest);
} else {
  const allowDirty = args.includes("--allow-dirty");
  const skipDiehao = args.includes("--godwit-only");
  const skipGodwit = args.includes("--diehao-only");
  const diehaoDir = resolve(REPO_ROOT, flag("--diehao-dir") ?? ".upstream/diehao");
  const godwitDir = resolve(REPO_ROOT, flag("--godwit-dir") ?? ".upstream/godwit");
  if (!skipDiehao) syncOne("diehao", manifest.diehao, diehaoDir, allowDirty);
  if (!skipGodwit) syncOne("godwit", manifest.godwit, godwitDir, allowDirty);
}
