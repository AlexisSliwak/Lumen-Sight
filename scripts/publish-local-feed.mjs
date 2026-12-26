#!/usr/bin/env node

import { constants as fsConstants, createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataFormats, runningNotes } from "../shared/releases.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageMetadata = JSON.parse(
  await readFile(join(repositoryRoot, "package.json"), "utf8"),
);

function usage() {
  return [
    "Publish generated installers into the local LumenSight update feed.",
    "",
    "Usage:",
    "  pnpm run publish:local-feed -- [options]",
    "",
    "Options:",
    "  --input <directory>     Installer directory (default: outputs/releases/<version>)",
    "  --feed <directory>      Update feed destination (default: system location)",
    "  --require-complete      Require all eight supported installers",
    "  --help                  Show this help",
  ].join("\n");
}

function parseArguments(argv) {
  const options = {
    input: join(repositoryRoot, "outputs", "releases", packageMetadata.version),
    feed: process.env.LUMEN_UPDATE_SOURCE || undefined,
    requireComplete: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (index === 0 && argument === "--") continue;
    if (argument === "--help") {
      console.log(usage());
      process.exit(0);
    }
    if (argument === "--require-complete") {
      options.requireComplete = true;
      continue;
    }
    if (argument === "--input" || argument === "--feed") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(`${argument} requires a directory.`);
      }
      options[argument === "--input" ? "input" : "feed"] = resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown option '${argument}'.\n\n${usage()}`);
  }
  options.feed ??= defaultFeedDirectory();
  return options;
}

function defaultFeedDirectory() {
  if (process.platform === "win32") {
    const programData = process.env.ProgramData;
    if (!programData) {
      throw new Error("ProgramData is not set; pass --feed explicitly.");
    }
    return join(programData, "LumenSight", "UpdateFeed");
  }
  if (process.platform === "darwin") {
    return "/Library/Application Support/LumenSight/UpdateFeed";
  }
  return "/var/lib/lumensight/update-feed";
}

function compareVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] - rightParts[index];
    }
  }
  return 0;
}

async function sha256(path) {
  const hash = createHash("sha256");
  const file = createReadStream(path);
  for await (const chunk of file) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

const artifactPattern =
  /^LumenSight-(\d+\.\d+\.\d+)-(win32|darwin|linux)-(x64|arm64)\.(msi|pkg|deb|rpm)$/;
const validKinds = new Map([
  ["win32", new Set(["msi"])],
  ["darwin", new Set(["pkg"])],
  ["linux", new Set(["deb", "rpm"])],
]);

async function discoverArtifacts(input, version) {
  const entries = await readdir(input, { withFileTypes: true });
  const artifacts = [];
  for (const entry of entries) {
    const match = artifactPattern.exec(entry.name);
    if (!match) {
      continue;
    }
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`Installer must be a regular file: ${entry.name}`);
    }
    const [, artifactVersion, platform, arch, kind] = match;
    if (artifactVersion !== version) {
      continue;
    }
    if (!validKinds.get(platform)?.has(kind)) {
      throw new Error(
        `Installer kind '${kind}' is not valid for platform '${platform}'.`,
      );
    }
    const source = resolve(input, entry.name);
    const sourceInfo = await lstat(source);
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
      throw new Error(`Installer must be a regular file: ${entry.name}`);
    }
    artifacts.push({
      platform,
      arch,
      kind,
      source,
      filename: entry.name,
      size: sourceInfo.size,
      sha256: await sha256(source),
    });
  }
  artifacts.sort((left, right) =>
    `${left.platform}-${left.arch}-${left.kind}`.localeCompare(
      `${right.platform}-${right.arch}-${right.kind}`,
    ),
  );
  if (artifacts.length === 0) {
    throw new Error(
      `No version ${version} installers were found in '${input}'.`,
    );
  }
  const identities = new Set();
  for (const artifact of artifacts) {
    const identity = `${artifact.platform}-${artifact.arch}-${artifact.kind}`;
    if (identities.has(identity)) {
      throw new Error(`Duplicate compatible installer: ${identity}`);
    }
    identities.add(identity);
  }
  return artifacts;
}

function validateComplete(artifacts) {
  const expected = [
    "win32-x64-msi",
    "win32-arm64-msi",
    "darwin-x64-pkg",
    "darwin-arm64-pkg",
    "linux-x64-deb",
    "linux-arm64-deb",
    "linux-x64-rpm",
    "linux-arm64-rpm",
  ];
  const actual = new Set(
    artifacts.map(
      ({ platform, arch, kind }) => `${platform}-${arch}-${kind}`,
    ),
  );
  const missing = expected.filter((identity) => !actual.has(identity));
  if (missing.length > 0) {
    throw new Error(`The release is incomplete; missing: ${missing.join(", ")}`);
  }
}

async function readExistingManifest(feed) {
  try {
    const parsed = JSON.parse(
      await readFile(join(feed, "manifest.json"), "utf8"),
    );
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.releases)) {
      throw new Error("Existing manifest has an unsupported schema.");
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { schemaVersion: 1, releases: [] };
    }
    throw error;
  }
}

async function publish(options) {
  const version = packageMetadata.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`package.json has unsupported version '${version}'.`);
  }
  const input = resolve(options.input);
  const feed = resolve(options.feed);
  const artifacts = await discoverArtifacts(input, version);
  if (options.requireComplete) {
    validateComplete(artifacts);
  }

  await mkdir(feed, { recursive: true });
  const existingManifest = await readExistingManifest(feed);
  const stagingRoot = join(feed, `.publish-${randomUUID()}`);
  const stagedArtifacts = join(stagingRoot, "artifacts", version);
  const finalArtifacts = join(feed, "artifacts", version);
  await mkdir(stagedArtifacts, { recursive: true });

  try {
    for (const artifact of artifacts) {
      const stagedPath = join(stagedArtifacts, artifact.filename);
      await copyFile(artifact.source, stagedPath, fsConstants.COPYFILE_EXCL);
      const stagedInfo = await stat(stagedPath);
      const stagedHash = await sha256(stagedPath);
      if (stagedInfo.size !== artifact.size || stagedHash !== artifact.sha256) {
        throw new Error(`Staged installer verification failed: ${artifact.filename}`);
      }
    }

    try {
      const installed = await lstat(finalArtifacts);
      if (!installed.isDirectory() || installed.isSymbolicLink()) {
        throw new Error(`Feed version must be a regular directory: ${version}`);
      }
      const existingRelease = existingManifest.releases.find(
        (release) => release.version === version,
      );
      const sameRelease =
        !existingRelease
        || JSON.stringify(existingRelease.artifacts)
          === JSON.stringify(
            artifacts.map(({ platform, arch, kind, filename, size, sha256: hash }) => ({
              platform,
              arch,
              kind,
              path: `artifacts/${version}/${filename}`,
              size,
              sha256: hash,
            })),
          );
      if (!sameRelease) {
        throw new Error(
          `Feed already contains version ${version} with different artifacts.`,
        );
      }
      // Promotion precedes manifest publication. Reuse an interrupted promotion
      // only after verifying its actual bytes, never just its manifest metadata.
      const entries = await readdir(finalArtifacts);
      if (entries.length !== artifacts.length) {
        throw new Error(`Feed version ${version} has unexpected artifacts.`);
      }
      for (const artifact of artifacts) {
        const installedPath = join(finalArtifacts, artifact.filename);
        const info = await lstat(installedPath);
        if (!info.isFile() || info.isSymbolicLink() || info.size !== artifact.size ||
            await sha256(installedPath) !== artifact.sha256) {
          throw new Error(`Feed artifact verification failed: ${artifact.filename}`);
        }
      }
      await rm(stagedArtifacts, { recursive: true, force: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        await mkdir(dirname(finalArtifacts), { recursive: true });
        await rename(stagedArtifacts, finalArtifacts);
      } else {
        throw error;
      }
    }

    const release = {
      version,
      desktopFormat: dataFormats.desktop,
      notes: runningNotes,
      artifacts: artifacts.map(
        ({ platform, arch, kind, filename, size, sha256: hash }) => ({
          platform,
          arch,
          kind,
          path: `artifacts/${version}/${filename}`,
          size,
          sha256: hash,
        }),
      ),
    };
    const releases = existingManifest.releases
      .filter((candidate) => candidate.version !== version)
      .concat(release)
      .sort((left, right) => compareVersions(right.version, left.version));
    const manifest = `${JSON.stringify(
      { schemaVersion: 1, releases },
      null,
      2,
    )}\n`;
    const stagedManifest = join(feed, `.manifest-${randomUUID()}.json`);
    await writeFile(stagedManifest, manifest, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o644,
    });
    await rename(stagedManifest, join(feed, "manifest.json"));
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }

  console.log(
    `Published LumenSight ${version} (${artifacts.length} installers) to ${feed}`,
  );
}

try {
  await publish(parseArguments(process.argv.slice(2)));
} catch (error) {
  console.error(`publish-local-feed: ${error.message}`);
  process.exitCode = 1;
}
