// 波形分析视图：由入口在打开台站时动态 import()，
// 并按需注入 waveform.css、实例化控制器与绘图器、启动 Module Worker。
// 本模块对外返回 { destroy, bench }，检验脚本通过 window.__waveformBench 驱动与取证。

import { WaveformController } from './waveform-controller.js';
import { WaveformPlotter } from './plot.js';
import { staLtaRatio } from './dsp.js';

let cssInjected = false;
const CHANNEL_COLOR_HEX = ['#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#f87171', '#22d3ee'];
function injectCss() {
  if (cssInjected) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/analysis/waveform.css';
  link.dataset.wfCss = '1';
  document.head.appendChild(link);
  cssInjected = true;
}

function p90(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1);
  return Number(sorted[idx].toFixed(2));
}
function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.floor(s.length / 2)].toFixed(2));
}

export async function mountWaveformView(root, options) {
  injectCss();
  const { stationId, stations = [], onBack } = options;
  const stationById = new Map(stations.map((s) => [s.id, s]));

  root.innerHTML = `
  <div class="wf-shell" data-wf-shell="1">
    <header class="card wf-topbar">
      <button class="btn btn-ghost btn-small wf-back" type="button" data-wf-back="1">← 台站名录</button>
      <div class="wf-switcher" role="tablist" aria-label="台站切换"></div>
      <div class="wf-attrib" data-wf-attrib="1">初始化…</div>
    </header>

    <div class="card wf-toolbar">
      <label class="check"><input type="checkbox" data-opt-raw="1" /> 叠加原始波形</label>
      <label class="check"><input type="checkbox" data-opt-ratio="1" /> STA/LTA 曲线</label>
      <button class="btn btn-small" type="button" data-wf-play="1">▶ 回放游标</button>
      <button class="btn btn-small" type="button" data-wf-focus="1">定位拾取点</button>
      <button class="btn btn-small btn-ghost" type="button" data-wf-clear="1">清理快照缓存</button>
      <div class="wf-stat" data-wf-stats="1"></div>
    </div>

    <div class="wf-main">
      <div class="card wf-canvas-card">
        <canvas id="wf-canvas" aria-label="多通道波形与拾取"></canvas>
        <div class="wf-loading-mask" data-wf-loading="1"><span class="spinner"></span><span data-wf-loading-text="1">正在后台滤波与初至拾取…</span></div>
        <div class="wf-readout" data-wf-readout="1"></div>
        <div class="alert alert-error wf-error hidden" data-wf-error="1"></div>
      </div>

      <aside class="wf-side">
        <section class="card wf-panel">
          <h3>六通道初至拾取 <span class="badge badge-info" data-wf-pick-badge="1">P</span></h3>
          <table class="pick-table">
            <thead><tr><th>通道</th><th>样本</th><th>到时(s)</th><th>置信</th></tr></thead>
            <tbody data-wf-pick-rows="1"></tbody>
          </table>
          <div class="pick-summary" data-wf-pick-summary="1"></div>
        </section>
        <section class="card wf-panel verify-box">
          <h3 style="margin-bottom:6px">逐点核验</h3>
          <div>在波形上移动鼠标查看各通道原始/滤波幅值；单击钉选核验点。</div>
          <table data-wf-point-table="1"></table>
        </section>
      </aside>
    </div>
  </div>`;

  const $ = (sel) => root.querySelector(sel);
  const switcher = root.querySelector('.wf-switcher');
  const attrib = $('[data-wf-attrib]');
  const statsBox = $('[data-wf-stats]');
  const loading = $('[data-wf-loading]');
  const loadingText = $('[data-wf-loading-text]');
  const errorBox = $('[data-wf-error]');
  const readout = $('[data-wf-readout]');
  const pickRows = $('[data-wf-pick-rows]');
  const pickSummary = $('[data-wf-pick-summary]');
  const pointTable = $('[data-wf-point-table]');
  const canvas = $('#wf-canvas');

  // 台站切换 chips
  switcher.innerHTML = stations.map((s) =>
    `<button class="wf-chip" type="button" role="tab" data-switch="${s.id}" title="${s.name} · ${s.samples} 点">${s.name}<span class="mono" style="opacity:.7"> ${s.code}</span></button>`
  ).join('');

  const plotter = new WaveformPlotter(canvas, { onInspect: renderReadout });
  const controller = new WaveformController();

  const metrics = {
    clickHandlerMs: [],
    renderMs: [],
    commits: 0,
    staleDrops: 0,
    switchCount: 0,
  };
  let currentId = stationId;
  let lastRender = null;
  let destroyed = false;
  let showRatio = false;

  // STA/LTA 曲线仅在用户打开叠加开关时按需计算（默认视图不承担这笔 O(N) 主线程开销）
  function computeRatios(snap) {
    const n = snap.wave.samples;
    return snap.picks.map((_, c) =>
      staLtaRatio(snap.filtered.subarray(c * n, c * n + n), snap.wave.fs, 0.5, 5.0));
  }

  function setActiveChip(id) {
    switcher.querySelectorAll('[data-switch]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-switch') === id);
    });
  }

  function showLoading(on, text) {
    loading.classList.toggle('hidden', !on);
    if (text) loadingText.textContent = text;
  }
  function showError(message) {
    if (!message) { errorBox.classList.add('hidden'); errorBox.textContent = ''; return; }
    errorBox.classList.remove('hidden');
    errorBox.textContent = `处理失败：${message}（当前台站面板保持不变）`;
  }

  function updateStats() {
    const st = controller.state();
    const compute = st.stats.workerComputeMs;
    statsBox.innerHTML = `
      <span>切换 <b>${metrics.switchCount}</b></span>
      <span class="ok">定格提交 <b>${st.guard.committed}</b></span>
      <span class="drop">丢弃旧结果 <b>${st.guard.droppedStale}</b></span>
      <span>缓存 <b>${st.cacheSize}/${controller._cacheLimit}</b></span>
      <span>Worker 计算中位 <b>${median(compute)}ms</b></span>
      <span>点击同步 P90 <b>${p90(metrics.clickHandlerMs)}ms</b></span>
      <span>画布渲染 P90 <b>${p90(metrics.renderMs)}ms</b></span>`;
  }

  function renderReadout(info) {
    if (!info) { readout.classList.remove('show'); readout.innerHTML = ''; pointTable.innerHTML = ''; return; }
    readout.classList.add('show');
    readout.innerHTML = `
      <div class="ro-title">样本 #${info.sample} · t=${info.timeSec.toFixed(3)}s · ${info.stationId}</div>
      <table>${info.channels.map((ch) =>
        `<tr><td style="color:${CHANNEL_COLOR_HEX[ch.channel] ?? '#9fb0c8'}">${ch.code}</td><td>raw ${ch.raw}</td><td>filt ${ch.filtered}</td></tr>`
      ).join('')}</table>`;
    pointTable.innerHTML = info.channels.map((ch) =>
      `<tr><td style="color:${CHANNEL_COLOR_HEX[ch.channel] ?? '#9fb0c8'}">${ch.code}</td><td>raw ${ch.raw}</td><td>filt ${ch.filtered}</td></tr>`
    ).join('');
  }

  function renderPicks(snap) {
    const st = stationById.get(snap.id);
    const refCh = st?.refChannel ?? 2;
    pickRows.innerHTML = snap.picks.map((p, c) => {
      const isRef = c === refCh;
      return `<tr class="${isRef ? 'ref' : ''}" data-pick-sample="${p.sample}" data-pick-channel="${c}" title="点击定位该通道拾取点">
        <td style="color:${CHANNEL_COLOR_HEX[c]}">${p.code}${isRef ? ' ★' : ''}</td>
        <td>${p.sample >= 0 ? p.sample : '—'}</td>
        <td>${p.timeSec != null ? p.timeSec.toFixed(3) : '—'}</td>
        <td class="conf">${p.detected ? p.confidence.toFixed(2) : '未检出'}</td>
      </tr>`;
    }).join('');
    const sp = snap.stationPick;
    if (sp && sp.sample >= 0) {
      pickSummary.innerHTML = `
        <div style="font-size:11px;color:var(--text-dim)">台站级初至（参考分量 ${sp.code}）</div>
        <div class="ps-time">${sp.timeSec.toFixed(3)} <span style="font-size:13px">s</span></div>
        <div class="ps-sub">样本 #${sp.sample} · 置信 ${sp.confidence.toFixed(2)} · 质量 ${sp.confidence >= 0.8 ? 'A' : sp.confidence >= 0.6 ? 'B' : 'C'} · 端到端 ${snap.totalMs}ms（Worker 滤波寻相 ${snap.workerElapsedMs}ms）</div>`;
    } else {
      pickSummary.innerHTML = '<div class="alert alert-warn" style="margin:0">未检出有效初至，请调整参数或检查序列</div>';
    }
  }

  function renderAttribCommitted(ev) {
    const snap = ev.snapshot;
    const st = stationById.get(snap.id);
    const sp = snap.stationPick;
    attrib.innerHTML = `当前台站 <b>${st?.name ?? snap.id}</b>（${snap.id}） · 纪元 <b>#${ev.epoch}</b>${ev.fromCache ? ' · 快照复用' : ''} · P ${sp?.timeSec != null ? sp.timeSec.toFixed(3) + 's' : '—'}`;
  }

  controller.onEvent((ev) => {
    if (destroyed) return;
    if (ev.kind === 'switch') {
      showError('');
      showLoading(true, `正在加载 ${stationById.get(ev.stationId)?.name ?? ev.stationId} …`);
      attrib.innerHTML = `切换中 → <b>${stationById.get(ev.stationId)?.name ?? ev.stationId}</b>（${ev.stationId}） · 纪元 <b>#${ev.epoch}</b>`;
      updateStats();
    } else if (ev.kind === 'commit') {
      const snap = ev.snapshot;
      snap.stationName = stationById.get(snap.id)?.name;
      if (showRatio && !snap.ratios) snap.ratios = computeRatios(snap);
      const t0 = performance.now();
      plotter.render(snap, ev.epoch);
      metrics.renderMs.push(Number((performance.now() - t0).toFixed(2)));
      metrics.commits += 1;
      lastRender = {
        stationId: snap.id,
        epoch: ev.epoch,
        fromCache: !!ev.fromCache,
        pickSample: snap.stationPick?.sample ?? -1,
        pickTimeSec: snap.stationPick?.timeSec ?? null,
        renderMs: metrics.renderMs[metrics.renderMs.length - 1],
        at: Date.now(),
      };
      renderPicks(snap);
      renderAttribCommitted(ev);
      showLoading(false);
      updateStats();
    } else if (ev.kind === 'stale-dropped') {
      metrics.staleDrops += 1;
      showLoading(false);
      attrib.innerHTML += ` <span class="stale-warn">｜已拦截旧站晚到结果 ${ev.stationId} #${ev.epoch}</span>`;
      updateStats();
    } else if (ev.kind === 'error') {
      showLoading(false);
      showError(ev.message);
      updateStats();
    } else if (ev.kind === 'cache-cleared') {
      updateStats();
    }
  });

  async function selectStation(id, opts = {}) {
    if (!stationById.has(id)) throw new Error(`未知台站 ${id}`);
    currentId = id;
    metrics.switchCount += 1;
    setActiveChip(id);
    const syncStart = performance.now();
    // 注意：controller.open 的同步前缀在本调用内立即执行（含纪元切换与状态事件）
    const promise = controller.open(id, opts);
    const syncMs = performance.now() - syncStart;
    metrics.clickHandlerMs.push(Number(syncMs.toFixed(2)));
    updateStats();
    try {
      return await promise;
    } catch (err) {
      showError(err.message);
      return null;
    }
  }

  // 事件绑定（click 同步耗时由 selectStation 内计量）
  switcher.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-switch]');
    if (!btn) return;
    selectStation(btn.getAttribute('data-switch'));
  });
  root.querySelector('[data-wf-back]').addEventListener('click', () => {
    if (typeof onBack === 'function') onBack();
  });
  root.querySelector('[data-opt-raw]').addEventListener('change', (ev) => {
    plotter.setOptions({ showRaw: ev.target.checked });
  });
  root.querySelector('[data-opt-ratio]').addEventListener('change', (ev) => {
    showRatio = ev.target.checked;
    const snap = controller.lastCommit?.snapshot;
    if (showRatio && snap && !snap.ratios) snap.ratios = computeRatios(snap);
    plotter.setOptions({ showRatio });
  });
  const playBtn = root.querySelector('[data-wf-play]');
  playBtn.addEventListener('click', () => {
    if (plotter.isPlaying()) {
      plotter.stopPlayback();
      playBtn.textContent = '▶ 回放游标';
    } else {
      plotter.startPlayback(10000);
      playBtn.textContent = '⏸ 停止回放';
    }
  });
  root.querySelector('[data-wf-focus]').addEventListener('click', () => {
    const snap = controller.lastCommit?.snapshot;
    if (snap?.stationPick?.sample >= 0) plotter.focusSample(snap.stationPick.sample);
  });
  root.querySelector('[data-wf-clear]').addEventListener('click', () => {
    controller.clearCache();
  });
  pickRows.addEventListener('click', (ev) => {
    const tr = ev.target.closest('[data-pick-sample]');
    if (!tr) return;
    const sample = Number(tr.getAttribute('data-pick-sample'));
    if (sample >= 0) plotter.focusSample(sample);
  });

  // 页面卸载兜底释放
  const onPageHide = () => handle.destroy();
  window.addEventListener('pagehide', onPageHide);

  // ---------- 检验钩子 ----------
  async function bufferTradeoff() {
    // 用等大缓冲实测“结构化拷贝回传” vs “Transfer 所有权移交”的往返成本
    const N = 6 * 16384;
    const sizeBytes = N * 4;
    const probeWorker = new Worker(URL.createObjectURL(new Blob([
      'self.onmessage = (e) => { const d = e.data; if (d && d.kind === "echo") { self.postMessage({ kind:"echo", n:d.arr.length, detached: d.arr.buffer.byteLength===0 }); } };',
    ], { type: 'text/javascript' })));
    const round = (transfer) => new Promise((resolve) => {
      const arr = new Float32Array(N);
      for (let i = 0; i < N; i++) arr[i] = (i % 97) * 0.01;
      const t0 = performance.now();
      probeWorker.onmessage = (e) => {
        const ms = performance.now() - t0;
        resolve({ ms: Number(ms.toFixed(3)), reply: e.data, senderRetained: !transfer ? arr.length === N : arr.buffer.byteLength === 0 });
      };
      if (transfer) probeWorker.postMessage({ kind: 'echo', arr }, [arr.buffer]);
      else probeWorker.postMessage({ kind: 'echo', arr });
    });
    const copySamples = [];
    const transferSamples = [];
    for (let i = 0; i < 15; i++) copySamples.push((await round(false)).ms);
    for (let i = 0; i < 15; i++) transferSamples.push((await round(true)).ms);
    probeWorker.terminate();
    return {
      bytesPerBuffer: sizeBytes,
      iterations: 15,
      copyRoundtripMedianMs: median(copySamples),
      copyRoundtripP90Ms: p90(copySamples),
      transferRoundtripMedianMs: median(transferSamples),
      transferRoundtripP90Ms: p90(transferSamples),
      note: '本项目生产路径选择结构化拷贝：发送方保留只读 raw 缓冲用于叠加回放/逐点核验',
    };
  }

  const handle = {
    controller,
    plotter,
    async select(id, opts) { return selectStation(id, opts); },
    async switchTo(id, opts) { return selectStation(id, opts); },
    async idle() { return controller.whenIdle(); },
    bufferTradeoff,
    get state() {
      return {
        currentId,
        lastRender,
        metrics: { ...metrics, clickHandlerMs: [...metrics.clickHandlerMs], renderMs: [...metrics.renderMs] },
        controller: controller.state(),
        playing: plotter.isPlaying(),
        chipActive: switcher.querySelector('[data-switch].active')?.getAttribute('data-switch') ?? null,
        attribText: attrib.textContent.trim(),
        readoutVisible: readout.classList.contains('show'),
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener('pagehide', onPageHide);
      try { plotter.destroy(); } catch { /* ignore */ }
      try { controller.dispose(); } catch { /* ignore */ }
      root.innerHTML = '';
    },
  };

  const bench = {
    ready: true,
    switchTo: handle.switchTo,
    select: handle.select,
    idle: handle.idle,
    bufferTradeoff,
    getState: () => handle.state,
    get state() { return handle.state; },
    cleanup: () => { handle.destroy(); try { onBack?.(); } catch { /* ignore */ } },
  };
  handle.bench = bench;

  // 首次打开指定台站
  setActiveChip(currentId);
  await selectStation(currentId);

  return { destroy: handle.destroy, bench };
}

// 供 readout 颜色映射在模块级可见（CHANNEL_COLOR_HEX 定义在函数内，这里兜底导出）
export const CHANNEL_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#f87171', '#22d3ee'];
