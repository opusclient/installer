import { execFileSync } from "node:child_process";
import { createHash, createHmac, createPublicKey, verify } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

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
  --key-file <path>        Tauri minisign private key for new signatures only
  --public-key-file <path> Pinned updater public key file (default: ~/.opus-signing/launcher-updater.pub or launcher-updater.key.pub)
  --resume                 Verify and reuse an existing archive, signature, and feed without a private key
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
    if (["--dry-run", "--publish", "--check-config", "--resume"].includes(token)) {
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
  let st;
  try { st = lstatSync(profilePath); } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  if (!st.isFile() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) {
    throw new Error("Private R2 profile must be a regular owner-only file (mode 0600)");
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

export function buildTarCreateArgs({ bundlePath, archivePath, platform = process.platform }) {
  const entryName = basename(bundlePath);
  if (!entryName || entryName.startsWith("-")) {
    throw new Error("Refusing to archive bundle whose directory name starts with '-'");
  }
  const baseArgs = ["-C", dirname(bundlePath), "-czf", archivePath, "--", entryName];
  if (platform === "darwin") {
    return ["--no-mac-metadata", "--no-xattrs", "--no-fflags", ...baseArgs];
  }
  return baseArgs;
}

function parsePaxPath(payload) {
  let pos = 0;
  let path = null;
  while (pos < payload.length) {
    const space = payload.indexOf(0x20, pos);
    const length = space > pos ? payload.toString("ascii", pos, space) : "";
    const end = pos + Number(length);
    if (!/^[1-9]\d*$/.test(length) || end <= space + 1 || end > payload.length || payload[end - 1] !== 0x0a) {
      throw new Error("Launcher archive contains malformed PAX metadata");
    }
    const record = payload.toString("utf8", space + 1, end - 1);
    if (record.startsWith("path=")) path = record.slice(5);
    pos = end;
  }
  return path;
}

export function listTarArchiveEntries(archivePath) {
  const buf = gunzipSync(readFileSync(archivePath));
  const out = [];
  let off = 0;
  let nextPaxPath = null;
  let nextLongName = null;

  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    off += 512;
    if (hdr.every((b) => b === 0)) break;

    const rawName = hdr.subarray(0, 100).toString("utf8").split("\0")[0];
    const prefix = hdr.subarray(345, 500).toString("utf8").split("\0")[0];
    const typeFlag = String.fromCharCode(hdr[156] || 48);
    const sizeOct = hdr.subarray(124, 136).toString("utf8").split("\0")[0].trim();
    const size = sizeOct ? Number.parseInt(sizeOct, 8) : 0;
    const dataEnd = Math.min(off + size, buf.length);
    const payload = buf.subarray(off, dataEnd);
    off += Math.ceil(size / 512) * 512;

    if (typeFlag === "x") {
      nextPaxPath = parsePaxPath(payload) ?? nextPaxPath;
      continue;
    }
    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").split("\0")[0] || nextLongName;
      continue;
    }
    if (typeFlag === "g" || typeFlag === "X") {
      continue;
    }

    const fullPath = nextPaxPath ?? nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPaxPath = null;
    nextLongName = null;
    if (fullPath) {
      out.push(fullPath);
    }
  }
  return out;
}

export function assertCleanTarArchive(archivePath) {
  const entries = listTarArchiveEntries(archivePath);
  if (entries.length === 0) {
    throw new Error(`Launcher archive is empty: ${archivePath}`);
  }
  for (const entry of entries) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) {
      throw new Error(`Launcher archive contains unsafe path entry: ${entry}`);
    }
    const clean = entry.replace(/\/+$/, "");
    const name = posix.basename(clean);
    if (name.startsWith("._")) {
      throw new Error(
        `Launcher archive contains macOS AppleDouble metadata entry (${entry}); repack with COPYFILE_DISABLE=1 --no-mac-metadata`,
      );
    }
  }
  return entries;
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

function parseVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version ?? "");
  if (!match) throw new Error("Launcher version must be valid SemVer");
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^0\d+$/.test(part))) throw new Error("Launcher version must be valid SemVer");
  return { core: match.slice(1, 4).map(BigInt), pre };
}

function compareVersions(left, right) {
  const a = parseVersion(left), b = parseVersion(right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.pre.length - b.pre.length);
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

async function publicGet(url, timeout = 30_000) {
  const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Public Launcher readback failed (HTTP ${response.status})`);
  }
  return response;
}

async function putObject({
  accountId,
  bucket,
  objectKey,
  accessKeyId,
  secretAccessKey,
  bytes,
  contentType,
  cacheControl,
  noOverwrite,
  condition,
}) {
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
  Object.assign(headers, condition);
  const res = await fetch(req.url, {
    method: "PUT",
    headers,
    body: bytes,
    redirect: "error",
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`R2 PUT failed for ${objectKey} (HTTP ${res.status})`);
  }
  return { uploaded: true, alreadyPresent: false };
}

function sameFeed(left, right) {
  return left.version === right.version && left.platforms && right.platforms &&
    Object.keys(left.platforms).length === Object.keys(right.platforms).length &&
    Object.entries(right.platforms).every(([id, expected]) => {
      const actual = left.platforms[id];
      return actual?.url === expected.url && actual?.sha256 === expected.sha256 && actual?.signature === expected.signature;
    });
}

// Tauri signs the BLAKE2b digest (ED) and the signature + trusted comment.
// ponytail: accept the current Tauri format only; no legacy raw-signature fallback.
function verifyUpdaterSignature(digest, publicKey, signatureBase64, version) {
  const keyText = publicKey.trim();
  const decoded = Buffer.from(keyText, "base64");
  const key = decoded.length === 42 ? decoded : Buffer.from(
    (keyText.startsWith("untrusted comment: ") ? keyText : decoded.toString("utf8")).split(/\r?\n/)[1] ?? "", "base64",
  );
  const lines = Buffer.from(signatureBase64, "base64").toString("utf8").trimEnd().split(/\r?\n/);
  const signature = Buffer.from(lines[1] ?? "", "base64");
  const global = Buffer.from(lines[3] ?? "", "base64");
  const prefix = "trusted comment: ";
  if (key.length !== 42 || !["Ed", "ED"].includes(key.toString("ascii", 0, 2)) ||
      signature.length !== 74 || signature.toString("ascii", 0, 2) !== "ED" ||
      !key.subarray(2, 10).equals(signature.subarray(2, 10)) || global.length !== 64 ||
      lines.length !== 4 || !lines[2]?.startsWith(prefix) ||
      !lines[2].split("\t").includes(`version:${version}`)) {
    throw new Error("Launcher signature verification failed: key or signature metadata does not match the release");
  }
  const verifier = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]),
    format: "der", type: "spki",
  });
  const raw = signature.subarray(10);
  const trusted = Buffer.from(lines[2].slice(prefix.length));
  if (!verify(null, digest, verifier, raw) ||
      !verify(null, Buffer.concat([raw, trusted]), verifier, global)) {
    throw new Error("Launcher signature verification failed");
  }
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
  const keyFile = resolve(args["key-file"] || values.OPUS_LAUNCHER_UPDATER_KEY_FILE || join(homedir(), ".opus-signing/launcher-updater.key"));
  const publicKeyFile = args["public-key-file"] || [join(homedir(), ".opus-signing/launcher-updater.pub"), `${keyFile}.pub`].find(existsSync);
  const publicKey = args["public-key-file"] ? readFileSync(publicKeyFile, "utf8")
    : values.OPUS_LAUNCHER_UPDATER_PUBLIC_KEY || (publicKeyFile && readFileSync(publicKeyFile, "utf8"));
  const accountId = values.OPUS_R2_ACCOUNT_ID;
  const bucket = args.bucket || values.OPUS_R2_LAUNCHER_BUCKET;
  const accessKeyId = values.OPUS_R2_ACCESS_KEY_ID;
  const secretAccessKey = values.OPUS_R2_SECRET_ACCESS_KEY;
  const readyForPublish = !!(accountId && bucket && accessKeyId && secretAccessKey && publicKey &&
    (args.resume || existsSync(keyFile)));

  if (args["check-config"]) {
    const report = {
      profileLoaded: existsSync(profilePath),
      signingKeyPresent: existsSync(keyFile),
      publicKeyPresent: !!publicKey,
      readyForPublish,
      fields: {
        OPUS_R2_ACCOUNT_ID: values.OPUS_R2_ACCOUNT_ID ? "present" : "missing",
        OPUS_R2_LAUNCHER_BUCKET: (args.bucket || values.OPUS_R2_LAUNCHER_BUCKET) ? "present" : "missing",
        OPUS_R2_ACCESS_KEY_ID: values.OPUS_R2_ACCESS_KEY_ID ? "present" : "missing",
        OPUS_R2_SECRET_ACCESS_KEY: values.OPUS_R2_SECRET_ACCESS_KEY ? "present" : "missing",
      },
    };
    console.log(JSON.stringify(report, null, 2));
    if (!readyForPublish) process.exitCode = 2;
    return;
  }

  if (Boolean(args["dry-run"]) === Boolean(args.publish)) {
    throw new Error("Choose exactly one of --dry-run or --publish (or use --check-config).");
  }
  if (args.publish && !readyForPublish) throw new Error("Launcher release configuration is incomplete; run --check-config with the same options");
  if (!publicKey) throw new Error("Pinned Launcher updater public key is missing");

  const bundle = args.bundle && resolve(args.bundle);
  const version = args.version;
  const target = args.target || detectUpdaterTarget();
  const feedBaseUrl = (args["feed-base-url"] || "").replace(/\/+$/, "");

  if (!args.resume && (!bundle || !existsSync(bundle))) {
    throw new Error("--bundle is required to create a new signed release");
  }
  parseVersion(version);
  const baseParsed = new URL(feedBaseUrl);
  if (baseParsed.protocol !== "https:" || baseParsed.username || baseParsed.password || baseParsed.search || baseParsed.hash) {
    throw new Error("--feed-base-url must be a plain HTTPS origin or path prefix");
  }
  if (!/^(darwin|windows|linux)-(aarch64|x86_64)$/.test(target)) throw new Error("Invalid Launcher updater target");

  const outDir = resolve(args["out-dir"] || join(installerRoot, "release/launcher-r2"));
  mkdirSync(outDir, { recursive: true });

  const archiveName = `Opus-Client-${version}-${target}.app.tar.gz`;
  const archivePath = join(outDir, archiveName);
  const sigPath = `${archivePath}.sig`;
  const manifestPath = join(outDir, "latest.json");

  const existing = [archivePath, sigPath].map(existsSync);
  if (args.resume) {
    if (!existing.every(Boolean) || !existsSync(manifestPath)) throw new Error("--resume requires the existing archive, signature, and latest.json");
  } else {
    if (existing.some(Boolean)) throw new Error("Launcher artifacts already exist; use --resume or choose a new version");
    if (!existsSync(keyFile)) throw new Error("Launcher updater private key is missing; it is required only for new signatures");
    execFileSync("tar", buildTarCreateArgs({ bundlePath: bundle, archivePath }), {
      stdio: "inherit",
      env: {
        ...process.env,
        ...(process.platform === "darwin" ? { COPYFILE_DISABLE: "1" } : {}),
      },
    });
    assertCleanTarArchive(archivePath);
    const tauriBin = join(installerRoot, "desktop/node_modules/@tauri-apps/cli/tauri.js");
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
  const contents = readFileSync(archivePath);
  verifyUpdaterSignature(createHash("blake2b512").update(contents).digest(), publicKey, sigB64, version);
  const sha256 = sha256Hex(contents);
  const packageUrl = `${feedBaseUrl}/${version}/${archiveName}`;

  const existingManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : null;
  if (args.resume) {
    const entry = existingManifest?.platforms?.[target];
    if (existingManifest?.version !== version || entry?.url !== packageUrl || entry.sha256 !== sha256 || entry.signature !== sigB64) {
      throw new Error("Existing latest.json does not match the signed Launcher candidate");
    }
  } else {
    const manifest = buildLauncherFeedManifest({
      version, target, packageUrl, signatureBase64: sigB64, sha256, existingManifest,
    });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  if (args["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, archivePath, sigPath, manifestPath, sha256 }, null, 2));
    return;
  }

  const feedBytes = readFileSync(manifestPath);
  const candidate = JSON.parse(feedBytes);
  if (!sameFeed(candidate, { version, platforms: { [target]: { url: packageUrl, sha256, signature: sigB64 } } })) {
    throw new Error("Feed does not match the single reviewed target and signed artifact");
  }
  const liveUrl = new URL(`${feedBaseUrl}/latest.json`);
  const prefix = baseParsed.pathname.replace(/^\/+|\/+$/g, "");
  const objectPrefix = prefix ? `${prefix}/` : "";
  const latestKey = `${objectPrefix}latest.json`;
  const latestR2 = signR2Request({ method: "GET", accountId, bucket, objectKey: latestKey,
    accessKeyId, secretAccessKey, payloadHash: sha256Hex("") });
  const before = await fetch(latestR2.url, { headers: { ...latestR2.headers, "Accept-Encoding": "identity" },
    redirect: "error", signal: AbortSignal.timeout(30_000) });
  let condition;
  if (before.ok) {
    const current = await before.json();
    const order = compareVersions(candidate.version, current.version);
    if (order < 0 || (order === 0 && !sameFeed(current, candidate))) {
      throw new Error("Refusing to roll back the live Launcher version or change bytes at the same version");
    }
    if (!current.platforms || Object.keys(current.platforms).some((id) => !Object.hasOwn(candidate.platforms, id))) {
      throw new Error("Candidate would drop a current Launcher updater target");
    }
    const currentEntry = current.platforms[target];
    if (order > 0 && currentEntry) {
      const oldUrl = new URL(currentEntry.url);
      if (oldUrl.origin !== baseParsed.origin || !oldUrl.pathname.startsWith(`${baseParsed.pathname.replace(/\/$/, "")}/`) ||
          oldUrl.username || oldUrl.password || oldUrl.search || oldUrl.hash || !/^[a-f0-9]{64}$/.test(currentEntry.sha256)) {
        throw new Error("Current Launcher artifact is not a valid same-feed trust anchor");
      }
      const previous = await publicGet(oldUrl, 300_000);
      const previousHash = createHash("sha256");
      const previousDigest = createHash("blake2b512");
      let previousSize = 0;
      for await (const chunk of previous.body) {
        previousSize += chunk.length;
        if (previousSize > 512 * 1024 * 1024) throw new Error("Current Launcher archive exceeds verification limit");
        previousHash.update(chunk);
        previousDigest.update(chunk);
      }
      if (previousHash.digest("hex") !== currentEntry.sha256) throw new Error("Current Launcher archive hash does not match the feed");
      verifyUpdaterSignature(previousDigest.digest(), publicKey, currentEntry.signature, current.version);
    }
    const etag = before.headers.get("etag");
    if (!etag || etag.startsWith("W/")) throw new Error("Cannot safely replace Launcher feed without a strong R2 ETag");
    condition = { "If-Match": etag };
  } else if (before.status === 404) {
    await before.body?.cancel();
    condition = { "If-None-Match": "*" };
  } else {
    await before.body?.cancel();
    throw new Error(`Cannot verify existing Launcher feed (HTTP ${before.status})`);
  }
  const archivePut = await putObject({
    accountId,
    bucket,
    objectKey: `${objectPrefix}${version}/${archiveName}`,
    accessKeyId,
    secretAccessKey,
    bytes: contents,
    contentType: "application/gzip",
    cacheControl: "public, max-age=31536000, immutable",
    noOverwrite: true,
  });
  const remoteArchive = await publicGet(packageUrl, 300_000);
  const hash = createHash("sha256");
  let downloaded = 0;
  for await (const chunk of remoteArchive.body) {
    downloaded += chunk.length;
    if (downloaded > contents.length) throw new Error("Public Launcher archive exceeds the signed candidate size");
    hash.update(chunk);
  }
  if (downloaded !== contents.length || hash.digest("hex") !== sha256) {
    throw new Error("Public Launcher archive does not match the signed candidate; latest.json was not updated");
  }

  await putObject({
    accountId,
    bucket,
    objectKey: latestKey,
    accessKeyId,
    secretAccessKey,
    bytes: feedBytes,
    contentType: "application/json",
    cacheControl: "public, max-age=60, must-revalidate",
    noOverwrite: false,
    condition,
  });
  liveUrl.searchParams.set("verify", `${sha256}-${Date.now()}`);
  const live = await (await publicGet(liveUrl)).json();
  if (!sameFeed(live, candidate)) {
    throw new Error("Launcher latest.json readback differs from the reviewed candidate; reconcile the public feed before retrying");
  }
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
