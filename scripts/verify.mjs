// 总检验编排：基于同一份固定种子台网采样集，并行覆盖题目要求的三处对照检验。
//   1) core   —— 合成/拾取对拍、纪元守卫、编解码（Node 内同构代码）
//   2) api    —— 复核端目录升级/旧视图迟读/标定锁/配额/旧单冻结（起真实服务）
//   3) browser—— 首屏预算、动态加载、P90、堆增长、零串台、legacy 复现、复核 UI
// 产出 reports/verification-report.json 与 reports/verification-report.md。
//
// 用法：node scripts/verify.mjs [--no-browser] [port]
//       node scripts/verify.mjs --report-only   仅由已有 JSON 重渲染 Markdown

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCoreChecks } from './check-core.mjs';
import { runApiChecks } from './api-checks.mjs';
import { runBrowserChecks } from './verify-browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reportsDir = path.join(root, 'reports');
fs.mkdirSync(reportsDir, { recursive: true });
const jsonPath = path.join(reportsDir, 'verification-report.json');
const mdPath = path.join(reportsDir, 'verification-report.md');

const args = process.argv.slice(2);
if (args.includes('--report-only')) {
  const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  fs.writeFileSync(mdPath, renderMarkdown(report));
  console.log('已重渲染', mdPath);
  process.exit(0);
}
const noBrowser = args.includes('--no-browser');
const port = Number(args.find((a) => /^\d{4,5}$/.test(a)) || process.env.VERIFY_PORT || 8793);
const baseUrl = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitHealthy(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      try { const r = await fetch(`${baseUrl}/api/health`); if (r.ok) return true; } catch { /* wait */ }
      await sleep(150);
    }
    return false;
  })();
}

function startServer() {
  const child = spawn(process.execPath, [path.join(root, 'server', 'main.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), AUTO_OPEN: '0', CI: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, getLog: () => log };
}

function summarizeChecks(checks) {
  return { total: checks.length, passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length };
}

function renderMarkdown(report) {
  const L = [];
  const push = (...lines) => L.push(...lines);
  push('# 地震台网波形分析台 / 震情复核端 — 对照检验报告');
  push('');
  push(`- 生成时间：${report.generatedAt}`);
  push(`- 固定种子：\`${report.seed}\`（启动程序动态合成，仓内无数据文件/构建产物）`);
  push(`- 运行环境：Node ${report.env.node} · ${report.env.platform}/${report.env.arch}${report.env.chrome ? ` · Chrome ${report.env.chrome}` : ''}`);
  push(`- 服务地址：${report.baseUrl}`);
  push('');
  push('## 一、结论速览');
  push('');
  push('| 检验面 | 结果 | 通过/总数 | 关键证据 |');
  push('| --- | --- | --- | --- |');
  const row = (name, suite, key) => {
    const s = report.suites[suite];
    if (!s) return;
    if (s.skipped) push(`| ${name} | ⏭️ 跳过 | — | ${s.reason ?? '无浏览器环境'} |`);
    else push(`| ${name} | ${s.passed ? '✅ 通过' : '❌ 失败'} | ${s.summary.passed}/${s.summary.total} | ${key(s)} |`);
  };
  row('核心同集（拾取对拍/守卫/编解码）', 'core', (s) => `参考通道最大误差 ${Math.max(...s.pickRows.map((r) => r.refErrorSec ?? 0)).toFixed(2)}s`);
  row('复核端 API 场景', 'api', () => '锁/配额/目录/冻结 18 项断言');
  row('浏览器实证（预算+串台+复现+UI）', 'browser', (s) => {
    const m = s.metrics;
    return `首屏 ${(m.firstScreenBytes / 1024).toFixed(1)}KB · P90 ${m.clickP90Ms}ms · 堆涨 ${((m.heapGrowthBytes ?? 0) / 1048576).toFixed(2)}MB`;
  });
  push('');

  const b = report.suites.browser;
  if (b && !b.skipped) {
    const m = b.metrics;
    push('## 二、三项硬性预算（浏览器实测）');
    push('');
    push('| 指标 | 门槛 | 实测 | 判定 |');
    push('| --- | --- | --- | --- |');
  const budget = (name, limitWithUnit, actual, unit, ok) => {
    push(`| ${name} | ${limitWithUnit} | ${actual}${unit} | ${ok ? '✅' : '❌'} |`);
  };
  budget('首屏下发（名录页全部资源 encoded bytes）', '≤ 121 KB', `${(m.firstScreenBytes / 1024).toFixed(2)}`, ' KB', m.firstScreenBytes <= 121 * 1024);
  budget('连续快切主线程 click 处理 P90（Event Timing processingEnd-startTime）', '≤ 16 ms', m.clickP90Ms, ' ms', m.clickP90Ms <= 16);
  budget('八切清理后 JS 堆增长（CDP 强制 GC 后存活堆对比名录基线）', '< 13 MB', ((m.heapGrowthBytes ?? 0) / 1048576).toFixed(2), ' MB', (m.heapGrowthBytes ?? Infinity) < 13 * 1024 * 1024);
    push('');
    push(`- click 纯处理耗时样本（ms）：\`${(m.clickProcDurations ?? []).join(', ')}\`，最大 ${m.clickMaxProcMs ?? '-'}ms；应用内点击同步计量 P90 ${m.handlerSyncP90Ms}ms、画布渲染 P90 ${m.renderP90Ms}ms、快切期间 LongTask：\`${JSON.stringify(m.longtasksBurst ?? [])}\`。`);
    push(`- 参考：Event Timing 原始 \`duration\`（含到下一帧呈现的等待，无头 ARM+软渲染有约 16ms 帧底噪）P90 = ${m.clickEventDurationP90Ms ?? '-'}ms，样本 \`${(m.clickDurations ?? []).join(', ')}\`；真实交互阻塞以处理耗时/LongTask 为准。`);
    push(`- 堆：基线 ${(m.heapBase / 1048576).toFixed(2)}MB → 清理前 ${(m.heapBeforeCleanup / 1048576).toFixed(2)}MB → 清理后 ${(m.heapAfterCleanup / 1048576).toFixed(2)}MB`);
    if (m.bufferTradeoff) {
      const t = m.bufferTradeoff;
      push(`- 缓冲交接实测（单缓冲 ${(t.bytesPerBuffer / 1024).toFixed(0)}KB × ${t.iterations} 次往返中位）：结构化拷贝 ${t.copyRoundtripMedianMs}ms（P90 ${t.copyRoundtripP90Ms}） vs Transfer ${t.transferRoundtripMedianMs}ms（P90 ${t.transferRoundtripP90Ms}）。生产选择结构化拷贝以保留只读 raw 缓冲供叠加回放/逐点核验。`);
    }
    push('');
    push('## 三、毛病还原 vs 改造证明（同一采样集）');
    push('');
    if (m.legacyBlock) {
      const lb = m.legacyBlock;
      push('### 3.1 旧毛病 A：主线程同步滤波拖慢交互（/legacy?case=block）');
      push('');
      push(`- 北岭台（16384 点 ×6 通道、331 抽头朴素 FIR，首次 FIR ${lb.runs[0]?.filterMs}ms/次）三次同步点击：`);
      for (const r of lb.runs) push(`  - ${r.stationId}：点击调用栈总耗时 **${r.handlerMs}ms**（FIR ${r.filterMs}ms + 拾取 ${r.pickMs}ms + 绘制 ${r.renderMs}ms），拾取 P=${r.pickTime?.toFixed(3)}s`);
      push(`- 点击耗时 P90 = **${lb.handlerP90Ms}ms**（门槛对照 16ms）；LongTask：\`${JSON.stringify(lb.longtasks)}\`；rAF 最大帧间隔 ${lb.maxFrameGap?.toFixed(1)}ms。`);
    }
    push('');
    if (m.legacyStale) {
      const ls = m.legacyStale;
      push('### 3.2 旧毛病 B：旧台站晚到结果覆写面板（/legacy?case=stale）');
      push('');
      push(`- 确定性序列：先点北岭 BL-01（注入 300ms 慢调度 + 最长序列）→ 90ms 后快切东翼 DY-04。`);
      push(`- 复现结果：选中台站 = \`${ls.selectedId}\`，面板定格归属 = \`${ls.panelId}\`，串台次数 = ${ls.crossTalkCount}，复现 = ${ls.reproduced ? '**是 ✅ 毛病被还原**' : '否 ❌'}。`);
      push('- 事件时间线：');
      for (const e of ls.eventKinds ?? []) push(`  - ${e}`);
    }
    push('');
    if (m.outOfOrder) {
      const oo = m.outOfOrder;
      push('### 3.3 改造后：纪元守卫零串台（生产分析台）');
      push('');
      push(`- 同样的“BL 迟 350ms + 立即切 DY”乱序注入：最终面板 = \`${oo.lastStation}\`，归属文案含「东翼台」，守卫丢弃旧结果 ${oo.guard.droppedStale} 次，当前纪元台站 = \`${oo.guard.currentStationId}\`。`);
      push(`- 八连切序列 ${JSON.stringify(['BL-01', 'XP-02', 'ZT-03', 'NY-05', 'GK-06', 'DY-04', 'BL-01', 'GK-06'])} 后最后定格 = \`${m.burstState?.lastRender?.stationId}\`，chip 激活 = \`${m.burstState?.chipActive}\`。`);
    }
    push('');
  }

  push('## 四、复核端场景断言（API + UI）');
  push('');
  for (const c of report.suites.api?.checks ?? []) push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
  if (b && !b.skipped) {
    push('');
    push('### 复核端 UI 流程断言');
    push('');
    for (const c of b.checks.filter((c) => c.name.startsWith('B4'))) push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
  }
  push('');
  push('## 五、核心同集拾取对拍（固定种子真值）');
  push('');
  push('| 台站 | 每通道点 | 真值 P(s) | 拾取 P(s) | 参考误差(s) | 最大通道误差(s) |');
  push('| --- | --- | --- | --- | --- | --- |');
  for (const r of report.suites.core?.pickRows ?? []) {
    push(`| ${r.station} | ${r.samples} | ${r.truthRefTime.toFixed(3)} | ${r.pickedRefTime?.toFixed(3) ?? '—'} | ${r.refErrorSec ?? '—'} | ${r.maxChannelErrorSec.toFixed(3)} |`);
  }
  push('');
  push('## 六、全部检查项');
  push('');
  for (const suiteName of ['core', 'api', 'browser']) {
    const s = report.suites[suiteName];
    if (!s) continue;
    push(`### ${suiteName}`);
    push('');
    for (const c of s.checks ?? []) push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
    push('');
  }
  push('---');
  push('本报告由 `scripts/verify.mjs` 自动生成；检验所用浏览器/Puppeteer 仅安装于 /tmp 自检工具目录，仓内无 node_modules、无 dist/build 等打包编译产出。');
  return L.join('\n');
}

async function main() {
  const started = new Date();
  const server = startServer();
  let browserResult = { suite: 'browser', skipped: true, passed: false, checks: [], metrics: {}, reason: '按 --no-browser 跳过' };
  try {
    const healthy = await waitHealthy();
    if (!healthy) {
      console.error('测试服务未就绪：\n', server.getLog());
      process.exit(1);
    }

    console.log('▶ [1/3] 核心同集检验 ...');
    const core = runCoreChecks();
    console.log(`  core: ${core.checks.filter((c) => c.ok).length}/${core.checks.length} 通过`);

    console.log('▶ [2/3] 复核端 API 场景检验 ...');
    const api = await runApiChecks(baseUrl);
    console.log(`  api : ${api.checks.filter((c) => c.ok).length}/${api.checks.length} 通过`);

    if (!noBrowser) {
      console.log('▶ [3/3] 浏览器实证检验（首次启动 Chromium 可能稍慢）...');
      try {
        browserResult = await runBrowserChecks({ baseUrl });
        if (browserResult.skipped) console.log('  browser: 跳过 -', browserResult.reason);
        else console.log(`  browser: ${browserResult.checks.filter((c) => c.ok).length}/${browserResult.checks.length} 通过`);
      } catch (err) {
        console.error('  browser 阶段异常：', err?.message ?? err);
        browserResult = {
          suite: 'browser', skipped: false, passed: false, metrics: {},
          checks: [{ name: '浏览器检验执行未完成（异常中断）', ok: false, detail: { error: String(err?.stack ?? err) } }],
        };
      }
    } else {
      console.log('▶ [3/3] 浏览器检验已按 --no-browser 跳过');
    }

    const chromeVersion = browserResult.metrics?.chrome
      ? (() => { try { return execSyncVersion(browserResult.metrics.chrome); } catch { return null; } })()
      : null;

    const report = {
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started.getTime(),
      seed: 20261211,
      baseUrl,
      env: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        chrome: chromeVersion,
      },
      suites: {
        core: { ...core, summary: summarizeChecks(core.checks) },
        api: { ...api, summary: summarizeChecks(api.checks) },
        browser: { ...browserResult, summary: summarizeChecks(browserResult.checks ?? []) },
      },
      overallPassed: core.passed && api.passed && (browserResult.skipped || browserResult.passed),
    };

    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
    fs.writeFileSync(mdPath, renderMarkdown(report));
    console.log('\n报告已写出：');
    console.log(' ', jsonPath);
    console.log(' ', mdPath);
    console.log(`\n总判定：${report.overallPassed ? '✅ 全部必检项通过' : '❌ 存在失败项'}`);
    process.exitCode = report.overallPassed ? 0 : 1;
  } catch (err) {
    console.error('编排检验异常：', err);
    console.error(server.getLog());
    process.exitCode = 1;
  } finally {
    server.child.kill('SIGTERM');
    setTimeout(() => { try { server.child.kill('SIGKILL'); } catch { /* ignore */ } }, 2000).unref();
  }
}

import { execFileSync } from 'node:child_process';
function execSyncVersion(chromePath) {
  try {
    return execFileSync(chromePath, ['--version'], {
      encoding: 'utf8',
      env: { ...process.env, LD_LIBRARY_PATH: `/tmp/chrome-libs/usr/lib/aarch64-linux-gnu:/tmp/chrome-libs/lib/aarch64-linux-gnu:${process.env.LD_LIBRARY_PATH ?? ''}` },
      timeout: 8000,
    }).trim();
  } catch { return null; }
}

main();
