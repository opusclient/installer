import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const installerRoot = resolve(import.meta.dirname, "../..");

test("Opus Installer tauri.conf.json keeps lightweight incognito configuration without game payloads", () => {
  const conf = JSON.parse(
    readFileSync(join(installerRoot, "desktop/src-tauri/tauri.conf.json"), "utf8"),
  );
  assert.equal(conf.productName, "Opus Installer");
  assert.equal(conf.identifier, "org.polydevs.opusmc.installer");
  assert.equal(conf.app.windows[0].incognito, true);
  assert.equal(conf.app.windows[0].width, 400);
  assert.equal(conf.app.windows[0].height, 492);
  assert.equal(conf.bundle.resources, undefined);

  const bg1x = resolve(installerRoot, "desktop/src-tauri", conf.bundle.macOS.dmg.background);
  assert.ok(existsSync(bg1x), "Installer DMG background must exist");
});

test("build-installer-bundle.sh refuses R2 or admin secrets in environment", () => {
  const script = join(installerRoot, "scripts/build-installer-bundle.sh");
  const res = spawnSync("bash", [script], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OPUS_R2_SECRET_ACCESS_KEY: "secret-should-not-leak",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Refusing Installer build/);
  assert.ok(!res.stderr.includes("secret-should-not-leak"));
});
