// 震情复核端：目录版本浏览（含旧视图）、选定拾取签发、拦截反馈、落锁台账与演练控制台。
// 所有业务裁决在服务端；前端只做状态呈现与操作编排，并暴露 __reviewBench 供自动检验。

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const state = {
  seed: null,
  stations: [],
  versions: [],
  currentVersion: null,
  viewVersion: null,
  catalog: null,
  reviews: [],
  ledger: null,
  selectedStationId: null,
  selectedPickId: null,
  signing: false,
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    cache: 'no-store',
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  return { status: res.status, ok: res.ok, data };
}

function showSignResult(kind, html) {
  const box = $('#sign-result');
  box.classList.remove('hidden');
  box.className = `alert alert-${kind} sign-result-card`;
  box.innerHTML = html;
}
function clearSignResult() {
  const box = $('#sign-result');
  box.classList.add('hidden');
  box.innerHTML = '';
}

// ---------- 台站表 ----------
function renderStations() {
  const tbody = $('#station-tbody');
  tbody.innerHTML = state.stations.map((s) => {
    const flags = [];
    if (s.maintenance) flags.push('<span class="badge badge-danger">检修锁</span>');
    else flags.push('<span class="badge badge-ok">观测</span>');
    if (s.quotaRemaining <= 0) flags.push(`<span class="badge badge-warn">0/${s.quotaTotal}</span>`);
    else flags.push(`<span class="badge badge-info">${s.quotaRemaining}/${s.quotaTotal}</span>`);
    return `
    <tr data-station-row="${s.id}" class="${state.selectedStationId === s.id ? 'selected' : ''}">
      <td>
        <div class="st-name">${esc(s.name)}</div>
        <div class="st-code">${esc(s.id)} · ${esc(s.region)}</div>
      </td>
      <td>${s.maintenance ? '<span class="badge badge-danger">开启</span>' : '<span class="muted">关闭</span>'}</td>
      <td>${flags.join(' ')}</td>
    </tr>`;
  }).join('');
}

$('#station-tbody').addEventListener('click', (ev) => {
  const tr = ev.target.closest('[data-station-row]');
  if (!tr) return;
  selectStation(tr.getAttribute('data-station-row'));
});

function selectStation(id) {
  state.selectedStationId = id;
  const st = state.stations.find((s) => s.id === id);
  renderStations();
  if (state.catalog) {
    // 切换台站时把签发依据默认切到该台站在当前目录版本下的 P 拾取
    const sc = state.catalog.stations.find((s) => s.stationId === id);
    state.selectedPickId = sc?.pick?.id ?? null;
    renderPickDetail();
  }
  clearSignResult();
  if (st) {
    // 标定/配额状态在选择时给出即时提示，但签发仍以服务端裁决为准
    if (st.maintenance) {
      showSignResult('warn', `<span class="sr-code">CALIBRATION_LOCKED</span>：${esc(st.name)} 标定检修开关开启，签发将被服务端立拒。`);
    } else if (st.quotaRemaining <= 0) {
      showSignResult('warn', `<span class="sr-code">QUOTA_EXHAUSTED</span>：${esc(st.name)} 配额已耗尽，签发将被服务端立拒。`);
    }
  }
}

// ---------- 目录版本 ----------
function renderVersionChips() {
  const box = $('#version-chips');
  box.innerHTML = state.versions.map((v) => `
    <button class="v-chip ${state.viewVersion === v.version ? 'active' : ''}" type="button"
      data-version="${esc(v.version)}" title="${esc(v.revisionNote ?? v.label)}">
      ${esc(v.version.replace('CAT-NET-20261211-', ''))}${v.isCurrent ? '<span class="cur-tag">当前</span>' : ''}
    </button>`).join('');
  $('#view-version-badge').textContent = state.viewVersion ?? '—';
  const banner = $('#catalog-stale-banner');
  if (state.currentVersion && state.viewVersion && state.viewVersion !== state.currentVersion) {
    banner.classList.remove('hidden');
    banner.innerHTML = `目录已升级：当前最新为 <b class="mono">${esc(state.currentVersion)}</b>，本视图仍停留在 <b class="mono">${esc(state.viewVersion)}</b>。
      <button class="btn btn-small btn-primary" type="button" data-goto-current="1" style="margin-left:8px">刷新到新版</button>`;
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }
}

$('#version-chips').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-version]');
  if (btn) loadCatalog(btn.getAttribute('data-version'));
});
$('#catalog-stale-banner').addEventListener('click', (ev) => {
  if (ev.target.closest('[data-goto-current]')) loadCatalog(state.currentVersion);
});
document.querySelector('[data-review-refresh]').addEventListener('click', async () => {
  await refreshMeta();
  await loadCatalog(state.viewVersion ?? state.currentVersion);
  await loadReviews();
});

async function loadCatalog(version) {
  if (!version) return;
  state.viewVersion = version;
  renderVersionChips();
  $('#pick-detail').innerHTML = '<span class="spinner"></span> 正在读取目录快照…';
  const { data } = await api(`/api/catalog?version=${encodeURIComponent(version)}`);
  if (!data.ok) {
    $('#pick-detail').innerHTML = `<div class="alert alert-error">目录读取失败：${esc(data.code)}</div>`;
    return;
  }
  state.catalog = data.catalog;
  // 默认选中该台站在本版本的拾取
  const stationCat = state.catalog.stations.find((s) => s.stationId === state.selectedStationId);
  state.selectedPickId = stationCat?.pick?.id ?? state.catalog.stations[0]?.pick?.id ?? null;
  renderVersionChips();
  renderPickDetail();
}

function renderPickDetail() {
  const detail = $('#pick-detail');
  if (!state.catalog) { detail.innerHTML = '<span class="muted">目录未加载</span>'; return; }
  if (!state.selectedStationId) {
    detail.innerHTML = '<span class="muted">请先在左侧选择台站</span>';
    return;
  }
  const sc = state.catalog.stations.find((s) => s.stationId === state.selectedStationId);
  const st = state.stations.find((s) => s.id === state.selectedStationId);
  if (!sc) { detail.innerHTML = '<div class="alert alert-error">该目录版本无此台站</div>'; return; }
  const p = sc.pick;
  const pickChecked = state.selectedPickId === p.id ? 'checked' : '';
  detail.innerHTML = `
    <div class="pick-card ${state.selectedPickId === p.id ? 'selected-pick' : ''}" data-pick-card="${p.id}">
      <div class="pick-main">
        <div class="pick-time">${p.timeSec != null ? p.timeSec.toFixed(3) : '—'}<span style="font-size:14px"> s</span></div>
        <div class="pick-meta">
          <span>震相 <b>${esc(p.phase)}</b></span>
          <span>通道 <b>${esc(p.channel)}</b></span>
          <span>样本 <b>${p.sample}</b></span>
          <span>置信 <b>${Number(p.confidence).toFixed(2)}</b></span>
          <span>质量 <b>${esc(p.quality)}</b></span>
        </div>
      </div>
      <label class="pick-radio">
        <input type="radio" name="pick" value="${esc(p.id)}" ${pickChecked} data-pick-radio="1" />
        选定该震相拾取作为签发依据（${esc(p.id)}）
      </label>
      <div class="channel-picks">
        ${sc.channelPicks.map((cp, c) => `
          <div class="ch-pick ${c === (st?.refChannel ?? 2) ? 'ref' : ''}" title="${esc(cp.code)}">
            <span>${esc(cp.code)}</span><span>${cp.timeSec != null ? cp.timeSec.toFixed(3) : '—'}s</span>
          </div>`).join('')}
      </div>
      <div class="muted" style="font-size:11.5px;margin-top:8px">
        目录 ${esc(state.catalog.version)} · ${esc(state.catalog.label)} · ${esc(state.catalog.revisionNote ?? '')}
      </div>
    </div>`;
}

$('#pick-detail').addEventListener('change', (ev) => {
  if (ev.target.matches('[data-pick-radio]')) {
    state.selectedPickId = ev.target.value;
    renderPickDetail();
  }
});

// ---------- 签发 ----------
$('#sign-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (state.signing) return;
  if (!state.selectedStationId) {
    showSignResult('error', '<span class="sr-code">BAD_REQUEST</span>：请先选择台站。');
    return;
  }
  state.signing = true;
  $('#sign-btn').disabled = true;
  $('#sign-btn').innerHTML = '<span class="spinner"></span> 服务端校验与签发中…';
  clearSignResult();
  const body = {
    stationId: state.selectedStationId,
    catalogVersion: state.viewVersion,
    pickId: state.selectedPickId,
    reviewer: $('#reviewer-input').value,
    note: $('#note-input').value,
  };
  const { status, data } = await api('/api/reviews', { method: 'POST', body });
  state.signing = false;
  $('#sign-btn').disabled = false;
  $('#sign-btn').textContent = '出具速报复核单（落锁）';

  if (status === 201 && data.review) {
    const r = data.review;
    showSignResult('success', `
      <div class="sign-result-card">
        <div class="sr-code">✓ 签发成功 · ${esc(r.id)}</div>
        <div style="margin-top:4px">${esc(r.stationName)}（${esc(r.stationCode)}）· 目录 ${esc(r.catalogVersion)} ·
          ${esc(r.phase)} @ ${Number(r.arrivalTimeSec).toFixed(3)}s · 复核员 ${esc(r.reviewer)}</div>
        <div class="sr-sheet">复核单已密封落锁 🔒 recordHash=${esc(r.recordHash.slice(0, 24))}… · 该台站剩余配额 ${data.quotaRemaining}</div>
      </div>`);
    await Promise.all([refreshMeta(), loadReviews()]);
    // 保持当前目录视图与选择
    renderStations();
  } else if (data.code === 'CALIBRATION_LOCKED') {
    showSignResult('error', `<span class="sr-code">422 CALIBRATION_LOCKED</span>：${esc(data.message)}
      <div class="sr-action">同网正常且有额度的台站（如东翼台 DY-04）不受牵连，可正常签出。</div>`);
    await refreshMeta();
  } else if (data.code === 'QUOTA_EXHAUSTED') {
    showSignResult('error', `<span class="sr-code">422 QUOTA_EXHAUSTED</span>：${esc(data.message)}
      <div class="sr-action">拒绝签发且不扣减任何配额；可在演练控制台为该台站补充配额。</div>`);
    await refreshMeta();
  } else if (data.code === 'CATALOG_SUPERSEDED') {
    showSignResult('warn', `<span class="sr-code">409 CATALOG_SUPERSEDED</span>：${esc(data.message)}
      <div class="sr-action"><button class="btn btn-small btn-primary" type="button" data-goto-current="1">刷新到 ${esc(data.currentVersion)} 后按新版签发</button></div>`);
    const btn = $('#sign-result [data-goto-current]');
    if (btn) btn.addEventListener('click', () => loadCatalog(data.currentVersion));
    await refreshMeta();
    await loadReviews();
  } else {
    showSignResult('error', `<span class="sr-code">${esc(data.code ?? status)}</span>：${esc(data.message ?? '签发失败')}`);
  }
});

// ---------- 台账 ----------
function renderLedger() {
  $('#ledger-count').textContent = String(state.reviews.length);
  const box = $('#ledger-list');
  if (!state.reviews.length) {
    box.innerHTML = '<div class="ledger-empty">尚无复核单。签发成功后在此 append-only 陈列。</div>';
    return;
  }
  box.innerHTML = state.reviews.slice().reverse().map((r) => `
    <article class="sheet-card locked" data-review-id="${esc(r.id)}">
      <div class="sheet-top">
        <span class="sheet-id">${esc(r.id)}</span>
        <span class="badge badge-info">${esc(r.catalogVersion.replace('CAT-NET-20261211-', ''))}</span>
        <span class="badge badge-ok">${esc(r.phase)} ${Number(r.arrivalTimeSec).toFixed(3)}s</span>
      </div>
      <div class="sheet-grid">
        <span>台站 <b>${esc(r.stationName)} ${esc(r.stationCode)}</b></span>
        <span>通道 <b>${esc(r.channel)}</b></span>
        <span>复核员 <b>${esc(r.reviewer)}</b></span>
        <span>质量 <b>${esc(r.quality)} · 置信 ${Number(r.confidence).toFixed(2)}</b></span>
        <span>拾取 <b>#${r.arrivalSample}</b></span>
        <span>出具 <b>${new Date(r.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</b></span>
      </div>
      ${r.note ? `<div style="font-size:11.5px;color:var(--text-dim);margin-top:6px">备注：${esc(r.note)}</div>` : ''}
      <div class="sheet-hash">sha256 ${esc(r.recordHash)}</div>
    </article>`).join('');
}

async function loadReviews() {
  const { data } = await api('/api/reviews');
  if (data.ok) {
    state.reviews = data.reviews;
    state.ledger = data.ledger;
    renderLedger();
    renderLedgerVerify();
  }
}

function renderLedgerVerify(force) {
  const box = $('#ledger-verify-result');
  const ledger = state.ledger;
  if (!ledger) { box.innerHTML = ''; return; }
  if (ledger.ok) {
    box.innerHTML = `<div class="alert alert-success" style="margin:0 0 10px;padding:8px 12px">✓ 哈希链校验通过：${ledger.count} 张旧单全部密封且未被改动${force ? ` · head ${esc((ledger.headHash ?? '').slice(0, 16))}…` : ''}</div>`;
  } else {
    box.innerHTML = `<div class="alert alert-error" style="margin:0 0 10px;padding:8px 12px">✗ 台账异常：${esc(ledger.brokenAt)} ${esc(ledger.reason)}</div>`;
  }
}
document.querySelector('[data-verify-ledger]').addEventListener('click', async () => {
  const { data } = await api('/api/reviews/verify');
  if (data.ok) { state.ledger = data.ledger; renderLedgerVerify(true); }
});

// ---------- 演练控制台 ----------
function renderDrillStations() {
  $('#drill-stations').innerHTML = state.stations.map((s) => `
    <div class="drill-row" data-drill-station="${s.id}">
      <div><div class="dr-name">${esc(s.name)}</div><div class="dr-code">${esc(s.id)}</div></div>
      <label><input type="checkbox" data-drill-maintenance ${s.maintenance ? 'checked' : ''} /> 检修</label>
      <input class="input" type="number" min="0" max="99" data-drill-quota value="${s.quotaRemaining}" aria-label="配额" />
      <button class="btn btn-small" type="button" data-drill-apply="${s.id}">应用</button>
    </div>`).join('');
}

$('#drill-stations').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-drill-apply]');
  if (!btn) return;
  const id = btn.getAttribute('data-drill-apply');
  const row = document.querySelector(`[data-drill-station="${id}"]`);
  const maintenance = row.querySelector('[data-drill-maintenance]').checked;
  const quotaRemaining = Number(row.querySelector('[data-drill-quota]').value);
  btn.disabled = true;
  const { data } = await api(`/api/admin/stations/${encodeURIComponent(id)}/flags`, {
    method: 'POST', body: { maintenance, quotaRemaining },
  });
  btn.disabled = false;
  if (data.ok) await refreshMeta();
});

document.querySelector('.drill-actions').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-drill]');
  if (!btn) return;
  const action = btn.getAttribute('data-drill');
  btn.disabled = true;
  try {
    if (action === 'reset') {
      await api('/api/admin/reset', { method: 'POST' });
      state.selectedStationId = null;
      state.viewVersion = null;
      await bootstrap();
    } else if (action === 'lock-quota') {
      await api('/api/admin/scenario/lock-quota', { method: 'POST' });
      await refreshMeta();
      renderDrillStations();
      if (state.catalog) renderPickDetail();
    } else if (action === 'upgrade') {
      const { data } = await api('/api/admin/catalog/upgrade', { method: 'POST', body: {} });
      await refreshMeta();
      if (data?.catalog?.version) {
        // 不自动切换视图：保留旧视图以演示“旧视图迟读”，由横幅引导刷新
        renderVersionChips();
      }
    }
  } finally {
    btn.disabled = false;
  }
});

// 轮询目录当前版本，及时弹出“目录已升级”提示（旧视图迟读场景）
setInterval(async () => {
  try {
    const { data } = await api('/api/catalog/versions');
    if (data.ok && data.current !== state.currentVersion) {
      state.currentVersion = data.current;
      state.versions = data.versions;
      renderVersionChips();
    }
  } catch { /* 服务重启等场景静默 */ }
}, 2500);

// ---------- 初始化 ----------
async function refreshMeta() {
  const [stRes, vRes] = await Promise.all([api('/api/stations'), api('/api/catalog/versions')]);
  if (stRes.data.ok) {
    state.stations = stRes.data.stations;
    state.seed = stRes.data.seed;
    $('#seed-value').textContent = String(state.seed);
    renderStations();
    renderDrillStations();
  }
  if (vRes.data.ok) {
    state.versions = vRes.data.versions;
    state.currentVersion = vRes.data.current;
    if (!state.viewVersion) state.viewVersion = state.currentVersion;
    renderVersionChips();
  }
}

async function bootstrap() {
  await refreshMeta();
  await loadCatalog(state.viewVersion ?? state.currentVersion);
  await loadReviews();
  // 默认选中东翼台站（对照主角），若场景重置后仍存在
  if (!state.selectedStationId) selectStation('DY-04');
  $('#review-boot').textContent = `复核端就绪 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
}

// 检验钩子
window.__reviewBench = {
  getState: () => ({
    ...state,
    reviews: state.reviews.map((r) => ({ id: r.id, stationId: r.stationId, catalogVersion: r.catalogVersion, recordHash: r.recordHash })),
  }),
  selectStation,
  selectVersion: (v) => loadCatalog(v),
  sign: (overrides = {}) => {
    if (overrides.stationId) state.selectedStationId = overrides.stationId;
    if (overrides.catalogVersion) state.viewVersion = overrides.catalogVersion;
    if (overrides.pickId) state.selectedPickId = overrides.pickId;
    $('#reviewer-input').value = overrides.reviewer ?? '自动检验员';
    $('#note-input').value = overrides.note ?? '';
    return $('#sign-form').requestSubmit ? ($('#sign-form').requestSubmit(), Promise.resolve('submitted')) : Promise.resolve('no-form');
  },
  drill: {
    reset: () => api('/api/admin/reset', { method: 'POST' }).then(() => bootstrap()),
    lockQuota: () => api('/api/admin/scenario/lock-quota', { method: 'POST' }).then(() => refreshMeta()).then(renderDrillStations),
    upgrade: () => api('/api/admin/catalog/upgrade', { method: 'POST', body: {} }).then(refreshMeta),
    setFlags: (id, body) => api(`/api/admin/stations/${id}/flags`, { method: 'POST', body }).then(refreshMeta),
  },
  refresh: bootstrap,
  verifyLedger: () => api('/api/reviews/verify').then((r) => { state.ledger = r.data.ledger; renderLedgerVerify(true); return r.data.ledger; }),
};

bootstrap().catch((err) => {
  $('#pick-detail').innerHTML = `<div class="alert alert-error">复核端初始化失败：${esc(err.message)}</div>`;
  console.error('[review] bootstrap failed', err);
});
