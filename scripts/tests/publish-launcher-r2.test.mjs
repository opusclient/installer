import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
  assertCleanTarArchive,
  buildLauncherFeedManifest,
  buildTarCreateArgs,
  detectUpdaterTarget,
  listTarArchiveEntries,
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

test("buildTarCreateArgs strips macOS AppleDouble and xattrs on darwin only", () => {
  const macArgs = buildTarCreateArgs({
    bundlePath: "/tmp/Opus Client.app",
    archivePath: "/tmp/out.app.tar.gz",
    platform: "darwin",
  });
  assert.deepEqual(macArgs.slice(0, 3), ["--no-mac-metadata", "--no-xattrs", "--no-fflags"]);

  const linuxArgs = buildTarCreateArgs({
    bundlePath: "/tmp/Opus Client",
    archivePath: "/tmp/out.tar.gz",
    platform: "linux",
  });
  assert.equal(linuxArgs.includes("--no-mac-metadata"), false);
  assert.equal(macArgs.includes("--"), true);
  assert.throws(
    () => buildTarCreateArgs({ bundlePath: "/tmp/-evil.app", archivePath: "/tmp/out.app.tar.gz", platform: "darwin" }),
    /starts with '-'/,
  );
});

function buildTarEntryBlock(name, content = Buffer.alloc(0)) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const padLen = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
}

test("assertCleanTarArchive rejects AppleDouble entries", () => {
  const work = mkdtempSync(join(tmpdir(), "opus-dirty-tar-"));
  try {
    const dirtyTgz = join(work, "dirty.app.tar.gz");
    const tarBuf = Buffer.concat([
      buildTarEntryBlock("Opus Client.app/Contents/._Info.plist", Buffer.from("appledouble")),
      buildTarEntryBlock("Opus Client.app/Contents/Info.plist", Buffer.from("<plist/>")),
      Buffer.alloc(1024, 0),
    ]);
    writeFileSync(dirtyTgz, gzipSync(tarBuf));
    assert.throws(() => assertCleanTarArchive(dirtyTgz), /AppleDouble/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
    const exePath = join(dummyBundle, "Contents/MacOS/opus-launcher");
    writeFileSync(exePath, "#!/bin/sh\nexit 0\n");
    if (process.platform === "darwin") {
      execFileSync("xattr", ["-w", "com.opus.test", "1", exePath], { stdio: "ignore" });
    }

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

    const entries = listTarArchiveEntries(report.archivePath);
    assert.equal(
      entries.some((entry) => entry.split("/").some((segment) => segment.startsWith("._"))),
      false,
    );

    const latest = JSON.parse(readFileSync(report.manifestPath, "utf8"));
    assert.equal(latest.version, "0.1.0");
    const entry = latest.platforms["darwin-aarch64"];
    assert.equal(entry.url, "https://dl.opusclient.com/launcher/0.1.0/Opus-Client-0.1.0-darwin-aarch64.app.tar.gz");
    const decodedSig = Buffer.from(entry.signature, "base64").toString("utf8");
    assert.match(decodedSig, /trusted comment:.*\tversion:0\.1\.0/);

    const resume = [join(installerRoot, "scripts/publish-launcher-r2.mjs"), "--resume", "--dry-run",
      "--version", "0.1.0", "--target", "darwin-aarch64", "--feed-base-url", "https://dl.opusclient.com/launcher",
      "--key-file", join(work, "unavailable-private.key"), "--public-key-file", `${keyFile}.pub`, "--out-dir", outDir];
    const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
    assert.equal(JSON.parse(execFileSync(process.execPath, resume, options)).sha256, report.sha256,
      "resume verifies reviewed bytes with only the public key and does not need the original app");
    const tampered = JSON.parse(readFileSync(report.manifestPath, "utf8"));
    tampered.platforms["darwin-aarch64"].sha256 = "0".repeat(64);
    writeFileSync(report.manifestPath, JSON.stringify(tampered));
    assert.throws(() => execFileSync(process.execPath, resume, options), /does not match/);
    writeFileSync(report.manifestPath, JSON.stringify(latest));
    const archive = readFileSync(report.archivePath);
    writeFileSync(report.archivePath, Buffer.concat([archive, Buffer.from([0])]));
    assert.throws(() => execFileSync(process.execPath, resume, options), /signature verification failed/);
    writeFileSync(report.archivePath, archive);

    const previousArchive = join(work, "previous.app.tar.gz");
    writeFileSync(previousArchive, archive);
    execFileSync(process.execPath, [tauriBin, "signer", "sign", "-f", keyFile, "--app-version", "0.0.9", previousArchive], { stdio: "ignore" });
    const previous = buildLauncherFeedManifest({
      version: "0.0.9", target: "darwin-aarch64", sha256: report.sha256,
      packageUrl: "https://dl.opusclient.com/launcher/0.0.9/previous.app.tar.gz",
      signatureBase64: normalizeSignatureBase64(readFileSync(`${previousArchive}.sig`, "utf8")),
    });
    const profile = join(work, "release.env");
    writeFileSync(profile, "OPUS_R2_ACCOUNT_ID=fixture\nOPUS_R2_LAUNCHER_BUCKET=fixture\nOPUS_R2_ACCESS_KEY_ID=fixture\nOPUS_R2_SECRET_ACCESS_KEY=fixture\n", { mode: 0o600 });
    const mock = join(work, "mock.mjs");
    writeFileSync(mock, `
import { readFileSync } from "node:fs";
const archive = readFileSync(${JSON.stringify(report.archivePath)});
const candidate = JSON.parse(readFileSync(${JSON.stringify(report.manifestPath)}));
const previous = ${JSON.stringify(previous)};
let feedWritten = false;
globalThis.fetch = async (input, { method = "GET", headers = {} } = {}) => {
  const u = new URL(input);
  if (u.hostname === "fixture.r2.cloudflarestorage.com" && method === "GET" && u.pathname.endsWith("/latest.json")) {
    return Response.json({ ...previous, version: process.env.OPUS_TEST_FEED_CASE === "rollback" ? "0.1.1" : previous.version },
      {headers: {etag: '"reviewed-feed"'}});
  }
  if (u.hostname === "fixture.r2.cloudflarestorage.com" && method === "HEAD") {
    if (process.env.OPUS_TEST_FEED_CASE === "rollback") throw new Error("must not upload an outdated release");
    return new Response(null, { status: 200 });
  }
  if (u.hostname === "fixture.r2.cloudflarestorage.com" && method === "PUT" && u.pathname.endsWith("/latest.json")) {
    if (process.env.OPUS_TEST_FEED_CASE === "bad-archive") throw new Error("must not write latest before archive verification");
    if (headers["If-Match"] !== '"reviewed-feed"') throw new Error("must conditionally replace the observed R2 feed");
    if (process.env.OPUS_TEST_FEED_CASE === "race") return new Response(null, { status: 412 });
    feedWritten = true;
    return new Response(null, { status: 200 });
  }
  if (input.toString() === previous.platforms["darwin-aarch64"].url) return new Response(archive);
  if (u.hostname === "dl.opusclient.com" && u.pathname.endsWith(".gz"))
    return new Response(process.env.OPUS_TEST_FEED_CASE === "bad-archive" ? "wrong bytes" : archive);
  if (u.hostname === "dl.opusclient.com" && u.pathname.endsWith("/latest.json"))
    return Response.json(feedWritten && process.env.OPUS_TEST_FEED_CASE !== "stale" ? candidate :
      { ...candidate, version: process.env.OPUS_TEST_FEED_CASE === "rollback" ? "0.1.1" : "0.0.9" });
  throw new Error("unexpected mocked HTTPS request");
};`);
    const publish = ["--import", pathToFileURL(mock).href, ...resume.map((arg) => arg === "--dry-run" ? "--publish" : arg), "--config", profile];
    const runPublish = (mode) => execFileSync(process.execPath, publish, {
      ...options, env: { PATH: process.env.PATH, HOME: work, OPUS_TEST_FEED_CASE: mode },
    });
    assert.throws(() => runPublish("rollback"), /Refusing to roll back/);
    assert.throws(() => runPublish("race"), /HTTP 412/);
    assert.throws(() => runPublish("bad-archive"), /archive does not match/);
    assert.throws(() => runPublish("stale"), /readback differs/);
    assert.equal(JSON.parse(runPublish("ok")).published, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
