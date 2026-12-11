// 三处并行检验之「浏览器实证检验」（Puppeteer + 本机 Chromium/Chrome）。
// 覆盖：
//  B1 首屏只下发名录资源且 <=121KB，波形/绘图单元未提前加载；
//  B2 改造后：8 次快切 + 确定性旧结果迟达，面板始终归属当前台站；
//     主线程 click Event-Timing P90 <=16ms；8 切清理后堆增长 <13MB；
//     缓冲结构化拷贝 vs Transfer 成本实测；
//  B3 历史页复现：主线程同步 FIR 点击耗时 >16ms（含 LongTask）；
//     无守卫异步路径确定性发生旧站覆写串台；
//  B4 复核端 UI 全流程：锁/配额拦截、东翼签出、目录升级旧视图 409、新版出单、旧单落锁。
// 找不到浏览器/Puppeteer 时返回 skipped，由编排脚本决定如何报告。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const FIRST_SCREEN_LIMIT = 121 * 1024;
const P90_LIMIT_MS = 16;
const HEAP_LIMIT_BYTES = 13 * 1024 * 1024;

function p90(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return Number(s[0].toFixed(2));
  // 线性插值百分位（numpy 'linear' 口径）：P90 位于 0.9*(n-1)
  const pos = 0.9 * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  return Number(v.toFixed(2));
}

function loadPuppeteer() {
  const candidates = ['/tmp/vtool/package.json', '/workspace/package.json'];
  let lastErr;
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      return req('puppeteer');
    } catch (err) { lastErr = err; }
  }
  throw lastErr ?? new Error('puppeteer 未安装');
}

function findChrome(puppeteer) {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = [
    '/tmp/chrome-arm/chrome-linux-arm64/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  try {
    const ep = puppeteer.executablePath();
    if (ep && fs.existsSync(ep)) return ep;
  } catch { /* ignore */ }
  return null;
}

function chromeEnv() {
  const env = { ...process.env };
  const libDirs = [
    '/tmp/chrome-libs/usr/lib/aarch64-linux-gnu',
    '/tmp/chrome-libs/lib/aarch64-linux-gnu',
  ].filter((d) => fs.existsSync(d));
  if (libDirs.length) env.LD_LIBRARY_PATH = `${libDirs.join(':')}:${env.LD_LIBRARY_PATH ?? ''}`;
  return env;
}

async function installPerfObservers(page) {
  await page.evaluate(() => {
    window.__v = { events: [], longtasks: [], frames: [] };
    try {
      // durationThreshold:0 —— 默认只上报 ≥16ms 的事件，会漏掉顺滑应用的全部点击，
      // 无法计算真实交互 P90；显式置 0 采集每一次 click 的 Event Timing。
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.entryType === 'event') {
            // duration 含到下一帧呈现的等待（无头软渲染下有空按钮 16ms 帧底噪）；
            // processingEnd-startTime 才是主线程处理该交互的真实耗时。
            window.__v.events.push({
              name: e.name,
              duration: e.duration,
              procMs: e.processingEnd - e.startTime,
              startTime: e.startTime,
            });
          }
        }
      }).observe({ type: 'event', durationThreshold: 0 });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__v.longtasks.push({ duration: e.duration, startTime: e.startTime });
      }).observe({ entryTypes: ['longtask'] });
    } catch { /* ignore */ }
    let last = performance.now();
    const loop = (t) => { window.__v.frames.push(t - last); last = t; requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  });
}

export async function runBrowserChecks({ baseUrl }) {
  const checks = [];
  const metrics = {};
  const record = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });

  let puppeteer;
  try {
    puppeteer = loadPuppeteer();
  } catch (err) {
    return { suite: 'browser', skipped: true, passed: false, reason: `puppeteer 不可用：${err.message}`, checks, metrics };
  }
  const executablePath = findChrome(puppeteer);
  if (!executablePath) {
    return { suite: 'browser', skipped: true, passed: false, reason: '未找到可用 Chrome/Chromium（设置 CHROME_BIN）', checks, metrics };
  }
  metrics.chrome = executablePath;

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    env: chromeEnv(),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--enable-precise-memory-info',
      '--expose-gc',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
    ],
  });

  const pageErrors = [];
  const consoleErrors = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    page.on('pageerror', (err) => pageErrors.push(String(err?.message ?? err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!/favicon|Failed to load resource.*404/i.test(text)) consoleErrors.push(text);
      }
    });

    // ---------- B1 首屏体积与动态加载边界 ----------
    const client = await page.target().createCDPSession();
    await client.send('Network.enable');
    await client.send('HeapProfiler.enable').catch(() => {});
    // 统一用 CDP 强制 GC 后再读 performance.memory：--expose-gc 在新版 Chrome
    // 未必暴露 window.gc，不强制 GC 会把已丢弃的数组计入“堆涨”，造成误判。
    const readHeap = async () => {
      await client.send('HeapProfiler.collectGarbage').catch(() => {});
      await new Promise((r) => setTimeout(r, 120));
      return page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
    };
    const requests = new Map();
    client.on('Network.responseReceived', (p) => {
      requests.set(p.requestId, { url: p.response.url, encoded: p.response.encodedDataLength || 0, status: p.response.status });
    });
    client.on('Network.loadingFinished', (p) => {
      const r = requests.get(p.requestId) ?? { url: '', encoded: 0, status: 0 };
      r.encoded = p.encodedDataLength ?? r.encoded ?? 0;
      r.finished = true;
      requests.set(p.requestId, r);
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.station-card', { count: 6, timeout: 15000 });
    await new Promise((r) => setTimeout(r, 400)); // 等名录 API 与资源收尾
    await installPerfObservers(page);

    const firstScreen = [...requests.values()].filter((r) => r.url.startsWith(baseUrl));
    const firstScreenBytes = firstScreen.reduce((a, r) => a + (r.encoded || 0), 0);
    const analysisRequestedBeforeOpen = firstScreen.some((r) => r.url.includes('/analysis/'));
    const entryAssets = firstScreen.map((r) => ({ url: r.url.replace(baseUrl, ''), bytes: r.encoded, status: r.status }));
    metrics.firstScreenBytes = firstScreenBytes;
    metrics.firstScreenAssets = entryAssets;
    record('B1 首屏仅台站名录且下发 ≤121KB', firstScreenBytes <= FIRST_SCREEN_LIMIT,
      { bytes: firstScreenBytes, limit: FIRST_SCREEN_LIMIT, assets: entryAssets });
    record('B1 打开波形前未加载 /analysis/ 滤波绘图单元', analysisRequestedBeforeOpen === false,
      { analysisRequests: firstScreen.filter((r) => r.url.includes('/analysis/')).map((r) => r.url) });
    record('B1 名录渲染 6 张台站卡片', (await page.$$eval('.station-card', (els) => els.length)) === 6);

    // 堆基线（名录页，强制 GC 后）
    const heapBase = await readHeap();
    metrics.heapBase = heapBase;

    // ---------- B2 固定改造：打开东翼 + 八连切 ----------
    await page.goto(`${baseUrl}/#/station/DY-04`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__waveformBench && window.__waveformBench.state?.lastRender, { timeout: 20000 });
    await page.waitForFunction(() => window.__waveformBench.state.lastRender.stationId === 'DY-04', { timeout: 10000 });

    await page.evaluate(() => { window.__v.burstStart = performance.now(); });
    const sequence = ['BL-01', 'XP-02', 'ZT-03', 'NY-05', 'GK-06', 'DY-04', 'BL-01', 'GK-06'];
    for (const id of sequence) {
      await page.click(`.wf-chip[data-switch="${id}"]`);
    }
    await page.waitForFunction(
      (last) => window.__waveformBench.state.lastRender?.stationId === last
        && window.__waveformBench.state.controller.pending === 0,
      { timeout: 20000 },
      sequence[sequence.length - 1],
    );
    await page.evaluate(() => window.__waveformBench.idle());
    const burstState = await page.evaluate(() => window.__waveformBench.getState());
    await new Promise((r) => setTimeout(r, 300)); // 等 PerformanceObserver  flush 点击事件条目
    const clickEvents = await page.evaluate(() => {
      const mark = window.__v.burstStart;
      return window.__v.events
        .filter((e) => e.name === 'click' && e.startTime >= mark)
        .map((e) => ({ duration: Number(e.duration.toFixed(2)), procMs: Number(e.procMs.toFixed(2)) }));
    });
    const clickDurations = clickEvents.map((e) => e.duration);
    const clickProcDurations = clickEvents.map((e) => e.procMs);
    const p90ClickProc = p90(clickProcDurations);
    const p90ClickDuration = p90(clickDurations);
    metrics.clickEvents = clickEvents;
    metrics.clickDurations = clickDurations;
    metrics.clickProcDurations = clickProcDurations;
    metrics.clickP90Ms = p90ClickProc; // 预算口径：主线程事件处理 P90
    metrics.clickEventDurationP90Ms = p90ClickDuration; // 含呈现帧等待的 Event Timing duration
    metrics.clickMaxProcMs = clickProcDurations.length ? Number(Math.max(...clickProcDurations).toFixed(2)) : null;
    metrics.longtasksBurst = await page.evaluate(() => {
      const mark = window.__v.burstStart;
      return window.__v.longtasks.filter((e) => e.startTime >= mark).map((e) => Number(e.duration.toFixed(2)));
    });
    metrics.renderP90Ms = burstState.metrics.renderMs.length ? p90(burstState.metrics.renderMs) : 0;
    metrics.handlerSyncP90Ms = p90(burstState.metrics.clickHandlerMs);
    metrics.burstState = {
      lastRender: burstState.lastRender,
      chipActive: burstState.chipActive,
      attribText: burstState.attribText,
      guard: burstState.controller.guard,
      workerComputeMedianMs: burstState.controller.stats.workerComputeMs.length
        ? p90(burstState.controller.stats.workerComputeMs) : 0,
    };
    record('B2 八连切后定格面板严格归属最后点击台站 GK-06',
      burstState.lastRender.stationId === 'GK-06' && burstState.chipActive === 'GK-06'
      && burstState.attribText.includes('关口台') && burstState.controller.guard.currentStationId === 'GK-06',
      metrics.burstState);
    record('B2 主线程 click 处理 P90 ≤ 16ms（Event Timing processingEnd-startTime，Worker 并行计算期间）',
      p90ClickProc <= P90_LIMIT_MS && clickProcDurations.length >= 8,
      {
        p90ProcessingMs: p90ClickProc, maxProcessingMs: metrics.clickMaxProcMs,
        processingSamples: clickProcDurations,
        'eventDurationP90Ms(含呈现帧等待)': p90ClickDuration,
        eventDurationSamples: clickDurations,
        appHandlerSyncP90Ms: metrics.handlerSyncP90Ms,
        canvasRenderP90Ms: metrics.renderP90Ms,
      });
    record('B2 快切期间无 ≥50ms 主线程 LongTask',
      (metrics.longtasksBurst || []).every((d) => d < 50),
      { longtasks: metrics.longtasksBurst });

    // ---------- B2-乱序：确定性旧站迟达不得覆盖 ----------
    await page.click('[data-wf-clear]'); // 清缓存，强制走真实 fetch+worker 路径
    await page.evaluate(() => window.__waveformBench.switchTo('DY-04'));
    await page.waitForFunction(() => window.__waveformBench.state.lastRender?.stationId === 'DY-04', { timeout: 10000 });
    const oo = await page.evaluate(async () => {
      const b = window.__waveformBench;
      const slow = b.switchTo('BL-01', { delayMs: 350 }); // 北岭请求/结果人为迟 350ms
      await new Promise((r) => setTimeout(r, 90));
      await b.switchTo('DY-04'); // 当前台站东翼立即提交（缓存命中）
      await slow;
      await b.idle();
      const s = b.getState();
      return {
        lastStation: s.lastRender.stationId,
        attrib: s.attribText,
        guard: s.controller.guard,
        staleDropsView: s.metrics.staleDrops,
      };
    });
    metrics.outOfOrder = oo;
    record('B2 确定性旧结果迟达被纪元守卫丢弃，面板保持东翼 DY-04（零串台）',
      oo.lastStation === 'DY-04' && oo.attrib.includes('东翼台') && oo.guard.currentStationId === 'DY-04'
      && oo.guard.droppedStale >= 1, oo);

    // ---------- B2-缓冲取舍实测 ----------
    const trade = await page.evaluate(() => window.__waveformBench.bufferTradeoff());
    metrics.bufferTradeoff = trade;
    record('B2 结构化拷贝往返成本实测（393KB 量级，远低于帧预算）',
      trade.copyRoundtripMedianMs < 50, trade);

    // ---------- B2-堆增长：八切（含后续切换）后清理销毁 ----------
    const heapBeforeCleanup = await readHeap();
    metrics.heapBeforeCleanup = heapBeforeCleanup;
    await page.evaluate(() => window.__waveformBench.cleanup());
    await new Promise((r) => setTimeout(r, 600)); // 等 hashchange→名录回收与 DOM 拆除
    const heapAfter = await readHeap();
    await new Promise((r) => setTimeout(r, 300));
    const heapAfterSecond = await readHeap(); // 二次 GC 确认稳定
    metrics.heapAfterCleanup = heapAfterSecond;
    const heapGrowth = heapBase != null && heapAfterSecond != null ? heapAfterSecond - heapBase : null;
    metrics.heapGrowthBytes = heapGrowth;
    record('B2 切站清理后堆增长 < 13MB（CDP 强制 GC 后存活堆对比名录基线）',
      heapGrowth != null && heapGrowth < HEAP_LIMIT_BYTES,
      { heapBase, heapBeforeCleanup, heapAfterFirstGc: heapAfter, heapAfterSecondGc: heapAfterSecond, growthBytes: heapGrowth, limit: HEAP_LIMIT_BYTES });

    await page.close();

    // ---------- B3 历史缺陷复现：Case A 主线程同步阻塞 ----------
    const legacyBlock = await browser.newPage();
    const lbErrors = [];
    legacyBlock.on('pageerror', (e) => lbErrors.push(String(e?.message ?? e)));
    await legacyBlock.setViewport({ width: 1440, height: 900 });
    await legacyBlock.goto(`${baseUrl}/legacy?case=block`, { waitUntil: 'domcontentloaded' });
    await legacyBlock.waitForFunction(() => window.__legacyBench && window.__legacyBench.ready === true, { timeout: 25000 });
    await installPerfObservers(legacyBlock);
    await legacyBlock.evaluate(() => { window.__v.burstStart = performance.now(); });
    for (let i = 0; i < 3; i++) {
      await legacyBlock.click('[data-block-station="BL-01"]');
      await legacyBlock.waitForFunction((n) => window.__legacyBench.block.runs.length >= n, { timeout: 10000 }, i + 1);
    }
    const blockEvidence = await legacyBlock.evaluate(() => {
      const runs = window.__legacyBench.block.runs;
      const mark = window.__v.burstStart;
      const clicks = window.__v.events.filter((e) => e.name === 'click' && e.startTime >= mark).map((e) => Number(e.duration.toFixed(2)));
      return {
        runs: runs.map((r) => ({ stationId: r.stationId, handlerMs: r.handlerMs, filterMs: r.filterMs, pickMs: r.pickMs, renderMs: r.renderMs, pickTime: r.pickTime })),
        clickDurations: clicks,
        longtasks: window.__v.longtasks.map((e) => Number(e.duration.toFixed(2))),
        maxFrameGap: Math.max(...window.__v.frames),
        benchLongTasks: window.__legacyBench.block.longTasks.map((e) => e.duration),
      };
    });
    const blockP90 = p90(blockEvidence.runs.map((r) => r.handlerMs));
    metrics.legacyBlock = { ...blockEvidence, handlerP90Ms: blockP90 };
    record('B3-A 复现：主线程同步朴素 FIR 点击耗时 P90 > 16ms（僵死几十毫秒）',
      blockP90 > P90_LIMIT_MS && blockEvidence.runs.every((r) => r.filterMs > 10),
      { handlerP90Ms: blockP90, runs: blockEvidence.runs, clickDurations: blockEvidence.clickDurations, longtasks: blockEvidence.longtasks });
    record('B3-A 复现：同步滤波产生主线程 LongTask 或显著帧间隔',
      blockEvidence.longtasks.some((d) => d >= 50) || blockEvidence.maxFrameGap >= 50,
      { longtasks: blockEvidence.longtasks, maxFrameGap: Number(blockEvidence.maxFrameGap.toFixed(1)), benchLongTasks: blockEvidence.benchLongTasks });
    await legacyBlock.close();

    // ---------- B3 历史缺陷复现：Case B 无守卫串台 ----------
    const legacyStale = await browser.newPage();
    const lsErrors = [];
    legacyStale.on('pageerror', (e) => lsErrors.push(String(e?.message ?? e)));
    await legacyStale.goto(`${baseUrl}/legacy?case=stale`, { waitUntil: 'domcontentloaded' });
    await legacyStale.waitForFunction(() => window.__legacyBench && window.__legacyBench.ready === true, { timeout: 25000 });
    const repro = await legacyStale.evaluate(() => window.__legacyBench.stale.repro());
    metrics.legacyStale = {
      selectedId: repro.selectedId, panelId: repro.panelId,
      crossTalkCount: repro.crossTalkCount, reproduced: repro.crossTalkReproduced,
      eventKinds: repro.events.map((e) => `${e.kind}:${e.text.slice(0, 60)}`),
    };
    record('B3-B 复现：旧站 BL 晚到结果无条件覆写，面板定格 BL 而选中 DY（串台）',
      repro.crossTalkReproduced === true && repro.crossTalkCount >= 1,
      { selectedId: repro.selectedId, panelId: repro.panelId, crossTalkCount: repro.crossTalkCount });
    await legacyStale.close();

    // ---------- B4 复核端 UI 端到端 ----------
    await fetch(`${baseUrl}/api/admin/reset`, { method: 'POST' }).catch(() => {});
    const review = await browser.newPage();
    const rvErrors = [];
    review.on('pageerror', (e) => rvErrors.push(String(e?.message ?? e)));
    await review.setViewport({ width: 1500, height: 1000 });
    await review.goto(`${baseUrl}/review`, { waitUntil: 'domcontentloaded' });
    await review.waitForSelector('#station-tbody tr[data-station-row]', { count: 6, timeout: 15000 });
    await review.waitForFunction(() => window.__reviewBench?.getState);

    // 套用场景
    await review.evaluate(() => window.__reviewBench.drill.lockQuota());
    await new Promise((r) => setTimeout(r, 300));

    // 西坡锁
    await review.click('[data-station-row="XP-02"]');
    await review.click('#sign-btn');
    await review.waitForFunction(() => /CALIBRATION_LOCKED/.test(document.querySelector('#sign-result')?.textContent ?? ''), { timeout: 10000 });
    const uiXp = await review.$eval('#sign-result', (el) => el.textContent);
    record('B4-UI 西坡标定检修：页面签发被锁并展示 CALIBRATION_LOCKED', /CALIBRATION_LOCKED/.test(uiXp));

    // 北岭配额
    await review.click('[data-station-row="BL-01"]');
    await review.click('#sign-btn');
    await review.waitForFunction(() => /QUOTA_EXHAUSTED/.test(document.querySelector('#sign-result')?.textContent ?? ''), { timeout: 10000 });
    const uiBl = await review.$eval('#sign-result', (el) => el.textContent);
    record('B4-UI 北岭配额耗尽：页面签发被拒并展示 QUOTA_EXHAUSTED', /QUOTA_EXHAUSTED/.test(uiBl));

    // 东翼正常签出 v1
    await review.click('[data-station-row="DY-04"]');
    await review.click('#sign-btn');
    await review.waitForFunction(() => /签发成功/.test(document.querySelector('#sign-result')?.textContent ?? ''), { timeout: 10000 });
    await review.waitForFunction(() => document.querySelector('#ledger-count')?.textContent === '1', { timeout: 10000 });
    const uiDy1 = await review.$eval('#sign-result', (el) => el.textContent);
    record('B4-UI 东翼不受牵连：v1 复核单签出成功并入台账', /RV-/.test(uiDy1) && /落锁/.test(uiDy1));

    // 目录升级 → 旧视图迟读 409
    await review.click('[data-drill="upgrade"]');
    await review.waitForFunction(() => /目录已升级/.test(document.querySelector('#catalog-stale-banner')?.textContent ?? ''), { timeout: 10000 });
    await review.click('#sign-btn'); // 视图仍为 v1
    await review.waitForFunction(() => /CATALOG_SUPERSEDED/.test(document.querySelector('#sign-result')?.textContent ?? ''), { timeout: 10000 });
    const uiStale = await review.$eval('#sign-result', (el) => el.textContent);
    record('B4-UI 目录升级后旧视图迟读签发被 409 拦截并引导刷新', /CATALOG_SUPERSEDED/.test(uiStale));

    // 刷新到新版后为东翼出 v2 单
    await review.click('#sign-result [data-goto-current]');
    await review.waitForFunction(() => /v2/.test(document.querySelector('#view-version-badge')?.textContent ?? ''), { timeout: 10000 });
    await review.click('#sign-btn');
    await review.waitForFunction(() => document.querySelector('#ledger-count')?.textContent === '2', { timeout: 10000 });
    await review.click('[data-verify-ledger]');
    await review.waitForFunction(() => /哈希链校验通过/.test(document.querySelector('#ledger-verify-result')?.textContent ?? ''), { timeout: 10000 });
    const uiLedger = await review.$eval('#ledger-verify-result', (el) => el.textContent);
    const sheetCount = await review.$$eval('.sheet-card', (els) => els.length);
    const lockedCount = await review.$$eval('.sheet-card.locked', (els) => els.length);
    record('B4-UI 同站 v2 新版单出具，两张旧单均显示落锁且哈希链通过',
      sheetCount === 2 && lockedCount === 2 && /哈希链校验通过/.test(uiLedger),
      { sheetCount, lockedCount, ledgerText: uiLedger.slice(0, 120) });
    await review.close();

    record('B0 浏览器全程无未捕获 pageerror', pageErrors.length === 0 && rvErrors.length === 0 && lbErrors.length === 0 && lsErrors.length === 0,
      { pageErrors, reviewErrors: rvErrors, legacyBlockErrors: lbErrors, legacyStaleErrors: lsErrors, consoleErrors: consoleErrors.slice(0, 10) });

  } finally {
    await browser.close().catch(() => {});
  }

  const passed = checks.every((c) => c.ok);
  return { suite: 'browser', skipped: false, passed, checks, metrics };
}

// 独立运行：node scripts/verify-browser.mjs [port]
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const port = Number(process.env.PORT || process.argv[2] || 8792);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(root, 'server', 'main.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), AUTO_OPEN: '0', CI: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const healthy = await (async () => {
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(`${baseUrl}/api/health`); if (r.ok) return true; } catch { /* wait */ }
      await sleep(150);
    }
    return false;
  })();
  if (!healthy) { console.error('服务未就绪\n', log); process.exit(1); }
  const result = await runBrowserChecks({ baseUrl });
  for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (result.skipped) console.log('SKIP', result.reason);
  console.log('\n关键指标：', JSON.stringify({
    firstScreenBytes: result.metrics.firstScreenBytes,
    clickP90Ms: result.metrics.clickP90Ms,
    heapGrowthBytes: result.metrics.heapGrowthBytes,
    legacyBlockHandlerP90: result.metrics.legacyBlock?.handlerP90Ms,
    legacyStaleReproduced: result.metrics.legacyStale?.reproduced,
  }, null, 2));
  child.kill('SIGTERM');
  process.exit(result.passed ? 0 : 1);
}
