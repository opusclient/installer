import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDmgDsStore } from "./macos-ds-store.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const installerRoot = resolve(scriptsDir, "..");

const ALIAS_TOOL_SOURCE = `#import <Foundation/Foundation.h>
#import <CoreServices/CoreServices.h>
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
int main(int argc, const char * argv[]) {
    @autoreleasepool {
        if (argc != 4) return 64;
        FSRef rootRef, targetRef;
        if (FSPathMakeRef((const UInt8 *)argv[1], &rootRef, NULL) != noErr) return 2;
        if (FSPathMakeRef((const UInt8 *)argv[2], &targetRef, NULL) != noErr) return 3;
        AliasHandle alias = NULL;
        OSStatus st = FSNewAlias(&rootRef, &targetRef, &alias);
        if (st != noErr || !alias) return 4;
        Size sz = GetHandleSize((Handle)alias);
        NSData *data = [NSData dataWithBytes:*alias length:(NSUInteger)sz];
        BOOL ok = [data writeToFile:[NSString stringWithUTF8String:argv[3]] atomically:YES];
        DisposeHandle((Handle)alias);
        return ok ? 0 : 5;
    }
}
#pragma clang diagnostic pop
`;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    options[key] = val;
    i += 1;
  }
  return options;
}

function directorySizeBytes(rootPath) {
  const stdout = execFileSync("du", ["-sk", rootPath], { encoding: "utf8" });
  const kb = Number.parseInt(stdout.trim().split(/\s+/)[0], 10);
  if (!Number.isFinite(kb) || kb <= 0) {
    throw new Error(`Unable to determine directory size for ${rootPath}`);
  }
  return kb * 1024;
}

function detachDmgWithRetry(mountPoint) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      execFileSync("hdiutil", ["detach", mountPoint, "-quiet"], { stdio: "ignore" });
      return;
    } catch (error) {
      if (attempt === 5) {
        try {
          execFileSync("hdiutil", ["detach", mountPoint, "-force", "-quiet"], { stdio: "ignore" });
          return;
        } catch {
          throw error;
        }
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 400);
    }
  }
}

export function createInstallerDmg({ bundlePath, outputPath, volumeName, signingIdentity = null }) {
  if (process.platform !== "darwin") {
    throw new Error("macOS DMG creation requires Darwin");
  }
  const resolvedBundle = resolve(bundlePath);
  const resolvedOut = resolve(outputPath);
  if (!existsSync(resolvedBundle) || !statSync(resolvedBundle).isDirectory()) {
    throw new Error(`Installer bundle does not exist: ${resolvedBundle}`);
  }

  const conf = JSON.parse(
    readFileSync(join(installerRoot, "desktop/src-tauri/tauri.conf.json"), "utf8"),
  );
  const dmgConfig = conf.bundle?.macOS?.dmg ?? {};
  const finalVolName = volumeName || conf.productName || "Opus Installer";
  const appBundleName = basename(resolvedBundle);
  const dmgAssetsDir = join(installerRoot, "desktop/src-tauri/dmg");
  const volumeIconSrc = join(installerRoot, "desktop/src-tauri/icons/icon.icns");

  const workDir = mkdtempSync(join(tmpdir(), "opus-installer-dmg-"));
  const stagingDir = join(workDir, "stage");
  const mountPoint = join(workDir, "mnt");
  const rwDmgPath = join(workDir, "rw.dmg");
  const tempOutDmg = join(workDir, "out.dmg");
  let mounted = false;

  try {
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(mountPoint, { recursive: true });
    mkdirSync(dirname(resolvedOut), { recursive: true });

    execFileSync("ditto", [resolvedBundle, join(stagingDir, appBundleName)], { stdio: "inherit" });
    symlinkSync("/Applications", join(stagingDir, "Applications"));

    const backgroundDir = join(stagingDir, ".background");
    mkdirSync(backgroundDir, { recursive: true });
    const bg1x = join(dmgAssetsDir, "background.png");
    const bg2x = join(dmgAssetsDir, "background@2x.png");
    const bgTiff = join(backgroundDir, "background.tiff");
    execFileSync("tiffutil", ["-cathidpicheck", bg1x, bg2x, "-out", bgTiff], { stdio: "inherit" });
    copyFileSync(volumeIconSrc, join(stagingDir, ".VolumeIcon.icns"));

    const sizeMb = Math.max(48, Math.ceil(directorySizeBytes(stagingDir) / (1024 * 1024)) + 32);
    execFileSync(
      "hdiutil",
      [
        "create",
        "-srcfolder",
        stagingDir,
        "-volname",
        finalVolName,
        "-fs",
        "HFS+",
        "-fsargs",
        "-c c=64,a=16,e=16",
        "-format",
        "UDRW",
        "-size",
        `${sizeMb}m`,
        "-quiet",
        rwDmgPath,
      ],
      { stdio: "inherit" },
    );

    execFileSync(
      "hdiutil",
      [
        "attach",
        "-mountpoint",
        mountPoint,
        "-readwrite",
        "-noverify",
        "-noautoopen",
        "-nobrowse",
        "-quiet",
        rwDmgPath,
      ],
      { stdio: "inherit" },
    );
    mounted = true;

    const aliasSrc = join(workDir, "alias.m");
    const aliasBin = join(workDir, "alias");
    const aliasOut = join(workDir, "alias.bin");
    writeFileSync(aliasSrc, ALIAS_TOOL_SOURCE, "utf8");
    execFileSync(
      "clang",
      ["-fobjc-arc", "-framework", "Foundation", "-framework", "CoreServices", aliasSrc, "-o", aliasBin],
      { stdio: "inherit" },
    );
    execFileSync(aliasBin, [mountPoint, join(mountPoint, ".background/background.tiff"), aliasOut], {
      stdio: "inherit",
    });
    const backgroundAlias = readFileSync(aliasOut);

    const dsStoreBytes = createDmgDsStore({
      windowX: 220,
      windowY: 140,
      windowWidth: dmgConfig.windowSize?.width ?? 660,
      windowHeight: dmgConfig.windowSize?.height ?? 428,
      iconSize: 112,
      textSize: 13,
      appName: appBundleName,
      appPosition: dmgConfig.appPosition ?? { x: 175, y: 186 },
      applicationsPosition: dmgConfig.applicationFolderPosition ?? { x: 485, y: 186 },
      backgroundAlias,
      hiddenPositions: [
        { name: ".background", x: 1000, y: 1000 },
        { name: ".DS_Store", x: 1000, y: 1000 },
        { name: ".VolumeIcon.icns", x: 1000, y: 1000 },
        { name: ".fseventsd", x: 1000, y: 1000 },
      ],
    });
    writeFileSync(join(mountPoint, ".DS_Store"), dsStoreBytes);

    for (const [flag, target] of [
      ["V", join(mountPoint, ".background")],
      ["V", join(mountPoint, ".VolumeIcon.icns")],
      ["C", mountPoint],
    ]) {
      if (existsSync("/usr/bin/SetFile")) {
        execFileSync("/usr/bin/SetFile", ["-a", flag, target], { stdio: "inherit" });
      }
    }
    execFileSync("chflags", ["hidden", join(mountPoint, ".background"), join(mountPoint, ".VolumeIcon.icns")], {
      stdio: "inherit",
    });
    rmSync(join(mountPoint, ".fseventsd"), { recursive: true, force: true });
    execFileSync("chmod", ["go-w", join(mountPoint, ".DS_Store"), join(mountPoint, ".VolumeIcon.icns")], {
      stdio: "ignore",
    });
    execFileSync("sync", [], { stdio: "ignore" });

    detachDmgWithRetry(mountPoint);
    mounted = false;

    execFileSync(
      "hdiutil",
      ["convert", rwDmgPath, "-format", "UDZO", "-imagekey", "zlib-level=9", "-ov", "-quiet", "-o", tempOutDmg],
      { stdio: "inherit" },
    );

    if (signingIdentity && signingIdentity !== "-") {
      execFileSync("codesign", ["--force", "--sign", signingIdentity, tempOutDmg], { stdio: "inherit" });
      execFileSync("codesign", ["--verify", "--strict", tempOutDmg], { stdio: "inherit" });
    }

    execFileSync("hdiutil", ["verify", "-quiet", tempOutDmg], { stdio: "inherit" });
    copyFileSync(tempOutDmg, resolvedOut);

    const sha256 = createHash("sha256").update(readFileSync(resolvedOut)).digest("hex");
    const checksumPath = `${resolvedOut}.sha256`;
    writeFileSync(checksumPath, `${sha256}  ${basename(resolvedOut)}\n`, "utf8");

    return {
      dmgPath: resolvedOut,
      checksumPath,
      sha256,
      sizeBytes: statSync(resolvedOut).size,
    };
  } finally {
    if (mounted) {
      try {
        detachDmgWithRetry(mountPoint);
      } catch {
        // Best-effort cleanup
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.bundle || !args.out) {
    throw new Error("Usage: node scripts/create-installer-dmg.mjs --bundle <Opus Installer.app> --out <output.dmg>");
  }
  const result = createInstallerDmg({
    bundlePath: args.bundle,
    outputPath: args.out,
    volumeName: args.volname,
    signingIdentity: args.sign ?? process.env.OPUS_DMG_SIGNING_IDENTITY ?? process.env.APPLE_SIGNING_IDENTITY ?? null,
  });
  console.log(JSON.stringify(result, null, 2));
}
