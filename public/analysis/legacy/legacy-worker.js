// 【历史缺陷复现】无纪元守卫的后台 Worker：每切一台站就新建一个 Worker，
// 各自跑朴素 FIR；回包不带可裁决的会话归属（页面收到就无条件覆写面板）。
import { naiveBandpassPlanar } from './naive-dsp.js';
import { pickFirstArrival, DEFAULT_FILTER_PARAMS } from '../dsp.js';

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'legacy-analyze') return;
  const { jobId, stationId, wave, paceMs = 0, taps = 331 } = msg;
  if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs)); // 复现用确定性慢调度
  const started = performance.now();
  try {
    const { filtered, totalMs, kernelTaps } = naiveBandpassPlanar(wave.data, wave, { taps });
    const picks = [];
    for (let c = 0; c < wave.channels; c++) {
      const ch = filtered.subarray(c * wave.samples, c * wave.samples + wave.samples);
      picks.push(pickFirstArrival(ch, wave.fs, DEFAULT_FILTER_PARAMS));
    }
    self.postMessage({
      type: 'legacy-result',
      jobId,
      stationId,
      ok: true,
      filtered,
      picks,
      firMs: totalMs,
      kernelTaps,
      wallMs: Number((performance.now() - started).toFixed(2)),
    });
  } catch (err) {
    self.postMessage({ type: 'legacy-result', jobId, stationId, ok: false, error: String(err?.message ?? err) });
  }
};
