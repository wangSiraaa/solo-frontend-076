// 【历史缺陷复现页逻辑】
// Case A：预取全部波形后，点击台站在主线程调用朴素 FIR（同步阻塞事件调用栈）。
// Case B：每次切换新建无守卫 Worker，回包无条件覆写面板，制造旧站晚到串台。
// 本文件只服务于对照检验；生产路径是 /assets/entry.js + /analysis/waveform-view.js。

import { decodeWaveformBinary } from '../wave-codec.js';
import { naiveBandpassPlanar } from './naive-dsp.js';
import { pickFirstArrival, DEFAULT_FILTER_PARAMS } from '../dsp.js';

const params = new URLSearchParams(location.search);
const initialCase = params.get('case') === 'stale' ? 'stale' : 'block';

const waves = new Map(); // stationId -> decoded wave
let stationList = [];
const longTasks = [];
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) longTasks.push({ duration: Number(e.duration.toFixed(2)), start: e.startTime });
  }).observe({ entryTypes: ['longtask'] });
} catch { /* 旧浏览器无 LongTask */ }

// ---------- 极简多通道 trace 绘制（复现页用） ----------
const TRACE_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#f87171', '#22d3ee'];
function drawTrace(canvas, wave, filtered, title, subtitle = '') {
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 900;
  const h = canvas.clientHeight || 420;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0a111d'; ctx.fillRect(0, 0, w, h);
  const padL = 64, padR = 14, padT = 30, padB = 24;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const n = wave.samples, C = wave.channels, rowH = plotH / C;
  ctx.font = '600 13px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillStyle = '#e6edf7'; ctx.fillText(title, padL, 8);
  ctx.font = '11px monospace'; ctx.fillStyle = '#f87171'; ctx.textAlign = 'right';
  ctx.fillText(subtitle, w - padR, 10);
  for (let c = 0; c < C; c++) {
    const top = padT + c * rowH, cy = top + rowH / 2, amp = rowH / 2 - 10;
    const arr = filtered.subarray(c * n, c * n + n);
    let scale = 1e-6;
    for (let i = 0; i < n; i += 2) { const a = Math.abs(arr[i]); if (a > scale) scale = a; }
    ctx.strokeStyle = 'rgba(148,178,220,0.2)';
    ctx.beginPath(); ctx.moveTo(padL, cy); ctx.lineTo(padL + plotW, cy); ctx.stroke();
    ctx.fillStyle = TRACE_COLORS[c]; ctx.font = '700 10px monospace'; ctx.textAlign = 'right';
    ctx.textBaseline = 'middle'; ctx.fillText(wave.channelCodes[c] ?? `CH${c + 1}`, padL - 8, cy);
    ctx.strokeStyle = TRACE_COLORS[c]; ctx.lineWidth = 1;
    const cols = Math.floor(plotW);
    ctx.beginPath();
    for (let col = 0; col < cols; col++) {
      const i0 = Math.floor((col / cols) * n), i1 = Math.max(i0 + 1, Math.floor(((col + 1) / cols) * n));
      let mn = Infinity, mx = -Infinity;
      for (let i = i0; i < i1 && i < n; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      const x = padL + col + 0.5;
      ctx.moveTo(x, cy - (mx / scale) * amp);
      ctx.lineTo(x, cy - (mn / scale) * amp);
    }
    ctx.stroke();
  }
}

// ---------- Tab 切换 ----------
function activateCase(name) {
  document.querySelectorAll('[data-case-tab]').forEach((b) =>
    b.classList.toggle('active', b.getAttribute('data-case-tab') === name));
  document.querySelectorAll('[data-case-panel]').forEach((p) =>
    p.classList.toggle('active', p.getAttribute('data-case-panel') === name));
}
document.querySelectorAll('[data-case-tab]').forEach((b) => {
  b.addEventListener('click', () => activateCase(b.getAttribute('data-case-tab')));
});
activateCase(initialCase);

function p90(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)].toFixed(2));
}

// ---------- Case A：主线程同步 ----------
const blockRuns = [];
const blockMetricsEl = document.getElementById('lg-block-metrics');
const blockCanvas = document.getElementById('legacy-canvas');
const blockNote = document.getElementById('lg-block-note');

function renderBlockMetrics(last) {
  const handlerMs = blockRuns.map((r) => r.handlerMs);
  const filterMs = blockRuns.map((r) => r.filterMs);
  const cells = [
    ['最近点击同步耗时', last ? `${last.handlerMs.toFixed(1)} ms` : '—', last && last.handlerMs > 16 ? 'bad' : 'good'],
    ['其中朴素 FIR', last ? `${last.filterMs.toFixed(1)} ms` : '—', 'bad'],
    ['点击耗时 P90', `${p90(handlerMs)} ms`, p90(handlerMs) > 16 ? 'bad' : 'good'],
    ['FIR 耗时 P90', `${p90(filterMs)} ms`, 'bad'],
    ['同步执行次数', String(blockRuns.length), ''],
    ['LongTask(>50ms)', String(longTasks.length), longTasks.length ? 'bad' : 'good'],
  ];
  blockMetricsEl.innerHTML = cells.map(([k, v, cls]) =>
    `<div class="lm-cell"><div class="lm-k">${k}</div><div class="lm-v ${cls}">${v}</div></div>`).join('');
}

function runBlock(stationId) {
  const wave = waves.get(stationId);
  if (!wave) throw new Error(`波形未预取：${stationId}`);
  const btn = document.querySelector(`[data-block-station="${stationId}"]`);
  document.querySelectorAll('[data-block-station]').forEach((b) => b.classList.toggle('active', b === btn));

  const handlerStart = performance.now();
  const { filtered, totalMs: filterMs, kernelTaps, ops } = naiveBandpassPlanar(wave.data, wave, { taps: 331 });
  const pickStart = performance.now();
  const picks = [];
  for (let c = 0; c < wave.channels; c++) {
    picks.push(pickFirstArrival(filtered.subarray(c * wave.samples, c * wave.samples + wave.samples), wave.fs, DEFAULT_FILTER_PARAMS));
  }
  const pickMs = performance.now() - pickStart;
  const renderStart = performance.now();
  const st = stationList.find((s) => s.id === stationId);
  drawTrace(blockCanvas, wave, filtered,
    `[主线程同步] ${st?.name ?? stationId} ${stationId}`,
    `朴素 FIR ${kernelTaps} 抽头 · ${(ops / 1e6).toFixed(1)}M 乘加 · FIR ${filterMs.toFixed(1)}ms · 拾取 ${pickMs.toFixed(1)}ms`);
  const renderMs = performance.now() - renderStart;
  const handlerMs = performance.now() - handlerStart;
  const run = {
    stationId, filterMs: Number(filterMs.toFixed(2)), pickMs: Number(pickMs.toFixed(2)),
    renderMs: Number(renderMs.toFixed(2)), handlerMs: Number(handlerMs.toFixed(2)),
    pickTime: picks[2]?.timeSec ?? null, at: Date.now(),
  };
  blockRuns.push(run);
  renderBlockMetrics(run);
  return run;
}

// ---------- Case B：无守卫异步覆写 ----------
const staleLog = [];
const staleState = { selectedId: null, panelId: null, crossTalk: 0, jobs: 0, active: 0 };
const staleCanvas = document.getElementById('legacy-canvas-stale');
const selectedEl = document.getElementById('lg-selected-id');
const panelEl = document.getElementById('lg-panel-id');
const crossEl = document.getElementById('lg-cross-count');
const logEl = document.getElementById('lg-ct-log');

function logLine(kind, text) {
  staleLog.push({ kind, text, at: new Date().toISOString().slice(11, 23) });
  const line = document.createElement('div');
  line.className = `ct-line ${kind === 'bad' ? 'ct-bad' : kind === 'ok' ? 'ct-ok' : ''}`;
  line.textContent = `[${staleLog.at(-1).at}] ${text}`;
  if (staleLog.length === 1) logEl.innerHTML = '';
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

function updateStaleAttribs() {
  selectedEl.textContent = staleState.selectedId ?? '—';
  panelEl.textContent = staleState.panelId ?? '—';
  crossEl.textContent = String(staleState.crossTalk);
  const panelBox = document.querySelector('[data-lg-panel]');
  panelBox.classList.toggle('panel-wrong', !!staleState.panelId && staleState.panelId !== staleState.selectedId);
}

function switchStale(stationId, opts = {}) {
  const wave = waves.get(stationId);
  if (!wave) return Promise.reject(new Error(`波形未预取：${stationId}`));
  staleState.selectedId = stationId;
  updateStaleAttribs();
  document.querySelectorAll('[data-stale-station]').forEach((b) =>
    b.classList.toggle('active', b.getAttribute('data-stale-station') === stationId));

  // 旧实现：每次切换新建 Worker（且不记录/校验会话纪元）
  const worker = new Worker('/analysis/legacy/legacy-worker.js', { type: 'module' });
  const jobId = ++staleState.jobs;
  staleState.active += 1;
  logLine('info', `点击切换 → 选中 ${stationId}，新建 Worker#${jobId}${opts.paceMs ? `，调度延迟 ${opts.paceMs}ms` : ''}`);

  return new Promise((resolve) => {
    worker.onmessage = (ev) => {
      const msg = ev.data;
      worker.terminate();
      staleState.active -= 1;
      if (!msg?.ok) { logLine('bad', `${stationId} 作业失败：${msg?.error}`); resolve(null); return; }
      // ★ 缺陷核心：不校验结果归属，收到就无条件覆写面板
      const returnedId = msg.stationId;
      const beforeSelected = staleState.selectedId;
      staleState.panelId = returnedId;
      drawTrace(staleCanvas, wave /* 注意：这里用的是回包对应站的 wave 更准确 */, msg.filtered,
        `[无守卫覆写] 面板被 ${returnedId} 的结果定格`,
        `FIR ${msg.firMs}ms · Worker 墙钟 ${msg.wallMs}ms`);
      if (returnedId !== beforeSelected) {
        staleState.crossTalk += 1;
        logLine('bad', `串台覆写！旧站 ${returnedId} 的晚到结果覆盖了当前选中 ${beforeSelected} 的面板`);
      } else {
        logLine('ok', `结果 ${returnedId} 与当前选中一致，正常定格`);
      }
      updateStaleAttribs();
      resolve(msg);
    };
    worker.onerror = (err) => {
      worker.terminate();
      staleState.active -= 1;
      logLine('bad', `Worker 错误：${err.message}`);
      resolve(null);
    };
    const payload = {
      type: 'legacy-analyze', jobId, stationId,
      wave: {
        seed: wave.seed, fs: wave.fs, channels: wave.channels, samples: wave.samples,
        stationCode: wave.stationCode, channelCodes: wave.channelCodes, data: wave.data,
      },
      paceMs: opts.paceMs ?? 0, taps: 331,
    };
    worker.postMessage(payload);
  });
}

async function staleRepro() {
  // 重置时间线与计数
  staleLog.length = 0;
  staleState.crossTalk = 0;
  staleState.panelId = null;
  logEl.innerHTML = '<div class="ct-line muted">复现序列执行中…</div>';
  updateStaleAttribs();
  // 1) 先切最长最慢的北岭，并注入确定性 300ms 延迟
  const p1 = switchStale('BL-01', { paceMs: 300 });
  await new Promise((r) => setTimeout(r, 90));
  // 2) 立刻快切东翼（最短序列、无延迟）
  const p2 = switchStale('DY-04', { paceMs: 0 });
  await Promise.all([p1, p2]);
  await new Promise((r) => setTimeout(r, 60));
  const crossEvents = staleLog.filter((l) => l.kind === 'bad' && l.text.includes('串台覆写'));
  return {
    selectedId: staleState.selectedId,
    panelId: staleState.panelId,
    crossTalkCount: staleState.crossTalk,
    crossTalkReproduced: staleState.panelId === 'BL-01' && staleState.selectedId === 'DY-04' && crossEvents.length > 0,
    events: [...staleLog],
    longTasks: [...longTasks],
  };
}

// ---------- 初始化：拉名录 + 预取全部波形 ----------
async function init() {
  const res = await fetch('/api/stations', { cache: 'no-store' });
  const data = await res.json();
  stationList = data.stations;
  const blockBox = document.getElementById('lg-station-buttons');
  const staleBox = document.getElementById('lg-station-buttons-stale');
  blockBox.innerHTML = stationList.map((s) =>
    `<button class="lg-station-btn" type="button" data-block-station="${s.id}">${s.name}<small>${s.id} · ${s.samples}点</small></button>`).join('');
  staleBox.innerHTML = stationList.map((s) =>
    `<button class="lg-station-btn" type="button" data-stale-station="${s.id}">${s.name}<small>${s.id} · ${s.samples}点</small></button>`).join('');

  for (const s of stationList) {
    const r = await fetch(`/api/stations/${encodeURIComponent(s.id)}/waveform`, { cache: 'no-store' });
    const buf = await r.arrayBuffer();
    waves.set(s.id, decodeWaveformBinary(buf));
  }
  blockNote.textContent = `已预取 ${waves.size} 座台站波形（种子 ${data.seed}）。点击按钮将在主线程同步完成朴素 FIR，可观察指标与 LongTask。`;
  renderBlockMetrics(null);

  blockBox.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-block-station]');
    if (btn) runBlock(btn.getAttribute('data-block-station'));
  });
  staleBox.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-stale-station]');
    if (btn) switchStale(btn.getAttribute('data-stale-station'));
  });
  document.querySelector('[data-lg-repro="stale"]').addEventListener('click', () => staleRepro());

  window.__legacyBench = {
    ready: true,
    mode: initialCase,
    stationIds: stationList.map((s) => s.id),
    block: {
      runs: blockRuns,
      run: runBlock,
      p90: () => p90(blockRuns.map((r) => r.handlerMs)),
      longTasks,
    },
    stale: {
      switch: switchStale,
      repro: staleRepro,
      state: () => ({ ...staleState, log: [...staleLog] }),
    },
  };
}

init().catch((err) => {
  blockNote.textContent = `初始化失败：${err?.message ?? err}`;
  console.error('[legacy] init failed', err);
  window.__legacyBench = { ready: false, error: String(err) };
});
