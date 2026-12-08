import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openAsBlob,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const installerRoot = resolve(scriptsDir, "..");

function printUsage() {
  console.log(`Usage: node scripts/publish-launcher-r2.mjs --bundle <Opus Client.app> --version <semver> --feed-base-url <https://...> [options]

Options:
  --bundle <path>          Verified Slim Opus Client.app (or Windows/Linux archive dir)
  --version <semver>       Launcher SemVer (e.g. 0.1.0)
  --target <id>            Platform target key (default: host target, e.g. darwin-aarch64)
  --feed-base-url <url>    Public static HTTPS origin/prefix hosting latest.json and packages
  --bucket <name>          Public R2 bucket for Launcher (or OPUS_R2_LAUNCHER_BUCKET in release.env)
  --out-dir <dir>          Output directory for .app.tar.gz, .sig, and latest.json
  --key-file <path>        Tauri updater minisign private key (default: ~/.opus-signing/launcher-updater.key)
  --config <path>          Private R2 profile (default: ~/.config/opus/release.env)
  --check-config           Report local field/key presence without printing secrets
  --dry-run                Package, sign, and generate latest.json locally without uploading
  --publish                Explicitly authorize upload of archive + latest.json to R2
  --help                   Show this help`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
      continue;
    }
    if (token === "--dry-run" || token === "--publish" || token === "--check-config") {
      args[token.slice(2)] = true;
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
    args[key] = val;
    i += 1;
  }
  return args;
}

export function detectUpdaterTarget() {
  const os = { darwin: "darwin", win32: "windows", linux: "linux" }[process.platform];
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  if (!os || !arch) {
    throw new Error(`Unsupported host platform: ${process.platform}/${process.arch}`);
  }
  return `${os}-${arch}`;
}

export function loadLiteralProfile(profilePath) {
  if (!existsSync(profilePath)) return {};
  const st = statSync(profilePath);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`Private R2 profile must have 0600 permissions: ${profilePath}`);
  }
  const out = {};
  for (const line of readFileSync(profilePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1);
    out[key] = val;
  }
  return out;
}

export function normalizeSignatureBase64(rawSig) {
  const trimmed = rawSig.trim();
  if (!trimmed) {
    throw new Error("Launcher updater signature is empty");
  }
  if (trimmed.startsWith("untrusted comment:")) {
    return Buffer.from(`${trimmed}\n`, "utf8").toString("base64");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  if (!decoded.startsWith("untrusted comment:")) {
    throw new Error("Launcher updater signature must be a minisign signature or base64 envelope");
  }
  return trimmed;
}

export function buildLauncherFeedManifest({
  version,
  target,
  packageUrl,
  signatureBase64,
  sha256,
  notes = null,
  existingManifest = null,
}) {
  const platforms = { ...(existingManifest?.platforms ?? {}) };
  platforms[target] = {
    url: packageUrl,
    signature: signatureBase64,
    sha256,
  };
  return {
    version,
    notes: notes ?? `Opus Launcher ${version}`,
    pub_date: new Date().toISOString(),
    platforms,
  };
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function awsEscape(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function signR2Request({ method, accountId, bucket, objectKey, accessKeyId, secretAccessKey, payloadHash }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${bucket}/${objectKey.split("/").map(awsEscape).join("/")}`;
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = `${method}\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  let key = hmacSha256(Buffer.from(`AWS4${secretAccessKey}`, "utf8"), dateStamp);
  key = hmacSha256(key, "auto");
  key = hmacSha256(key, "s3");
  key = hmacSha256(key, "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  return {
    url: `https://${host}${canonicalUri}`,
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

async function putObject({
  accountId,
  bucket,
  objectKey,
  accessKeyId,
  secretAccessKey,
  filePath,
  contentType,
  cacheControl,
  noOverwrite,
}) {
  const bytes = readFileSync(filePath);
  const payloadHash = sha256Hex(bytes);

  if (noOverwrite) {
    const headReq = signR2Request({
      method: "HEAD",
      accountId,
      bucket,
      objectKey,
      accessKeyId,
      secretAccessKey,
      payloadHash: sha256Hex(""),
    });
    const headRes = await fetch(headReq.url, {
      method: "HEAD",
      headers: headReq.headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (headRes.status === 200) {
      return { uploaded: false, alreadyPresent: true };
    }
    if (headRes.status !== 404) {
      throw new Error(`R2 HEAD failed for ${objectKey} (HTTP ${headRes.status})`);
    }
  }

  const req = signR2Request({
    method: "PUT",
    accountId,
    bucket,
    objectKey,
    accessKeyId,
    secretAccessKey,
    payloadHash,
  });
  const headers = {
    ...req.headers,
    "Content-Type": contentType,
  };
  if (cacheControl) {
    headers["Cache-Control"] = cacheControl;
  }
  if (noOverwrite) {
    headers["If-None-Match"] = "*";
  }
  const blob = await openAsBlob(filePath, { type: contentType });
  const res = await fetch(req.url, {
    method: "PUT",
    headers,
    body: blob,
    redirect: "error",
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`R2 PUT failed for ${objectKey} (HTTP ${res.status})`);
  }
  return { uploaded: true, alreadyPresent: false };
}

let activeSecrets = [];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const profilePath = resolve(args.config || join(homedir(), ".config/opus/release.env"));
  const profileValues = loadLiteralProfile(profilePath);
  const values = { ...profileValues, ...process.env };
  activeSecrets = [values.OPUS_R2_ACCESS_KEY_ID, values.OPUS_R2_SECRET_ACCESS_KEY].filter(Boolean);
  const keyFile = resolve(args["key-file"] || join(homedir(), ".opus-signing/launcher-updater.key"));

  if (args["check-config"]) {
    const report = {
      profileLoaded: existsSync(profilePath),
      signingKeyPresent: existsSync(keyFile),
      fields: {
        OPUS_R2_ACCOUNT_ID: values.OPUS_R2_ACCOUNT_ID ? "present" : "missing",
        OPUS_R2_LAUNCHER_BUCKET: (args.bucket || values.OPUS_R2_LAUNCHER_BUCKET) ? "present" : "missing",
        OPUS_R2_ACCESS_KEY_ID: values.OPUS_R2_ACCESS_KEY_ID ? "present" : "missing",
        OPUS_R2_SECRET_ACCESS_KEY: values.OPUS_R2_SECRET_ACCESS_KEY ? "present" : "missing",
      },
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (!args["dry-run"] && !args.publish) {
    throw new Error("Specify --dry-run, --publish, or --check-config.");
  }

  const bundle = resolve(args.bundle || "");
  const version = args.version;
  const target = args.target || detectUpdaterTarget();
  const feedBaseUrl = (args["feed-base-url"] || "").replace(/\/+$/, "");

  if (!bundle || !existsSync(bundle)) {
    throw new Error("--bundle is required and must exist");
  }
  if (!version || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) {
    throw new Error("--version must be a valid SemVer string");
  }
  const baseParsed = new URL(feedBaseUrl);
  if (baseParsed.protocol !== "https:") {
    throw new Error("--feed-base-url must use https://");
  }

  const outDir = resolve(args["out-dir"] || join(installerRoot, "release/launcher-r2"));
  mkdirSync(outDir, { recursive: true });

  const archiveName = `Opus-Client-${version}-${target}.app.tar.gz`;
  const archivePath = join(outDir, archiveName);
  const sigPath = `${archivePath}.sig`;
  const manifestPath = join(outDir, "latest.json");

  if (!existsSync(archivePath)) {
    execFileSync("tar", ["-C", dirname(bundle), "-czf", archivePath, basename(bundle)], {
      stdio: "inherit",
    });
  }

  const tauriBin = join(installerRoot, "desktop/node_modules/@tauri-apps/cli/tauri.js");
  if (!existsSync(keyFile)) {
    throw new Error(`Launcher updater private key not found: ${keyFile}`);
  }
  if (!existsSync(sigPath)) {
    const signArgs = [tauriBin, "signer", "sign", "-f", keyFile, "--app-version", version, archivePath];
    execFileSync(process.execPath, signArgs, {
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
      },
    });
  }

  const rawSig = readFileSync(sigPath, "utf8");
  const sigB64 = normalizeSignatureBase64(rawSig);
  const sha256 = sha256Hex(readFileSync(archivePath));
  const packageUrl = `${feedBaseUrl}/${version}/${archiveName}`;

  const existingManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : null;
  const manifest = buildLauncherFeedManifest({
    version,
    target,
    packageUrl,
    signatureBase64: sigB64,
    sha256,
    existingManifest,
  });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  if (args["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, archivePath, sigPath, manifestPath, sha256 }, null, 2));
    return;
  }

  const accountId = values.OPUS_R2_ACCOUNT_ID;
  const bucket = args.bucket || values.OPUS_R2_LAUNCHER_BUCKET;
  const accessKeyId = values.OPUS_R2_ACCESS_KEY_ID;
  const secretAccessKey = values.OPUS_R2_SECRET_ACCESS_KEY;
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error("Missing R2 launcher bucket or credentials (set OPUS_R2_LAUNCHER_BUCKET / --bucket and R2 keys)");
  }

  const prefix = baseParsed.pathname.replace(/^\/+|\/+$/g, "");
  const objectPrefix = prefix ? `${prefix}/` : "";
  const archivePut = await putObject({
    accountId,
    bucket,
    objectKey: `${objectPrefix}${version}/${archiveName}`,
    accessKeyId,
    secretAccessKey,
    filePath: archivePath,
    contentType: "application/gzip",
    cacheControl: "public, max-age=31536000, immutable",
    noOverwrite: true,
  });
  await putObject({
    accountId,
    bucket,
    objectKey: `${objectPrefix}latest.json`,
    accessKeyId,
    secretAccessKey,
    filePath: manifestPath,
    contentType: "application/json",
    cacheControl: "public, max-age=60, must-revalidate",
    noOverwrite: false,
  });
  console.log(
    JSON.stringify(
      {
        published: true,
        bucket,
        version,
        target,
        packageUrl,
        sha256,
        archiveUploaded: archivePut.uploaded,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    let message = String(err instanceof Error ? err.message : err);
    for (const secret of activeSecrets) {
      message = message.split(secret).join("[redacted]");
    }
    console.error(message);
    process.exit(1);
  });
}
