// 【历史缺陷复现专用】早年实现：窗口 sinc FIR 直接卷积。
// 与生产路径的 IIR biquad（O(N)、毫秒级）不同，这里刻意保留
// 教科书式朴素直接卷积 O(N*T)，用于在对照检验中还原“主线程同步滤波僵死几十毫秒”。
// 仅被 /legacy 复现页与其 Worker 使用，生产分析台不引用本文件。

/** Hamming 窗低通 FIR 核（截止频率按奈奎斯特归一），系数归一化直流增益为 1。 */
export function lowpassKernel(fs, cutoffHz, taps) {
  if (taps % 2 === 0) taps += 1;
  const m = (taps - 1) / 2;
  const fc = cutoffHz / (fs / 2);
  const k = new Float64Array(taps);
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - m;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * fc * x) / (Math.PI * fc * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (taps - 1)); // Hamming
    k[n] = 2 * fc * sinc * w;
    sum += k[n];
  }
  for (let n = 0; n < taps; n++) k[n] /= sum;
  return k;
}

/** 带通核 = 高截止低通核 - 低截止低通核（谱相减得到通带）。 */
export function bandpassKernel(fs, lowHz, highHz, taps = 331) {
  const kh = lowpassKernel(fs, highHz, taps);
  const kl = lowpassKernel(fs, lowHz, taps);
  const k = new Float64Array(taps);
  for (let i = 0; i < taps; i++) k[i] = kh[i] - kl[i];
  return k;
}

/** 朴素直接卷积（边界零填充），不做任何频域/分块优化。 */
export function naiveConvolve(input, kernel) {
  const n = input.length;
  const t = kernel.length;
  const m = (t - 1) / 2;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let j = 0; j < t; j++) {
      const src = i + j - m;
      if (src >= 0 && src < n) acc += input[src] * kernel[j];
    }
    out[i] = acc;
  }
  return out;
}

/** 对六通道平面序列逐通道朴素 FIR 带通，返回新平面 Float32Array 与每通道耗时。 */
export function naiveBandpassPlanar(planar, meta, { lowHz = 1.5, highHz = 18, taps = 331 } = {}) {
  const { fs, channels, samples } = meta;
  const kernel = bandpassKernel(fs, lowHz, highHz, taps);
  const out = new Float32Array(planar.length);
  const perChannelMs = [];
  const t0 = performance.now?.() ?? Date.now();
  for (let c = 0; c < channels; c++) {
    const tc = performance.now?.() ?? Date.now();
    const raw = planar.subarray(c * samples, c * samples + samples);
    const filt = naiveConvolve(raw, kernel);
    out.set(filt, c * samples);
    perChannelMs.push(Number(((performance.now?.() ?? Date.now()) - tc).toFixed(2)));
  }
  return {
    filtered: out,
    kernelTaps: taps,
    totalMs: Number(((performance.now?.() ?? Date.now()) - t0).toFixed(2)),
    perChannelMs,
    ops: channels * samples * taps,
  };
}
