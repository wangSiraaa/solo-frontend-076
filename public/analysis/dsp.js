// 波形处理与初至拾取（同构 ESM：浏览器 Module Worker 与 Node 启动程序共用）。
// 现代路径：IIR 级联 biquad 带通（O(N)）+ RMS 前缀和 STA/LTA + Maeda AIC 精修。
// 历史缺陷复现页另有一份朴素 FIR 直接卷积（见 legacy/naive-dsp.js），不在本文件。

export const DEFAULT_FILTER_PARAMS = Object.freeze({
  lowHz: 1.5,
  highHz: 18,
  biquadStages: 2, // 高通/低通各 2 节 => 每侧 4 阶，整带通 8 阶
  staSec: 0.25,
  ltaSec: 5.0,
  triggerRatio: 2.3,
  holdSamples: 2,
  // AIC 窗口紧贴触发点：过宽时双段 AIC 会把强脉冲结束处误判为分界
  aicBeforeSec: 0.2,
  aicAfterSec: 0.25,
});

export const REFINED_FILTER_PARAMS = Object.freeze({
  ...DEFAULT_FILTER_PARAMS,
  lowHz: 2.0,
  highHz: 16,
  staSec: 0.2,
  ltaSec: 4.0,
  triggerRatio: 2.5,
  aicBeforeSec: 0.15,
  aicAfterSec: 0.25,
});

// ---------- 确定性随机（供合成与测试复用，DSP 本身不依赖随机） ----------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Butterworth 级联 biquad 带通 ----------

/**
 * 生成一组 RBJ Cookbook biquad 系数（Q=1/sqrt(2) 的 Butterworth 节）。
 * type: 'highpass' | 'lowpass'
 */
export function butterworthSection(type, fs, cutoffHz) {
  const omega = (2 * Math.PI * cutoffHz) / fs;
  const cosW = Math.cos(omega);
  const sinW = Math.sin(omega);
  const q = Math.SQRT1_2;
  const alpha = sinW / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') {
    b0 = (1 - cosW) / 2;
    b1 = 1 - cosW;
    b2 = (1 - cosW) / 2;
  } else {
    b0 = (1 + cosW) / 2;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) / 2;
  }
  a0 = 1 + alpha;
  a1 = -2 * cosW;
  a2 = 1 - alpha;
  return {
    b0: b0 / a0, b1: b1 / a0, b2: b2 / a0,
    a1: a1 / a0, a2: a2 / a0,
  };
}

/** 构造带通级联节列表：先高通去低频漂移，再低通去高频噪声。 */
export function designBandpass(fs, lowHz, highHz, stages = 2) {
  const sections = [];
  for (let s = 0; s < stages; s++) {
    sections.push(butterworthSection('highpass', fs, lowHz));
    sections.push(butterworthSection('lowpass', fs, highHz));
  }
  return sections;
}

/** 转置直接 II 型级联滤波，输出新 Float32Array（不修改输入）。 */
export function applySections(input, sections) {
  const n = input.length;
  let src = input;
  for (const sec of sections) {
    const dst = new Float32Array(n);
    let z1 = 0;
    let z2 = 0;
    const { b0, b1, b2, a1, a2 } = sec;
    for (let i = 0; i < n; i++) {
      const x = src[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      dst[i] = y;
    }
    src = dst;
  }
  return src;
}

export function bandpassChannel(input, fs, params = DEFAULT_FILTER_PARAMS) {
  const sections = designBandpass(fs, params.lowHz, params.highHz, params.biquadStages ?? 2);
  return applySections(input, sections);
}

// ---------- STA/LTA（RMS，前缀和 O(N)） ----------

/**
 * 返回与输入等长的 STA/LTA RMS 比值曲线；
 * i < ltaSamples 的位置填 0（长窗未填满）。
 */
export function staLtaRatio(x, fs, staSec = 0.5, ltaSec = 5.0) {
  const n = x.length;
  const nSta = Math.max(1, Math.round(staSec * fs));
  const nLta = Math.max(nSta + 1, Math.round(ltaSec * fs));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + x[i] * x[i];
  const ratio = new Float32Array(n);
  for (let i = nLta; i < n; i++) {
    const staStart = i - nSta;
    const staSum = prefix[i] - prefix[staStart];
    const ltaSum = prefix[i] - prefix[i - nLta];
    const staRms = Math.sqrt(staSum / nSta);
    const ltaRms = Math.sqrt(ltaSum / nLta);
    ratio[i] = ltaRms > 1e-12 ? staRms / ltaRms : 0;
  }
  return ratio;
}

// ---------- Maeda AIC 初至精修 ----------

/**
 * 在触发点附近窗口内用 Maeda (1999) AIC 求最小点。
 * 对每个候选分界 k，前后两段分别用各自均值计算方差（平方和前缀 O(W)）：
 *   AIC(k) = k·ln σ²₁ + (W-k)·ln σ²₂
 * AIC 最小处即“噪声段→信号段”的统计突变点，贴近真实初至。
 */
export function aicRefine(x, triggerSample, fs, beforeSec, afterSec) {
  const n = x.length;
  const before = Math.round(beforeSec * fs);
  const after = Math.round(afterSec * fs);
  const w0 = Math.max(2, triggerSample - before);
  const w1 = Math.min(n - 2, triggerSample + after);
  const w = w1 - w0 + 1;
  if (w < 12) return triggerSample;

  const prefX = new Float64Array(w + 1);
  const prefX2 = new Float64Array(w + 1);
  for (let k = 0; k < w; k++) {
    const v = x[w0 + k];
    prefX[k + 1] = prefX[k] + v;
    prefX2[k + 1] = prefX2[k] + v * v;
  }
  const totalSum = prefX[w];
  const totalSq = prefX2[w];

  let bestK = Math.round(w * 0.25);
  let bestAic = Infinity;
  // k 为前段样本数（1..w-1）；跳过两端过短分段
  for (let k = 2; k < w - 2; k++) {
    const len1 = k;
    const len2 = w - k;
    const mean1 = prefX[k] / len1;
    const mean2 = (totalSum - prefX[k]) / len2;
    const var1 = prefX2[k] / len1 - mean1 * mean1;
    const var2 = (totalSq - prefX2[k]) / len2 - mean2 * mean2;
    if (var1 <= 1e-12 || var2 <= 1e-12) continue;
    const aic = len1 * Math.log(var1) + len2 * Math.log(var2);
    if (aic < bestAic) {
      bestAic = aic;
      bestK = k;
    }
  }
  return w0 + bestK;
}

/**
 * 单通道初至拾取：STA/LTA 触发 + 连续 hold 确认 + AIC 精修。
 * @returns {{sample:number, timeSec:number, triggerSample:number, ratioPeak:number, confidence:number}|null}
 */
export function pickFirstArrival(filtered, fs, params = DEFAULT_FILTER_PARAMS) {
  const ratio = staLtaRatio(filtered, fs, params.staSec, params.ltaSec);
  const hold = params.holdSamples ?? 3;
  let trigger = -1;
  let run = 0;
  for (let i = 0; i < ratio.length; i++) {
    if (ratio[i] >= params.triggerRatio) {
      run++;
      if (run >= hold) {
        trigger = i - hold + 1;
        break;
      }
    } else {
      run = 0;
    }
  }
  if (trigger < 0) return null;

  // 触发后 1 秒内的比值峰值用于置信度
  const peakEnd = Math.min(ratio.length, trigger + Math.round(1.0 * fs));
  let ratioPeak = 0;
  for (let i = trigger; i < peakEnd; i++) if (ratio[i] > ratioPeak) ratioPeak = ratio[i];

  const sample = aicRefine(
    filtered, trigger, fs,
    params.aicBeforeSec ?? 0.6,
    params.aicAfterSec ?? 1.6,
  );
  const excess = Math.max(0, ratioPeak - params.triggerRatio);
  const confidence = Math.max(0.35, Math.min(0.99, 0.55 + excess / 6));
  return {
    sample,
    timeSec: sample / fs,
    triggerSample: trigger,
    ratioPeak,
    confidence: Number(confidence.toFixed(3)),
  };
}

/**
 * 对一座台站的平面多通道序列执行全流程。
 * @param {Float32Array} planar 长度 channels*samples（不修改）
 * @param {{fs:number, channels:number, samples:number, channelCodes:string[]}} meta
 */
export function analyzeStation(planar, meta, params = DEFAULT_FILTER_PARAMS) {
  const { fs, channels, samples, channelCodes } = meta;
  const filtered = new Float32Array(planar.length);
  const picks = [];
  for (let c = 0; c < channels; c++) {
    const offset = c * samples;
    const rawCh = planar.subarray(offset, offset + samples);
    const filtCh = bandpassChannel(rawCh, fs, params);
    filtered.set(filtCh, offset);
    const pick = pickFirstArrival(filtCh, fs, params);
    picks.push({
      channel: c,
      code: channelCodes[c] ?? `CH${c + 1}`,
      ...(pick ?? { sample: -1, timeSec: null, triggerSample: -1, ratioPeak: 0, confidence: 0 }),
      detected: !!pick,
    });
  }
  // 台站级震相拾取：取参考分量（第 3 通道 HHZ / 索引 2）；
  // 若参考通道未检出，则退化为所有有效通道的中位样本。
  let stationPick = picks[Math.min(2, picks.length - 1)];
  if (!stationPick?.detected) {
    const valid = picks.filter((p) => p.detected).map((p) => p.sample).sort((a, b) => a - b);
    if (valid.length) {
      const mid = valid[Math.floor(valid.length / 2)];
      const rep = picks.find((p) => p.sample === mid) ?? picks[0];
      stationPick = { ...rep, code: 'MEDIAN', channel: -1 };
    } else {
      stationPick = null;
    }
  }
  return { filtered, picks, stationPick, params: { ...params } };
}
