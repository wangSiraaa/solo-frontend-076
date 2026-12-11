// 三处并行检验之「核心同集检验」：
// 直接导入服务端启动程序的固定种子合成器与浏览器 Worker 共用的 DSP/守卫/编解码，
// 在 Node 中对同一份台网采样集做：
//   1) 六站六通道滤波+拾取，并与合成时写入的真值到时对拍；
//   2) SessionGuard 乱序/错站消息裁决（零串台逻辑的纯逻辑证据）；
//   3) 二进制容器编解码往返一致性。
// 可独立运行：node scripts/check-core.mjs

import { synthesizeNetwork, FIXED_SEED, STATIONS } from '../server/seed.js';
import { analyzeStation, DEFAULT_FILTER_PARAMS, REFINED_FILTER_PARAMS } from '../public/analysis/dsp.js';
import { SessionGuard } from '../public/analysis/session-guard.js';
import { encodeWaveformBinary, decodeWaveformBinary } from '../public/analysis/wave-codec.js';

export function runCoreChecks() {
  const checks = [];
  const record = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });

  // ---------- 1. 固定种子可复现 ----------
  const netA = synthesizeNetwork(FIXED_SEED);
  const netB = synthesizeNetwork(FIXED_SEED);
  let seedIdentical = true;
  for (const st of STATIONS) {
    const a = netA.byId.get(st.id).data;
    const b = netB.byId.get(st.id).data;
    if (a.length !== b.length) { seedIdentical = false; break; }
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { seedIdentical = false; break; }
  }
  record('固定种子两次合成逐样本一致', seedIdentical, { seed: FIXED_SEED, stations: STATIONS.length });

  // ---------- 2. 滤波拾取 vs 真值 ----------
  const pickRows = [];
  let allRefWithin = true;
  let allChWithin = true;
  const TOL_REF_SEC = 0.25;
  const TOL_CH_SEC = 0.4;
  for (const station of STATIONS) {
    const synth = netA.byId.get(station.id);
    const result = analyzeStation(synth.data, synth.meta, DEFAULT_FILTER_PARAMS);
    const truthRef = synth.truth[station.refChannel];
    const sp = result.stationPick;
    const refErr = sp?.sample >= 0 ? Math.abs(sp.sample - truthRef.sample) / synth.meta.fs : null;
    const refOk = refErr != null && refErr <= TOL_REF_SEC;
    if (!refOk) allRefWithin = false;

    const chErrors = synth.truth.map((t) => {
      const p = result.picks[t.channel];
      const err = p?.sample >= 0 ? Math.abs(p.sample - t.sample) / synth.meta.fs : null;
      return { code: t.code, truth: t.timeSec, pick: p?.timeSec ?? null, errSec: err == null ? null : Number(err.toFixed(3)), detected: p?.detected ?? false };
    });
    if (chErrors.some((e) => e.errSec == null || e.errSec > TOL_CH_SEC)) allChWithin = false;

    // v2 精修参数也必须稳定检出
    const refined = analyzeStation(synth.data, synth.meta, REFINED_FILTER_PARAMS);
    const refinedOk = refined.stationPick?.sample >= 0;

    pickRows.push({
      station: `${station.name} ${station.id}`,
      samples: station.samples,
      truthRefTime: truthRef.timeSec,
      pickedRefTime: sp?.timeSec ?? null,
      refErrorSec: refErr == null ? null : Number(refErr.toFixed(3)),
      refWithinTol: refOk,
      maxChannelErrorSec: Math.max(...chErrors.map((e) => e.errSec ?? 99)),
      refinedDetected: refinedOk,
      workerComputeProxy: undefined,
      channels: chErrors,
    });
    record(`拾取对拍 ${station.id}（参考通道 ${truthRef.code}）`, refOk && refinedOk, {
      truthSec: truthRef.timeSec, pickedSec: sp?.timeSec ?? null, errorSec: refErr,
      tolSec: TOL_REF_SEC, refinedDetected: refinedOk,
    });
  }
  record('全部台站参考通道拾取误差 ≤ 0.25s', allRefWithin, { rows: pickRows.map((r) => ({ station: r.station, err: r.refErrorSec })) });
  record('全部 36 通道拾取误差 ≤ 0.40s 且全部检出', allChWithin, {
    maxErrors: pickRows.map((r) => ({ station: r.station, max: r.maxChannelErrorSec })),
  });

  // ---------- 3. SessionGuard 乱序裁决 ----------
  const g = new SessionGuard();
  const eBl = g.open('BL-01');   // 用户先点北岭
  const eDy = g.open('DY-04');   // 立刻快切东翼
  const staleBlAccepted = g.accept({ epoch: eBl, stationId: 'BL-01' }); // 北岭慢结果晚到
  const dyAccepted = g.accept({ epoch: eDy, stationId: 'DY-04' });      // 东翼结果
  const wrongStation = g.accept({ epoch: eDy, stationId: 'BL-01' });    // 同纪元错站
  const guardOk = eBl === 1 && eDy === 2 && staleBlAccepted === false
    && dyAccepted === true && wrongStation === false && g.droppedStale === 2 && g.committed === 1;
  record('纪元守卫：旧纪元/错站回包丢弃，当前会话提交', guardOk, g.snapshot());

  // 模拟三次快切 + 三条乱序回包（最后到的不是最后点的站）
  const g2 = new SessionGuard();
  const seq = ['XP-02', 'ZT-03', 'GK-06'].map((id) => ({ id, e: g2.open(id) }));
  const outcomes = [
    g2.accept({ epoch: seq[2].e, stationId: 'GK-06' }), // 最新先回
    g2.accept({ epoch: seq[0].e, stationId: 'XP-02' }), // 最旧晚到
    g2.accept({ epoch: seq[1].e, stationId: 'ZT-03' }), // 中间晚到
  ];
  record('三连切乱序回包仅最新会话可提交', outcomes[0] === true && outcomes[1] === false && outcomes[2] === false
    && g2.currentStationId === 'GK-06' && g2.droppedStale === 2, g2.snapshot());

  // ---------- 4. 二进制编解码往返 ----------
  const synth = netA.byId.get('DY-04');
  const buf = encodeWaveformBinary(synth.meta, synth.data);
  const decoded = decodeWaveformBinary(buf);
  let codecOk = decoded.seed === FIXED_SEED && decoded.fs === 100 && decoded.channels === 6
    && decoded.samples === synth.meta.samples && decoded.stationCode === 'DY04'
    && decoded.channelCodes.join(',') === 'HHZ,HHN,HHE,SHZ,SHN,SHE';
  let maxDiff = 0;
  for (let i = 0; i < synth.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(decoded.data[i] - synth.data[i]));
  // Float32 往返精度
  codecOk = codecOk && maxDiff === 0;
  record('波形容器编码/解码逐样本往返一致', codecOk, { bytes: buf.byteLength, maxDiff });

  const passed = checks.every((c) => c.ok);
  return {
    suite: 'core',
    passed,
    seed: FIXED_SEED,
    checks,
    pickRows,
  };
}

// CLI 直接运行
if (import.meta.url === `file://${process.argv[1]}`) {
  const result = runCoreChecks();
  for (const c of result.checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!c.ok) console.log('       detail:', JSON.stringify(c.detail));
  }
  console.log('\n台站拾取对拍（参考 HHZ）：');
  for (const r of result.pickRows) {
    console.log(`  ${r.station.padEnd(16)} truth=${r.truthRefTime.toFixed(3)}s pick=${r.pickedRefTime?.toFixed(3) ?? '—'}s err=${r.refErrorSec ?? '—'}s maxChErr=${r.maxChannelErrorSec.toFixed(3)}s`);
  }
  console.log(`\n核心检验 ${result.passed ? '全部通过 ✅' : '存在失败 ❌'}（${result.checks.length} 项）`);
  process.exit(result.passed ? 0 : 1);
}
