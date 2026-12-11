// 台网采样集合成器（单机启动时由 server/main.js 调用一次）。
// 全部台站/通道序列由固定种子经确定性 PRNG 动态合成，仓内不保存任何数据文件，
// 更不存在打包编译产出；每次启动得到同一份台网采样集，三处检验共用。
//
// 模型：每站 6 通道（宽频三分量 HHZ/HHN/HHE + 短周期三分量 SHZ/SHN/SHE），
// 采样率 100 Hz，每通道 6144~16384 点（数千量级）。
// 信号 = 背景地脉动（有色噪声）+ 文化干扰单频 + 合成 P 波（阻尼正弦子波，
// 各通道带微小移动时差与增益/极性）+ 较晚的 S 波 + 偶发事后尖峰。

import { mulberry32 } from '../public/analysis/dsp.js';

export const FIXED_SEED = 20261211; // 固定种子：2026-12-11 演练日

export const CHANNEL_CODES = ['HHZ', 'HHN', 'HHE', 'SHZ', 'SHN', 'SHE'];

/**
 * 台站目录（顺序即名录展示顺序）。
 * samples 刻意拉开量级，使“旧站算得慢”在历史复现页中可自然发生。
 * refChannel=2 为 HHZ，台站级拾取以该通道为准。
 */
export const STATIONS = Object.freeze([
  {
    id: 'BL-01', code: 'BL01', name: '北岭台', region: '北岭山区',
    lat: 30.128, lon: 118.442, fs: 100, samples: 16384, refChannel: 2,
    arrivalSec: 34.6, f0: 6.2, note: '十六千点长序列，历史慢算站',
  },
  {
    id: 'XP-02', code: 'XP02', name: '西坡台', region: '西坡断裂带',
    lat: 30.205, lon: 118.301, fs: 100, samples: 8192, refChannel: 2,
    arrivalSec: 27.8, f0: 7.4, note: '演练中置标定检修',
  },
  {
    id: 'ZT-03', code: 'ZT03', name: '中台台', region: '中台镇',
    lat: 30.071, lon: 118.519, fs: 100, samples: 12288, refChannel: 2,
    arrivalSec: 41.2, f0: 5.6, note: '中长序列',
  },
  {
    id: 'DY-04', code: 'DY04', name: '东翼台', region: '东翼矿区',
    lat: 30.154, lon: 118.688, fs: 100, samples: 6144, refChannel: 2,
    arrivalSec: 22.4, f0: 8.1, note: '正常观测且有签发额度的对照台站',
  },
  {
    id: 'NY-05', code: 'NY05', name: '南峪台', region: '南峪河谷',
    lat: 29.982, lon: 118.407, fs: 100, samples: 8192, refChannel: 2,
    arrivalSec: 31.9, f0: 6.8, note: '标准序列',
  },
  {
    id: 'GK-06', code: 'GK06', name: '关口台', region: '关口垭口',
    lat: 30.244, lon: 118.566, fs: 100, samples: 10240, refChannel: 2,
    arrivalSec: 38.5, f0: 7.0, note: '万点序列',
  },
]);

// 六通道相对参考分量的 P 波移动时差（秒）与增益/极性
const CH_MOVEOUT_SEC = [-0.16, -0.08, 0.0, 0.05, 0.12, 0.19];
const CH_GAIN = [1.18, 0.92, 1.35, 0.86, 0.74, 0.95];
const CH_POLARITY = [1, -1, 1, 1, -1, 1];

function gaussian(rng) {
  // 四个均匀分布之和中心化后缩放为近似 N(0,1)
  return (rng() + rng() + rng() + rng() - 2) * Math.sqrt(3);
}

/**
 * 合成单站六通道平面序列。
 * @returns {{meta:object, data:Float32Array, truth:Array<{channel:number,code:string,sample:number,timeSec:number}>}}
 */
export function synthesizeStation(station, seed = FIXED_SEED) {
  const { fs, samples: n } = station;
  const channels = CHANNEL_CODES.length;
  const data = new Float32Array(channels * n);
  const truth = [];
  const dt = 1 / fs;

  for (let c = 0; c < channels; c++) {
    // 每通道独立但确定性的随机流
    const channelSeed = (seed ^ Math.imul(station.id.charCodeAt(0) * 7919 + station.id.charCodeAt(1) * 104729, 2654435761)
      ^ Math.imul(c + 1, 0x9e3779b1)) >>> 0;
    const rng = mulberry32(channelSeed);

    // 背景地脉动：白噪声经一阶低通着色（截止约 7~10 Hz，逐通道略异）
    const noiseCut = 7 + rng() * 3;
    const a = Math.exp((-2 * Math.PI * noiseCut) / fs); // 一阶低通系数
    let colored = 0;
    const noiseAmp = 0.32 + rng() * 0.18;

    // 文化干扰单频
    const hum1Freq = 12.5 + (rng() - 0.5) * 0.4;
    const hum1Phase = rng() * Math.PI * 2;
    const hum2Freq = 24.0 + (rng() - 0.5) * 0.6;
    const hum2Phase = rng() * Math.PI * 2;

    const t0 = station.arrivalSec + CH_MOVEOUT_SEC[c];
    const pSample = Math.max(1, Math.round(t0 * fs));
    const f0 = station.f0 + (c - 2.5) * 0.35;
    const pAmp = 2.8 + rng() * 0.7;
    const sDelay = 3.1 + rng() * 0.5;
    const sSample = Math.round((t0 + sDelay) * fs);
    const sF = f0 * 0.62;
    const sTau = 0.55;

    // 事后尖峰（落在 P 之后 6s 以上，不干扰初至）
    const spikeSample = Math.min(n - 20, pSample + Math.round((6.5 + rng() * 3) * fs));
    const spikeAmp = 2.6 + rng() * 1.2;

    const offset = c * n;
    for (let i = 0; i < n; i++) {
      const t = i * dt;
      const white = gaussian(rng);
      colored = a * colored + (1 - a) * white;
      let v = noiseAmp * colored * 2.2;
      v += 0.16 * Math.sin(2 * Math.PI * hum1Freq * t + hum1Phase);
      v += 0.07 * Math.sin(2 * Math.PI * hum2Freq * t + hum2Phase);

      // P 波：快速起振 + 指数短衰减的阻尼正弦子波，初至清晰可拾
      const xp = t - t0;
      if (xp > -0.3 && xp < 3.0) {
        const attack = xp < 0 ? Math.exp(xp / 0.025) : 1; // 25ms 快速起振
        const decay = xp >= 0 ? Math.exp(-xp / 0.22) : 1;  // 主脉冲约 0.22s 衰减
        const env = attack * decay;
        v += CH_POLARITY[c] * CH_GAIN[c] * pAmp * env * Math.sin(2 * Math.PI * f0 * xp);
        // 弱 P 尾波（长衰减、低幅度，不主导 AIC 分界）
        if (xp > 0) {
          v += CH_POLARITY[c] * CH_GAIN[c] * pAmp * 0.16
            * Math.exp(-xp / 0.9) * Math.sin(2 * Math.PI * f0 * 0.72 * xp + 0.7);
        }
      }
      // S 波（较晚、低频、幅度小）
      const xs = t - (t0 + sDelay);
      if (xs > -1.5) {
        const envS = Math.exp(-(xs * xs) / (2 * sTau * sTau));
        const fadeS = xs < 0 ? Math.min(1, Math.exp(xs / 0.08)) : 1;
        v += CH_POLARITY[c] * CH_GAIN[c] * pAmp * 0.42 * envS * fadeS
          * Math.sin(2 * Math.PI * sF * xs);
      }
      // 尖峰（单样本）
      if (i === spikeSample) v += CH_POLARITY[c] * spikeAmp;

      data[offset + i] = v;
    }

    truth.push({
      channel: c,
      code: CHANNEL_CODES[c],
      sample: pSample,
      timeSec: Number((pSample / fs).toFixed(4)),
      spikeSample,
    });
  }

  return {
    meta: {
      ...station,
      stationCode: station.code,
      seed,
      channelCodes: CHANNEL_CODES,
      channels,
      // 兼容 analyzeStation 的 meta 形状
      fs,
      samples: n,
    },
    data,
    truth,
  };
}

/** 启动时合成整份台网采样集（内存驻留，不落盘）。 */
export function synthesizeNetwork(seed = FIXED_SEED) {
  const byId = new Map();
  const list = STATIONS.map((station) => {
    const synthesized = synthesizeStation(station, seed);
    byId.set(station.id, synthesized);
    return synthesized;
  });
  return { seed, stations: list, byId };
}
