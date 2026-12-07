import assert from "node:assert/strict";
import test from "node:test";
import { buildLauncherFeedManifest, detectUpdaterTarget } from "../publish-launcher-r2.mjs";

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
