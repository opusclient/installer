import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createInstallerDmg } from "../create-installer-dmg.mjs";
import { decodeBinaryPlist, parseDsStore } from "../macos-ds-store.mjs";

const installerRoot = resolve(import.meta.dirname, "../..");

test("Opus Installer tauri.conf.json keeps one-shot bootstrapper config without self-installing OS packages", () => {
  const conf = JSON.parse(
    readFileSync(join(installerRoot, "desktop/src-tauri/tauri.conf.json"), "utf8"),
  );
  assert.equal(conf.productName, "Opus Installer");
  assert.equal(conf.identifier, "org.polydevs.opusmc.installer");
  assert.equal(conf.app.windows[0].incognito, true);
  assert.equal(conf.app.windows[0].width, 400);
  assert.equal(conf.app.windows[0].height, 492);
  assert.equal(conf.bundle.resources, undefined);
  assert.deepEqual(conf.bundle.targets, ["app"]);
  assert.equal(conf.bundle.windows, undefined);
  assert.equal(conf.bundle.linux, undefined);
  assert.equal(conf.bundle.macOS.dmg.applicationFolderPosition, undefined);
  assert.deepEqual(conf.bundle.macOS.dmg.appPosition, { x: 330, y: 186 });

  const bg1x = resolve(installerRoot, "desktop/src-tauri", conf.bundle.macOS.dmg.background);
  const bg2x = resolve(installerRoot, "desktop/src-tauri/dmg/background@2x.png");
  assert.ok(existsSync(bg1x), "Installer DMG background must exist");
  assert.ok(existsSync(bg2x), "Installer Retina DMG background must exist");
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

test(
  "createInstallerDmg builds a one-shot DMG without an Applications drag target",
  { skip: process.platform !== "darwin" },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "opus-inst-dmg-e2e-"));
    const mountDir = join(tempDir, "mnt");
    let mounted = false;
    try {
      const dummyApp = join(tempDir, "Opus Installer.app");
      const dummyExe = join(dummyApp, "Contents/MacOS/opus-installer");
      mkdirSync(dirname(dummyExe), { recursive: true });
      writeFileSync(dummyExe, "#!/bin/sh\nexit 0\n");
      chmodSync(dummyExe, 0o755);
      writeFileSync(
        join(dummyApp, "Contents/Info.plist"),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>Opus Installer</string></dict></plist>\n',
      );

      const dmgPath = join(tempDir, "Opus-Installer-test.dmg");
      const result = createInstallerDmg({
        bundlePath: dummyApp,
        outputPath: dmgPath,
      });

      assert.ok(existsSync(dmgPath));
      assert.ok(existsSync(result.checksumPath));
      execFileSync("hdiutil", ["verify", "-quiet", dmgPath]);

      mkdirSync(mountDir, { recursive: true });
      execFileSync(
        "hdiutil",
        ["attach", "-mountpoint", mountDir, "-readonly", "-noverify", "-noautoopen", "-nobrowse", "-quiet", dmgPath],
      );
      mounted = true;

      assert.ok(existsSync(join(mountDir, "Opus Installer.app/Contents/MacOS/opus-installer")));
      assert.equal(existsSync(join(mountDir, "Applications")), false);
      assert.ok(existsSync(join(mountDir, ".background/background.tiff")));
      assert.ok(existsSync(join(mountDir, ".VolumeIcon.icns")));

      const parsed = parseDsStore(readFileSync(join(mountDir, ".DS_Store")));
      const byKey = new Map(parsed.records.map((r) => [`${r.name}:${r.tag}`, r]));
      assert.equal(byKey.has("Applications:Iloc"), false);
      assert.ok(byKey.has("Opus Installer.app:Iloc"));
      const icvp = decodeBinaryPlist(byKey.get(".:icvp").value);
      assert.equal(icvp.backgroundType, 2);
      assert.ok(icvp.backgroundImageAlias.length > 64);
    } finally {
      if (mounted) {
        try {
          execFileSync("hdiutil", ["detach", mountDir, "-quiet"], { stdio: "ignore" });
        } catch {
          execFileSync("hdiutil", ["detach", mountDir, "-force", "-quiet"], { stdio: "ignore" });
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
