const BPLIST_MAGIC = Buffer.from("bplist00", "ascii");
const BUD1_MAGIC = Buffer.from("Bud1", "ascii");
const DSDB_NAME = Buffer.from("DSDB", "ascii");
const PAGE_SIZE = 4096;

function uintBytesNeeded(value) {
  if (value <= 0xff) return 1;
  if (value <= 0xffff) return 2;
  if (value <= 0xffffffff) return 4;
  return 8;
}

function writeUIntBE(buffer, offset, value, byteWidth) {
  if (byteWidth === 1) {
    buffer.writeUInt8(value, offset);
  } else if (byteWidth === 2) {
    buffer.writeUInt16BE(value, offset);
  } else if (byteWidth === 4) {
    buffer.writeUInt32BE(value, offset);
  } else if (byteWidth === 8) {
    buffer.writeBigUInt64BE(BigInt(value), offset);
  } else {
    throw new Error(`Unsupported integer width: ${byteWidth}`);
  }
}

function readUIntBE(buffer, offset, byteWidth) {
  if (byteWidth === 1) return buffer.readUInt8(offset);
  if (byteWidth === 2) return buffer.readUInt16BE(offset);
  if (byteWidth === 4) return buffer.readUInt32BE(offset);
  if (byteWidth === 8) return Number(buffer.readBigUInt64BE(offset));
  throw new Error(`Unsupported integer width: ${byteWidth}`);
}

export class PlistDouble {
  constructor(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`PlistDouble requires finite number, got ${value}`);
    }
    this.value = value;
  }
}

function encodeLengthPrefix(highNibble, count, intBuffers) {
  if (count < 15) {
    return Buffer.from([(highNibble << 4) | count]);
  }
  const header = Buffer.from([(highNibble << 4) | 0x0f]);
  return Buffer.concat([header, encodeIntObject(count, intBuffers)]);
}

function encodeIntObject(value) {
  if (!Number.isInteger(value)) {
    throw new Error(`Expected integer for bplist int, got ${value}`);
  }
  if (value >= 0 && value <= 0xff) {
    return Buffer.from([0x10, value]);
  }
  if (value >= 0 && value <= 0xffff) {
    const buf = Buffer.alloc(3);
    buf[0] = 0x11;
    buf.writeUInt16BE(value, 1);
    return buf;
  }
  if (value >= 0 && value <= 0xffffffff) {
    const buf = Buffer.alloc(5);
    buf[0] = 0x12;
    buf.writeUInt32BE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(9);
  buf[0] = 0x13;
  buf.writeBigInt64BE(BigInt(value), 1);
  return buf;
}

function isAsciiString(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function encodeStringObject(value) {
  if (isAsciiString(value)) {
    const raw = Buffer.from(value, "ascii");
    return Buffer.concat([encodeLengthPrefix(0x5, raw.length), raw]);
  }
  const units = Buffer.alloc(value.length * 2);
  for (let i = 0; i < value.length; i += 1) {
    units.writeUInt16BE(value.charCodeAt(i), i * 2);
  }
  return Buffer.concat([encodeLengthPrefix(0x6, value.length), units]);
}

export function encodeBinaryPlist(root) {
  const objects = [];
  const encodedSpecs = [];

  function visit(node) {
    const index = objects.length;
    objects.push(node);

    if (typeof node === "boolean") {
      encodedSpecs[index] = { kind: "raw", data: Buffer.from([node ? 0x09 : 0x08]) };
      return index;
    }
    if (node instanceof PlistDouble) {
      const buf = Buffer.alloc(9);
      buf[0] = 0x23;
      buf.writeDoubleBE(node.value, 1);
      encodedSpecs[index] = { kind: "raw", data: buf };
      return index;
    }
    if (typeof node === "number") {
      if (Number.isInteger(node)) {
        encodedSpecs[index] = { kind: "raw", data: encodeIntObject(node) };
      } else {
        const buf = Buffer.alloc(9);
        buf[0] = 0x23;
        buf.writeDoubleBE(node, 1);
        encodedSpecs[index] = { kind: "raw", data: buf };
      }
      return index;
    }
    if (typeof node === "string") {
      encodedSpecs[index] = { kind: "raw", data: encodeStringObject(node) };
      return index;
    }
    if (Buffer.isBuffer(node) || node instanceof Uint8Array) {
      const raw = Buffer.from(node);
      encodedSpecs[index] = {
        kind: "raw",
        data: Buffer.concat([encodeLengthPrefix(0x4, raw.length), raw]),
      };
      return index;
    }
    if (Array.isArray(node)) {
      const itemRefs = node.map((item) => visit(item));
      encodedSpecs[index] = { kind: "array", itemRefs };
      return index;
    }
    if (node && typeof node === "object") {
      const keys = Object.keys(node).sort();
      const keyRefs = keys.map((key) => visit(key));
      const valRefs = keys.map((key) => visit(node[key]));
      encodedSpecs[index] = { kind: "dict", keyRefs, valRefs };
      return index;
    }
    throw new Error(`Unsupported value for bplist00: ${typeof node}`);
  }

  visit(root);

  const objectRefSize = uintBytesNeeded(Math.max(1, objects.length - 1));
  const encodedObjects = encodedSpecs.map((spec) => {
    if (spec.kind === "raw") return spec.data;
    if (spec.kind === "array") {
      const prefix = encodeLengthPrefix(0xa, spec.itemRefs.length);
      const refs = Buffer.alloc(spec.itemRefs.length * objectRefSize);
      spec.itemRefs.forEach((ref, idx) => writeUIntBE(refs, idx * objectRefSize, ref, objectRefSize));
      return Buffer.concat([prefix, refs]);
    }
    const prefix = encodeLengthPrefix(0xd, spec.keyRefs.length);
    const refs = Buffer.alloc((spec.keyRefs.length + spec.valRefs.length) * objectRefSize);
    let cursor = 0;
    for (const ref of spec.keyRefs) {
      writeUIntBE(refs, cursor, ref, objectRefSize);
      cursor += objectRefSize;
    }
    for (const ref of spec.valRefs) {
      writeUIntBE(refs, cursor, ref, objectRefSize);
      cursor += objectRefSize;
    }
    return Buffer.concat([prefix, refs]);
  });

  const offsets = [];
  let cursor = BPLIST_MAGIC.length;
  for (const chunk of encodedObjects) {
    offsets.push(cursor);
    cursor += chunk.length;
  }

  const offsetTableOffset = cursor;
  const offsetIntSize = uintBytesNeeded(offsetTableOffset);
  const offsetTable = Buffer.alloc(offsets.length * offsetIntSize);
  offsets.forEach((off, idx) => writeUIntBE(offsetTable, idx * offsetIntSize, off, offsetIntSize));

  const trailer = Buffer.alloc(32);
  trailer.writeUInt8(offsetIntSize, 6);
  trailer.writeUInt8(objectRefSize, 7);
  trailer.writeBigUInt64BE(BigInt(offsets.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);

  return Buffer.concat([BPLIST_MAGIC, ...encodedObjects, offsetTable, trailer]);
}

export function decodeBinaryPlist(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 40) {
    throw new Error("Invalid binary plist: buffer too small");
  }
  if (!buffer.subarray(0, 8).equals(BPLIST_MAGIC)) {
    throw new Error("Invalid binary plist: missing bplist00 magic");
  }
  const trailer = buffer.subarray(buffer.length - 32);
  const offsetIntSize = trailer.readUInt8(6);
  const objectRefSize = trailer.readUInt8(7);
  const numObjects = Number(trailer.readBigUInt64BE(8));
  const topObject = Number(trailer.readBigUInt64BE(16));
  const offsetTableOffset = Number(trailer.readBigUInt64BE(24));

  const offsets = [];
  for (let i = 0; i < numObjects; i += 1) {
    offsets.push(readUIntBE(buffer, offsetTableOffset + i * offsetIntSize, offsetIntSize));
  }

  function readLengthAndCursor(marker, pos) {
    const info = marker & 0x0f;
    if (info !== 0x0f) return [info, pos];
    const intMarker = buffer.readUInt8(pos);
    const intKind = intMarker >> 4;
    if (intKind !== 0x1) throw new Error("Invalid bplist length integer");
    const width = 1 << (intMarker & 0x0f);
    return [readUIntBE(buffer, pos + 1, width), pos + 1 + width];
  }

  function parseObject(index) {
    const offset = offsets[index];
    const marker = buffer.readUInt8(offset);
    const kind = marker >> 4;
    const info = marker & 0x0f;

    if (marker === 0x08) return false;
    if (marker === 0x09) return true;
    if (kind === 0x1) {
      const width = 1 << info;
      if (width === 8) return Number(buffer.readBigInt64BE(offset + 1));
      return readUIntBE(buffer, offset + 1, width);
    }
    if (kind === 0x2) {
      const width = 1 << info;
      if (width === 4) return buffer.readFloatBE(offset + 1);
      if (width === 8) return buffer.readDoubleBE(offset + 1);
      throw new Error(`Unsupported float width: ${width}`);
    }
    if (kind === 0x4) {
      const [len, start] = readLengthAndCursor(marker, offset + 1);
      return Buffer.from(buffer.subarray(start, start + len));
    }
    if (kind === 0x5) {
      const [len, start] = readLengthAndCursor(marker, offset + 1);
      return buffer.subarray(start, start + len).toString("ascii");
    }
    if (kind === 0x6) {
      const [len, start] = readLengthAndCursor(marker, offset + 1);
      let out = "";
      for (let i = 0; i < len; i += 1) {
        out += String.fromCharCode(buffer.readUInt16BE(start + i * 2));
      }
      return out;
    }
    if (kind === 0xa) {
      const [len, start] = readLengthAndCursor(marker, offset + 1);
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const ref = readUIntBE(buffer, start + i * objectRefSize, objectRefSize);
        out.push(parseObject(ref));
      }
      return out;
    }
    if (kind === 0xd) {
      const [len, start] = readLengthAndCursor(marker, offset + 1);
      const out = {};
      for (let i = 0; i < len; i += 1) {
        const keyRef = readUIntBE(buffer, start + i * objectRefSize, objectRefSize);
        const valRef = readUIntBE(buffer, start + (len + i) * objectRefSize, objectRefSize);
        out[parseObject(keyRef)] = parseObject(valRef);
      }
      return out;
    }
    throw new Error(`Unsupported bplist marker 0x${marker.toString(16)}`);
  }

  return parseObject(topObject);
}

function encodeUtf16BE(text) {
  const buf = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    buf.writeUInt16BE(text.charCodeAt(i), i * 2);
  }
  return buf;
}

function compareDsStoreKeys(a, b) {
  const aLower = a.name.toLowerCase();
  const bLower = b.name.toLowerCase();
  const minLen = Math.min(aLower.length, bLower.length);
  for (let i = 0; i < minLen; i += 1) {
    const diff = aLower.charCodeAt(i) - bLower.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  if (aLower.length !== bLower.length) return aLower.length - bLower.length;

  for (let i = 0; i < a.name.length; i += 1) {
    const diff = a.name.charCodeAt(i) - b.name.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  if (a.tag < b.tag) return -1;
  if (a.tag > b.tag) return 1;
  return 0;
}

function encodeRecord(entry) {
  const nameUtf16 = encodeUtf16BE(entry.name);
  const tagBuf = Buffer.from(entry.tag, "ascii");
  const typeBuf = Buffer.from(entry.dataType, "ascii");
  if (tagBuf.length !== 4 || typeBuf.length !== 4) {
    throw new Error(`Invalid tag/dataType length for ${entry.name}:${entry.tag}`);
  }

  const header = Buffer.alloc(4);
  header.writeUInt32BE(entry.name.length, 0);

  let payload;
  if (entry.dataType === "long" || entry.dataType === "shor") {
    payload = Buffer.alloc(4);
    payload.writeUInt32BE(entry.value >>> 0, 0);
  } else if (entry.dataType === "type") {
    payload = Buffer.from(entry.value, "ascii");
    if (payload.length !== 4) throw new Error(`'type' value must be 4 ASCII chars, got ${entry.value}`);
  } else if (entry.dataType === "bool") {
    payload = Buffer.from([entry.value ? 1 : 0]);
  } else if (entry.dataType === "blob") {
    const raw = Buffer.from(entry.value);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(raw.length, 0);
    payload = Buffer.concat([lenBuf, raw]);
  } else {
    throw new Error(`Unsupported .DS_Store record type: ${entry.dataType}`);
  }

  return Buffer.concat([header, nameUtf16, tagBuf, typeBuf, payload]);
}

export function encodeIlocBlob(x, y) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(Math.round(x) >>> 0, 0);
  buf.writeUInt32BE(Math.round(y) >>> 0, 4);
  buf.writeUInt32BE(0xffffffff, 8);
  buf.writeUInt32BE(0xffff0000, 12);
  return buf;
}

export function createDmgDsStore({
  windowX = 220,
  windowY = 140,
  windowWidth = 660,
  windowHeight = 428,
  iconSize = 112,
  textSize = 13,
  appName = "Opus Installer.app",
  appPosition = { x: 330, y: 186 },
  applicationsPosition = null,
  backgroundAlias,
  hiddenPositions = [],
}) {
  if (!Buffer.isBuffer(backgroundAlias) && !(backgroundAlias instanceof Uint8Array)) {
    throw new Error("backgroundAlias must be a Buffer or Uint8Array");
  }
  if (backgroundAlias.length < 16) {
    throw new Error("backgroundAlias is unexpectedly short");
  }

  const bwspBytes = encodeBinaryPlist({
    ContainerShowSidebar: false,
    ShowPathbar: false,
    ShowSidebar: false,
    ShowStatusBar: false,
    ShowTabView: false,
    ShowToolbar: false,
    WindowBounds: `{{${Math.round(windowX)}, ${Math.round(windowY)}}, {${Math.round(windowWidth)}, ${Math.round(windowHeight)}}}`,
  });

  const icvpBytes = encodeBinaryPlist({
    arrangeBy: "none",
    backgroundColorBlue: new PlistDouble(0.051),
    backgroundColorGreen: new PlistDouble(0.047),
    backgroundColorRed: new PlistDouble(0.047),
    backgroundImageAlias: Buffer.from(backgroundAlias),
    backgroundType: 2,
    gridOffsetX: new PlistDouble(0),
    gridOffsetY: new PlistDouble(0),
    gridSpacing: new PlistDouble(100),
    iconSize: new PlistDouble(iconSize),
    labelOnBottom: true,
    showIconPreview: true,
    showItemInfo: false,
    textSize: new PlistDouble(textSize),
    viewOptionsVersion: 1,
  });

  const records = [
    { name: ".", tag: "bwsp", dataType: "blob", value: bwspBytes },
    { name: ".", tag: "icvp", dataType: "blob", value: icvpBytes },
    { name: ".", tag: "vSrn", dataType: "long", value: 1 },
    { name: ".", tag: "vstl", dataType: "type", value: "icnv" },
    { name: appName, tag: "Iloc", dataType: "blob", value: encodeIlocBlob(appPosition.x, appPosition.y) },
  ];

  if (applicationsPosition) {
    records.push({
      name: "Applications",
      tag: "Iloc",
      dataType: "blob",
      value: encodeIlocBlob(applicationsPosition.x, applicationsPosition.y),
    });
  }

  for (const hidden of hiddenPositions) {
    records.push({
      name: hidden.name,
      tag: "Iloc",
      dataType: "blob",
      value: encodeIlocBlob(hidden.x ?? 1000, hidden.y ?? 1000),
    });
  }

  records.sort(compareDsStoreKeys);

  const leafHeader = Buffer.alloc(8);
  leafHeader.writeUInt32BE(0, 0);
  leafHeader.writeUInt32BE(records.length, 4);
  const leafPayload = Buffer.concat([leafHeader, ...records.map(encodeRecord)]);
  if (leafPayload.length > PAGE_SIZE) {
    throw new Error(`DMG .DS_Store records exceed single ${PAGE_SIZE}-byte B-tree leaf page (${leafPayload.length})`);
  }
  const leafBlock = Buffer.alloc(PAGE_SIZE);
  leafPayload.copy(leafBlock, 0);

  const dsdbBlock = Buffer.alloc(32);
  dsdbBlock.writeUInt32BE(2, 0); // rootNodeBlockId = 2
  dsdbBlock.writeUInt32BE(0, 4); // levels = 0 (root is leaf)
  dsdbBlock.writeUInt32BE(records.length, 8);
  dsdbBlock.writeUInt32BE(1, 12); // numNodes = 1
  dsdbBlock.writeUInt32BE(PAGE_SIZE, 16);

  // Buddy Allocator space (addresses match Apple DesktopServicesPriv layout):
  //   0x0000..0x0020 (exp=5, 32B):   Bud1 header
  //   0x0040..0x0060 (exp=5, 32B):   Block 1 = DSDB superblock
  //   0x1000..0x2000 (exp=12, 4096B):Block 2 = B-tree leaf node
  //   0x2000..0x2800 (exp=11, 2048B):Block 0 = Root Allocator Table
  const rootOffset = 0x2000;
  const rootSize = 0x0800;
  const blockAddresses = [
    rootOffset | 11,
    0x0040 | 5,
    0x1000 | 12,
  ];

  const rootTable = Buffer.alloc(rootSize);
  let cursor = 0;
  rootTable.writeUInt32BE(blockAddresses.length, cursor); cursor += 4;
  rootTable.writeUInt32BE(0, cursor); cursor += 4;
  for (let i = 0; i < 256; i += 1) {
    rootTable.writeUInt32BE(i < blockAddresses.length ? blockAddresses[i] : 0, cursor);
    cursor += 4;
  }
  rootTable.writeUInt32BE(1, cursor); cursor += 4; // directory entry count
  rootTable.writeUInt8(DSDB_NAME.length, cursor); cursor += 1;
  DSDB_NAME.copy(rootTable, cursor); cursor += DSDB_NAME.length;
  rootTable.writeUInt32BE(1, cursor); cursor += 4; // DSDB -> block 1

  const freelists = new Map([
    [5, [0x20, 0x60]],
    [7, [0x80]],
    [8, [0x100]],
    [9, [0x200]],
    [10, [0x400]],
    [11, [0x800, 0x2800]],
    [12, [0x3000]],
  ]);
  for (let exp = 14; exp <= 30; exp += 1) {
    freelists.set(exp, [1 << exp]);
  }
  for (let exp = 0; exp < 32; exp += 1) {
    const entries = freelists.get(exp) ?? [];
    rootTable.writeUInt32BE(entries.length, cursor);
    cursor += 4;
    for (const addr of entries) {
      rootTable.writeUInt32BE(addr, cursor);
      cursor += 4;
    }
  }

  const totalBudSize = rootOffset + rootSize; // 0x2800 = 10240 bytes
  const fileBuffer = Buffer.alloc(4 + totalBudSize);
  fileBuffer.writeUInt32BE(1, 0);

  const bud = fileBuffer.subarray(4);
  BUD1_MAGIC.copy(bud, 0);
  bud.writeUInt32BE(rootOffset, 4);
  bud.writeUInt32BE(rootSize, 8);
  bud.writeUInt32BE(rootOffset, 12);

  dsdbBlock.copy(bud, 0x0040);
  leafBlock.copy(bud, 0x1000);
  rootTable.copy(bud, rootOffset);

  return fileBuffer;
}

export function parseDsStore(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 36) {
    throw new Error("Invalid .DS_Store: buffer too short");
  }
  if (buffer.readUInt32BE(0) !== 1) {
    throw new Error("Invalid .DS_Store: expected header version 1");
  }
  const bud = buffer.subarray(4);
  if (!bud.subarray(0, 4).equals(BUD1_MAGIC)) {
    throw new Error("Invalid .DS_Store: missing Bud1 magic");
  }
  const rootOffset = bud.readUInt32BE(4);
  const rootSize = bud.readUInt32BE(8);
  const rootOffsetDup = bud.readUInt32BE(12);
  if (rootOffset !== rootOffsetDup || rootOffset + rootSize > bud.length) {
    throw new Error("Invalid .DS_Store: corrupt root table bounds");
  }

  const rt = bud.subarray(rootOffset, rootOffset + rootSize);
  const blockCount = rt.readUInt32BE(0);
  const blockOffsets = [];
  for (let i = 0; i < blockCount; i += 1) {
    const packed = rt.readUInt32BE(8 + i * 4);
    const offset = packed & ~0x1f;
    const size = 1 << (packed & 0x1f);
    blockOffsets.push({ offset, size });
  }
  const paddedSlots = Math.ceil(blockCount / 256) * 256;
  let cursor = 8 + paddedSlots * 4;
  const dirCount = rt.readUInt32BE(cursor);
  cursor += 4;
  const directory = {};
  for (let i = 0; i < dirCount; i += 1) {
    const nameLen = rt.readUInt8(cursor);
    cursor += 1;
    const name = rt.subarray(cursor, cursor + nameLen).toString("ascii");
    cursor += nameLen;
    const blockId = rt.readUInt32BE(cursor);
    cursor += 4;
    directory[name] = blockId;
  }

  if (directory.DSDB === undefined) {
    throw new Error("Invalid .DS_Store: missing DSDB directory entry");
  }
  const dsdbBlockInfo = blockOffsets[directory.DSDB];
  const dsdb = bud.subarray(dsdbBlockInfo.offset, dsdbBlockInfo.offset + dsdbBlockInfo.size);
  const rootNodeBlockId = dsdb.readUInt32BE(0);
  const levels = dsdb.readUInt32BE(4);
  const numRecords = dsdb.readUInt32BE(8);
  const numNodes = dsdb.readUInt32BE(12);
  const pageSize = dsdb.readUInt32BE(16);

  const records = [];
  function readNode(blockId) {
    const info = blockOffsets[blockId];
    const page = bud.subarray(info.offset, info.offset + info.size);
    const nextId = page.readUInt32BE(0);
    const count = page.readUInt32BE(4);
    let pos = 8;
    for (let i = 0; i < count; i += 1) {
      if (nextId !== 0) {
        const childId = page.readUInt32BE(pos);
        pos += 4;
        readNode(childId);
      }
      const nameLen = page.readUInt32BE(pos);
      pos += 4;
      let name = "";
      for (let c = 0; c < nameLen; c += 1) {
        name += String.fromCharCode(page.readUInt16BE(pos + c * 2));
      }
      pos += nameLen * 2;
      const tag = page.subarray(pos, pos + 4).toString("ascii");
      pos += 4;
      const dataType = page.subarray(pos, pos + 4).toString("ascii");
      pos += 4;
      let value;
      if (dataType === "long" || dataType === "shor") {
        value = page.readUInt32BE(pos);
        pos += 4;
      } else if (dataType === "type") {
        value = page.subarray(pos, pos + 4).toString("ascii");
        pos += 4;
      } else if (dataType === "bool") {
        value = page.readUInt8(pos) !== 0;
        pos += 1;
      } else if (dataType === "blob") {
        const len = page.readUInt32BE(pos);
        pos += 4;
        value = Buffer.from(page.subarray(pos, pos + len));
        pos += len;
      } else if (dataType === "ustr") {
        const len = page.readUInt32BE(pos);
        pos += 4;
        let text = "";
        for (let c = 0; c < len; c += 1) {
          text += String.fromCharCode(page.readUInt16BE(pos + c * 2));
        }
        pos += len * 2;
        value = text;
      } else if (dataType === "comp" || dataType === "dutc") {
        value = page.readBigUInt64BE(pos);
        pos += 8;
      } else {
        throw new Error(`Unsupported .DS_Store dataType: ${dataType}`);
      }
      records.push({ name, tag, dataType, value });
    }
    if (nextId !== 0) {
      readNode(nextId);
    }
  }

  readNode(rootNodeBlockId);
  return {
    rootOffset,
    rootSize,
    blockCount,
    directory,
    dsdb: { rootNodeBlockId, levels, numRecords, numNodes, pageSize },
    records,
  };
}
