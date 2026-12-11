// 后台滤波寻相 Worker。
// 数据交接策略（本项目刻意选择“结构化拷贝”而非 Transferable 所有权移交）：
//  - 主线程把 planar Float32Array 随消息结构化克隆进来，发送方保留原始只读缓冲，
//    可继续做多通道叠加回放与逐点核验；
//  - Worker 在独立线程完成 8 阶带通 + STA/LTA + AIC 拾取，回传 filtered 副本与拾取；
//  - 所有消息带 jobId/epoch/stationId，主线程 SessionGuard 做最终归属裁决。
// 规模：单站最多 6*16384*4 ≈ 393 KB，克隆拷贝的毫秒级开销远小于视图复用收益。

import { analyzeStation } from './dsp.js';

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'analyze') return;
  const { jobId, epoch, stationId, wave, params } = msg;
  const started = (self.performance?.now?.() ?? Date.now());
  try {
    const planar = wave.data; // 结构化克隆后是本 Worker 私有的 Float32Array
    const meta = {
      fs: wave.fs,
      channels: wave.channels,
      samples: wave.samples,
      channelCodes: wave.channelCodes,
    };
    const result = analyzeStation(planar, meta, params);
    const elapsedMs = Number(((self.performance?.now?.() ?? Date.now()) - started).toFixed(2));
    // filtered 作为普通 TypedArray 回传 => 结构化克隆拷贝；不使用 transfer，
    // 主线程拿到的是独立留存的只读快照缓冲。
    self.postMessage({
      type: 'result',
      jobId,
      epoch,
      stationId,
      ok: true,
      elapsedMs,
      filtered: result.filtered,
      picks: result.picks,
      stationPick: result.stationPick,
      params: result.params,
    });
  } catch (err) {
    self.postMessage({
      type: 'result',
      jobId,
      epoch,
      stationId,
      ok: false,
      error: String(err?.message ?? err),
    });
  }
};
