import path from "node:path";
import { pathToFileURL } from "node:url";

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BETA_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/;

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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const version = process.argv[2];
  try {
    const result = classifyReleaseVersion(version);
    process.stdout.write(`channel=${result.channel}\nprerelease=${result.prerelease}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
