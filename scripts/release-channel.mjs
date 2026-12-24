import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BETA_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function classifyReleaseVersion(version) {
  if (typeof version !== "string" || version.trim() !== version) {
    throw new Error(`invalid release version: ${JSON.stringify(version)}`);
  }
  if (STABLE_VERSION.test(version)) {
    return { channel: "latest", prerelease: false };
  }
  if (BETA_VERSION.test(version)) {
    return { channel: "beta", prerelease: true };
  }
  throw new Error(
    `unsupported release version ${JSON.stringify(version)}: stable X.Y.Z keeps latest, beta must be X.Y.Z-beta.N; unexpected prereleases are refused from the stable channel`,
  );
}

export function readRuntimeVersion(libFile) {
  const source = fs.readFileSync(libFile, "utf8");
  const matches = [...source.matchAll(/\bconst VERSION = "([^"]+)";/g)];
  if (matches.length !== 1) {
    throw new Error(`expected exactly one runtime VERSION declaration in ${libFile}, found ${matches.length}`);
  }
  return matches[0][1];
}

export function readVersionSources(repoRoot) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const lockfile = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
  return {
    manifest: typeof manifest.version === "string" ? manifest.version : undefined,
    lock: typeof lockfile.version === "string" ? lockfile.version : undefined,
    lockRoot: typeof lockfile.packages?.[""]?.version === "string" ? lockfile.packages[""].version : undefined,
    runtime: readRuntimeVersion(path.join(repoRoot, "lib/index.js")),
  };
}

export function validateReleaseSources({ manifest, lock, lockRoot, runtime, tag }) {
  if (typeof manifest !== "string" || manifest === "") throw new Error("package.json version is missing");
  const sources = { lock, lockRoot, runtime };
  for (const [key, value] of Object.entries(sources)) {
    if (value !== manifest) {
      throw new Error(
        `version source mismatch: manifest=${JSON.stringify(manifest)} ${key}=${JSON.stringify(value)}`,
      );
    }
  }
  const classification = classifyReleaseVersion(manifest);
  if (typeof tag !== "string" || tag.trim() === "") {
    throw new Error(`release tag is required to validate manifest version ${manifest}`);
  }
  if (tag !== `v${manifest}`) {
    throw new Error(`release tag ${JSON.stringify(tag)} does not match manifest version v${manifest}`);
  }
  return classification;
}

export function resolveReleaseChannel(repoRoot = REPO_ROOT, { tag = process.env.GITHUB_REF_NAME } = {}) {
  const sources = readVersionSources(repoRoot);
  const classification = validateReleaseSources({ ...sources, tag });
  return { ...sources, tag, ...classification };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    const result = args[0] === "--classify"
      ? classifyReleaseVersion(args[1])
      : resolveReleaseChannel(REPO_ROOT, { tag: args[0] ?? process.env.GITHUB_REF_NAME });
    process.stdout.write(`channel=${result.channel}\nprerelease=${result.prerelease}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
