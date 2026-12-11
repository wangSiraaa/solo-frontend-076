// 波形二进制容器（前后端同构）：
// 固定 88 字节小端头 + 平面布局 Float32LE 采样 [channel][sample]。
// 选择二进制而非 JSON，是为了让高频采样数组以 ArrayBuffer 整块交接，
// 避免 JSON 数字解析造成的数倍膨胀与 GC 压力。
//
// 头布局（全部小端）：
//   0..7   magic "SEISWAVE"
//   8      version (u8 = 1)
//   9      reserved (u8 = 0)
//   10..13 seed      (u32)
//   14..17 fs_hz     (u32)
//   18..19 channels  (u16)
//   20..23 samples   (u32，每通道)
//   24..39 stationCode (16 字节 UTF-8，NUL 填充)
//   40..87 channelCodes (channels * 8 字节，每码最多 7 字符 + NUL)
// 数据区起始偏移 88（恰为 4 的倍数，Float32 视图对齐）。

export const WAVE_MAGIC = 'SEISWAVE';
export const WAVE_FORMAT_VERSION = 1;
export const WAVE_HEADER_BYTES = 88;
const STATION_CODE_BYTES = 16;
const CHANNEL_CODE_BYTES = 8;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function writeFixedAscii(view, offset, maxBytes, text) {
  const bytes = textEncoder.encode(String(text ?? ''));
  const n = Math.min(bytes.length, maxBytes - 1);
  for (let i = 0; i < n; i++) view.setUint8(offset + i, bytes[i]);
  for (let i = n; i < maxBytes; i++) view.setUint8(offset + i, 0);
}

function readFixedAscii(view, offset, maxBytes) {
  let end = offset;
  const limit = offset + maxBytes;
  while (end < limit && view.getUint8(end) !== 0) end++;
  return textDecoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset, end - offset));
}

/**
 * @param {{seed:number, fs:number, stationCode:string, channelCodes:string[]}} meta
 * @param {Float32Array} planar 长度 = channels * samples
 * @returns {ArrayBuffer}
 */
export function encodeWaveformBinary(meta, planar) {
  const channels = meta.channelCodes.length;
  const samples = planar.length / channels;
  if (!Number.isInteger(samples) || samples <= 0) {
    throw new Error(`wave-codec: 非法平面数组长度 ${planar.length} / channels=${channels}`);
  }
  const total = WAVE_HEADER_BYTES + planar.byteLength;
  const buffer = new ArrayBuffer(total);
  const dv = new DataView(buffer);
  const magicBytes = textEncoder.encode(WAVE_MAGIC);
  new Uint8Array(buffer, 0, 8).set(magicBytes);
  dv.setUint8(8, WAVE_FORMAT_VERSION);
  dv.setUint8(9, 0);
  dv.setUint32(10, meta.seed >>> 0, true);
  dv.setUint32(14, meta.fs >>> 0, true);
  dv.setUint16(18, channels, true);
  dv.setUint32(20, samples >>> 0, true);
  writeFixedAscii(dv, 24, STATION_CODE_BYTES, meta.stationCode);
  for (let c = 0; c < channels; c++) {
    writeFixedAscii(dv, 40 + c * CHANNEL_CODE_BYTES, CHANNEL_CODE_BYTES, meta.channelCodes[c]);
  }
  //  planar 为小端主机序时直接按 Float32 拷贝；本项目运行环境均为小端。
  const out = new Float32Array(buffer, WAVE_HEADER_BYTES, planar.length);
  out.set(planar);
  return buffer;
}

/**
 * 解析波形容器。返回的 data 是底层 ArrayBuffer 上的只读语义视图，
 * 调用方不得写入（本项目约定 raw 缓冲只读，供叠加回放与逐点核验复用）。
 * @param {ArrayBuffer} buffer
 */
export function decodeWaveformBinary(buffer) {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new Error('wave-codec: 期望 ArrayBuffer');
  }
  const dv = new DataView(buffer);
  if (buffer.byteLength < WAVE_HEADER_BYTES) throw new Error('wave-codec: 缓冲区小于头长');
  const magic = textDecoder.decode(new Uint8Array(buffer, 0, 8));
  if (magic !== WAVE_MAGIC) throw new Error(`wave-codec: magic 不匹配 "${magic}"`);
  const version = dv.getUint8(8);
  if (version !== WAVE_FORMAT_VERSION) throw new Error(`wave-codec: 不支持版本 ${version}`);
  const seed = dv.getUint32(10, true);
  const fs = dv.getUint32(14, true);
  const channels = dv.getUint16(18, true);
  const samples = dv.getUint32(20, true);
  const stationCode = readFixedAscii(dv, 24, STATION_CODE_BYTES);
  const channelCodes = [];
  for (let c = 0; c < channels; c++) {
    channelCodes.push(readFixedAscii(dv, 40 + c * CHANNEL_CODE_BYTES, CHANNEL_CODE_BYTES));
  }
  const expected = WAVE_HEADER_BYTES + channels * samples * 4;
  if (buffer.byteLength < expected) {
    throw new Error(`wave-codec: 数据长度不足 ${buffer.byteLength} < ${expected}`);
  }
  const data = new Float32Array(buffer, WAVE_HEADER_BYTES, channels * samples);
  return { seed, fs, channels, samples, stationCode, channelCodes, data, buffer };
}
