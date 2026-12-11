// 独立运行 API 场景检验：node scripts/verify-api.mjs [port]
// 自行拉起 server/main.js（固定种子），结束后关闭子进程。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runApiChecks } from './api-checks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || process.argv[2] || 8791);
const baseUrl = `http://127.0.0.1:${port}`;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitHealthy(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return true;
    } catch { /* 服务尚未起来 */ }
    await sleep(150);
  }
  return false;
}

const child = spawn(process.execPath, [path.join(root, 'server', 'main.js')], {
  cwd: root,
  env: { ...process.env, PORT: String(port), AUTO_OPEN: '0', CI: 'true' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

const shutdown = () => {
  if (!child.killed) {
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 2000).unref();
  }
};
process.on('SIGINT', () => { shutdown(); process.exit(130); });
process.on('SIGTERM', () => { shutdown(); process.exit(143); });

try {
  const healthy = await waitHealthy();
  if (!healthy) {
    console.error('服务未在超时内就绪。服务日志：\n', serverLog);
    process.exit(1);
  }
  const result = await runApiChecks(baseUrl);
  for (const c of result.checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!c.ok) console.log('       ', JSON.stringify(c.detail));
  }
  console.log(`\nAPI 场景检验 ${result.passed ? '全部通过 ✅' : '存在失败 ❌'}（${result.checks.length} 项）`);
  shutdown();
  process.exit(result.passed ? 0 : 1);
} catch (err) {
  console.error('检验执行异常：', err);
  console.error('服务日志：\n', serverLog);
  shutdown();
  process.exit(1);
}
