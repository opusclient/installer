import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  buildLauncherFeedManifest,
  detectUpdaterTarget,
  normalizeSignatureBase64,
} from "../publish-launcher-r2.mjs";

const installerRoot = resolve(import.meta.dirname, "../..");

test("buildLauncherFeedManifest merges platform entries cleanly", () => {
  const target = detectUpdaterTarget();
  const initial = buildLauncherFeedManifest({
    version: "0.1.0",
    target: "darwin-aarch64",
    packageUrl: "https://updates.opusclient.com/launcher/0.1.0/Opus-Client-0.1.0-darwin-aarch64.app.tar.gz",
    signatureBase64: "c2ln",
    sha256: "a".repeat(64),
  });
  const merged = buildLauncherFeedManifest({
    version: "0.1.0",
    target: "windows-x86_64",
    packageUrl: "https://updates.opusclient.com/launcher/0.1.0/Opus-Client-0.1.0-windows-x86_64.zip",
    signatureBase64: "d2lu",
    sha256: "b".repeat(64),
    existingManifest: initial,
  });

  assert.ok(typeof target === "string" && target.includes("-"));
  assert.equal(merged.version, "0.1.0");
  assert.ok(merged.platforms["darwin-aarch64"]);
  assert.ok(merged.platforms["windows-x86_64"]);
  assert.equal(merged.platforms["windows-x86_64"].sha256, "b".repeat(64));
});

test("normalizeSignatureBase64 avoids double-encoding Tauri CLI base64 signatures", () => {
  const rawMinisign = "untrusted comment: signature from tauri secret key\nABC\ntrusted comment: version:0.1.0\nXYZ\n";
  const alreadyB64 = Buffer.from(rawMinisign, "utf8").toString("base64");
  assert.equal(normalizeSignatureBase64(alreadyB64), alreadyB64);
  assert.equal(normalizeSignatureBase64(rawMinisign), alreadyB64);
});

test("publish-launcher-r2.mjs --dry-run packages, signs with --app-version, and emits valid latest.json", () => {
  const work = mkdtempSync(join(tmpdir(), "opus-pub-launcher-"));
  try {
    const tauriBin = join(installerRoot, "desktop/node_modules/@tauri-apps/cli/tauri.js");
    const keyFile = join(work, "launcher-updater.key");
    execFileSync(process.execPath, [tauriBin, "signer", "generate", "--ci", "-w", keyFile], {
      stdio: "ignore",
    });

    const dummyBundle = join(work, "Opus Client.app");
    mkdirSync(join(dummyBundle, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(dummyBundle, "Contents/MacOS/opus-launcher"), "#!/bin/sh\nexit 0\n");

    const outDir = join(work, "out");
    const stdout = execFileSync(
      process.execPath,
      [
        join(installerRoot, "scripts/publish-launcher-r2.mjs"),
        "--bundle",
        dummyBundle,
        "--version",
        "0.1.0",
        "--target",
        "darwin-aarch64",
        "--feed-base-url",
        "https://dl.opusclient.com/launcher",
        "--key-file",
        keyFile,
        "--out-dir",
        outDir,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );

    const report = JSON.parse(stdout);
    assert.equal(report.dryRun, true);
    assert.ok(existsSync(report.archivePath));
    assert.ok(existsSync(report.sigPath));
    assert.ok(existsSync(report.manifestPath));

    const latest = JSON.parse(readFileSync(report.manifestPath, "utf8"));
    assert.equal(latest.version, "0.1.0");
    const entry = latest.platforms["darwin-aarch64"];
    assert.equal(entry.url, "https://dl.opusclient.com/launcher/0.1.0/Opus-Client-0.1.0-darwin-aarch64.app.tar.gz");
    const decodedSig = Buffer.from(entry.signature, "base64").toString("utf8");
    assert.match(decodedSig, /trusted comment:.*\tversion:0\.1\.0/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
