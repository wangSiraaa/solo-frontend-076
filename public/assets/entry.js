// 分析台入口：首屏只做台站名录。
// 打开波形界面时才动态 import() 波形视图（连带按需加载控制器/绘图/Worker/DSP），
// 保证首屏下发体积与主线程初始化都最小。

const listView = document.getElementById('list-view');
const waveView = document.getElementById('wave-view');
const grid = document.getElementById('station-grid');
const meta = document.getElementById('list-meta');
const errorBox = document.getElementById('list-error');
const seedValue = document.getElementById('seed-value');
const bootLine = document.getElementById('boot-line');

let stations = [];
let waveHandle = null;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function statusBadges(st) {
  const badges = [];
  if (st.maintenance) badges.push('<span class="badge badge-danger">标定检修</span>');
  else badges.push('<span class="badge badge-ok">观测中</span>');
  if (st.quotaRemaining <= 0) badges.push('<span class="badge badge-warn">签发配额 0</span>');
  else badges.push(`<span class="badge badge-info">配额 ${st.quotaRemaining}/${st.quotaTotal}</span>`);
  return badges.join('');
}

function renderSkeletons(n = 6) {
  grid.innerHTML = Array.from({ length: n }, () => '<div class="skeleton-card" aria-hidden="true"></div>').join('');
  grid.setAttribute('aria-busy', 'true');
}

function renderStationList(list, seed) {
  stations = list;
  seedValue.textContent = String(seed);
  bootLine.textContent = `采样集种子 ${seed} · ${list.length} 座台站 · 每站 6 通道`;
  meta.textContent = `共 ${list.length} 座台站 · ${list.reduce((a, s) => a + s.samples * 6, 0).toLocaleString()} 个采样点（内存合成）`;
  grid.innerHTML = list.map((st) => {
    const cls = ['station-card'];
    if (st.maintenance) cls.push('locked');
    if (st.quotaRemaining <= 0) cls.push('exhausted');
    return `
    <article class="${cls.join(' ')}" data-station-card="${st.id}">
      <div class="sc-head">
        <div>
          <div class="sc-name">${escapeHtml(st.name)}</div>
          <div class="sc-code">${escapeHtml(st.id)} · ${escapeHtml(st.code)}</div>
          <div class="sc-region">${escapeHtml(st.region)} · ${st.lat.toFixed(3)}°N ${st.lon.toFixed(3)}°E</div>
        </div>
        ${statusBadges(st)}
      </div>
      <div class="sc-meta">
        <div class="cell"><span class="k">通道</span><span class="v">6 CH</span></div>
        <div class="cell"><span class="k">采样率</span><span class="v">${st.fs} Hz</span></div>
        <div class="cell"><span class="k">每通道点</span><span class="v">${st.samples.toLocaleString()}</span></div>
      </div>
      <div class="sc-foot">
        <div class="sc-flags">
          <span class="badge badge-purple">后台滤波+寻相</span>
        </div>
        <button class="btn btn-primary sc-open" data-station-open="${st.id}" type="button">
          打开波形分析
        </button>
      </div>
    </article>`;
  }).join('');
  grid.setAttribute('aria-busy', 'false');
}

async function loadStations() {
  renderSkeletons();
  try {
    const res = await fetch('/api/stations', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.ok || !Array.isArray(data.stations)) throw new Error('名录响应格式异常');
    renderStationList(data.stations, data.seed);
  } catch (err) {
    grid.innerHTML = '';
    errorBox.classList.remove('hidden');
    errorBox.textContent = `台站名录加载失败：${err.message}。请确认已运行 npm start（node server/main.js）。`;
    meta.textContent = '名录不可用';
  }
}

async function openWaveform(stationId) {
  if (!stations.some((s) => s.id === stationId)) {
    // 可能直接以 hash 进入：先确保名录元数据就绪
    await loadStations();
  }
  listView.classList.add('hidden');
  waveView.classList.remove('hidden');
  waveView.innerHTML = '<div class="card" style="padding:28px;text-align:center;color:var(--text-dim)"><span class="spinner"></span> 正在动态加载滤波与绘图单元…</div>';
  try {
    // 关键：波形视图及其依赖（控制器/绘图/Worker/DSP/CSS）此刻才下载与实例化
    const module = await import('/analysis/waveform-view.js');
    if (waveHandle) { try { waveHandle.destroy(); } catch { /* ignore */ } }
    waveHandle = await module.mountWaveformView(waveView, {
      stationId,
      stations,
      onBack: () => {
        location.hash = '';
      },
    });
    window.__waveformBench = waveHandle.bench;
  } catch (err) {
    waveView.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'alert alert-error';
    box.textContent = `波形单元加载失败：${err?.message ?? err}`;
    waveView.appendChild(box);
    console.error('[waveform] mount failed', err);
  }
}

function closeWaveform() {
  if (waveHandle) {
    try { waveHandle.destroy(); } catch (err) { console.warn(err); }
    waveHandle = null;
  }
  delete window.__waveformBench;
  waveView.innerHTML = '';
  waveView.classList.add('hidden');
  listView.classList.remove('hidden');
}

function route() {
  const m = /^#\/station\/([\w-]+)$/.exec(location.hash);
  if (m) {
    openWaveform(m[1]);
  } else {
    closeWaveform();
  }
}

// 事件委托：卡片按钮与（视图内返回由视图自行改 hash）
grid.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-station-open]');
  if (btn) {
    const id = btn.getAttribute('data-station-open');
    location.hash = `#/station/${id}`;
  }
});
window.addEventListener('hashchange', route);

// 供检验脚本读取的入口状态
window.__entryBench = {
  get stations() { return stations; },
  route,
};

loadStations().then(route);
