// 单机自启入口：node server/main.js [port]
// 启动时依固定种子合成整份台网采样集（NetworkStore 构造即完成），
// 随后仅用 Node 内置模块起 HTTP 服务，无 node_modules、无构建步骤。

import { createServer } from './http-server.js';
import { NetworkStore } from './store.js';
import { spawn } from 'node:child_process';

const preferredPort = Number(process.env.PORT || process.argv[2] || 8787);
const AUTO_OPEN = process.env.AUTO_OPEN !== '0' && process.env.CI !== 'true';

const store = new NetworkStore();
const server = createServer(store, {
  logger: (tag, err) => console.error(`[${tag}]`, err),
});

function listen(port, attempt = 1) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 12) {
      const next = preferredPort + attempt;
      console.warn(`端口 ${port} 被占用，尝试 ${next} ...`);
      listen(next, attempt + 1);
    } else {
      console.error('服务启动失败：', err);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log('');
    console.log('════════════════════════════════════════════════════');
    console.log('  地震监测台网 · 多通道波形分析台 / 震情复核端');
    console.log('  固定种子:', store.seed, '| 台站:', store.listStations().length,
      '| 目录:', store.currentVersionId);
    console.log('────────────────────────────────────────────────────');
    console.log(`  分析台（台站名录入口） : ${url}`);
    console.log(`  震情复核端             : http://127.0.0.1:${port}/review`);
    console.log(`  历史缺陷复现（对照用） : http://127.0.0.1:${port}/legacy`);
    console.log(`  健康检查               : http://127.0.0.1:${port}/api/health`);
    console.log('  停止服务：Ctrl+C');
    console.log('════════════════════════════════════════════════════');
    console.log('');
    if (AUTO_OPEN) openBrowser(url);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd'
    : process.platform === 'darwin' ? 'open'
      : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => { /* 无桌面环境时静默，手动访问即可 */ });
    child.unref();
  } catch {
    /* 无头/容器环境忽略 */
  }
}

const shutdown = (sig) => {
  console.log(`\n收到 ${sig}，正在关闭 ...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

listen(preferredPort);
