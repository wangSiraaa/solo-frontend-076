# 地震监测台网 · 多通道波形后台滤波寻相分析台 + 震情复核端

面向震情值班场景的一套**单机自启**系统：多座监测台站、每站 6 通道、数千至上万采样点的
固定种子动态合成序列；后台 Web Worker 执行带通滤波与初至波拾取；连续快切台站时
靠**会话纪元守卫**保证波形曲线与拾取时刻严密归属当前台站，零卡顿、零串台。
配套**震情复核端**对接台网目录版本与选定震相拾取，联动台站标定检修开关与速报签发配额，
目录升级可出具新版复核单，既有复核单 append-only 哈希落锁、不可变动。

- 零运行时依赖、零构建步骤：服务端仅用 Node 内置模块；前端为原生 ESM + Canvas + Module Worker。
- 仓内**没有** `node_modules`、`dist/`、打包产物或数据文件；采样集由启动程序依固定种子
  `20261211` 在内存中确定性合成，每次启动得到同一份台网。
- 已用同一台网采样集完成三处对照检验：`core 12/12`、`api 18/18`、`browser 18/18` 全部通过
  （`reports/verification-report.md`，截图见 `reports/screenshots/`）。

---

## 1. 快速开始

要求 Node.js ≥ 18（开发与自检环境为 Node 20 / linux-arm64）。

```bash
# 方式一：npm 脚本（等价 node server/main.js）
npm start

# 方式二：单机自启脚本（Linux/macOS）
./start.sh            # 默认 127.0.0.1:8787，端口被占自动顺延 8788…
PORT=8800 ./start.sh  # 指定端口

# Windows
start.cmd            # 或：node server\main.js
```

启动后终端打印三个入口（无桌面/容器中不会尝试开浏览器，可用 `AUTO_OPEN=0`、`CI=true` 关闭）：

| 入口 | 地址 | 说明 |
| --- | --- | --- |
| 波形分析台（台站名录） | `http://127.0.0.1:8787/` | 进页只有名录；打开波形时才动态加载滤波/绘图单元 |
| 震情复核端 | `http://127.0.0.1:8787/review` | 目录版本、拾取签发、拦截反馈、落锁台账、演练控制台 |
| 历史缺陷复现（对照用） | `http://127.0.0.1:8787/legacy` | 刻意保留两类旧毛病，仅供检验对照，不接入生产入口 |

全部接口与静态资源均由同一个 Node HTTP 服务提供，仅绑定回环地址。

### 一键检验

```bash
npm run verify          # 核心同集 + API 场景 + 浏览器实证，产出 reports/verification-report.{json,md}
npm run check:core      # 仅 DSP 拾取对拍 / 纪元守卫 / 编解码（无需浏览器）
npm run verify:api      # 自启服务跑复核端 18 项 API 场景
npm run verify:browser  # 自启服务跑浏览器 18 项实证（需可用 Chrome/Chromium 与 Puppeteer）
```

浏览器检验会按 `CHROME_BIN` → 常见系统 Chrome 路径 → Puppeteer 缓存的顺序查找浏览器；
Puppeteer 仅为可选自检依赖（本仓未声明依赖，自检工具装在仓库外 `/tmp/vtool`）。
找不到浏览器时浏览器套件标记 `skipped`，核心与 API 检验仍照常判定。

---

## 2. 台网采样集（固定种子，启动合成）

`server/seed.js` 定义 6 座台站，每站 6 通道（`HHZ/HHN/HHE/SHZ/SHN/SHE`），采样率 100 Hz：

| 台站 | ID | 每通道点数 | P 真值(s) | 角色 |
| --- | --- | --- | --- | --- |
| 北岭台 | `BL-01` | 16,384 | 34.60 | 最长序列，历史慢算站 |
| 西坡台 | `XP-02` | 8,192 | 27.80 | 演练中置「标定检修」 |
| 中台台 | `ZT-03` | 12,288 | 41.20 | 中长序列 |
| 东翼台 | `DY-04` | 6,144 | 22.40 | 正常观测、有额度的对照主角 |
| 南峪台 | `NY-05` | 8,192 | 31.90 | 标准序列 |
| 关口台 | `GK-06` | 10,240 | 38.50 | 万点序列 |

合成模型：确定性 PRNG（mulberry32，种子 `20261211`）→ 着色背景地脉动 + 12.5/24 Hz 文化干扰 +
快速起振短衰减的 P 波阻尼正弦子波（各通道带移动时差、增益、极性）+ 较晚低频 S 波 + 事后尖峰。
每通道同时写入合成真值到时，供 `scripts/check-core.mjs` 对拍拾取精度。

波形容器 `SEISWAVE`（`public/analysis/wave-codec.js`，前后端同构）：88 字节小端头
（magic/版本/种子/fs/通道数/点数/台站码/通道码）+ 平面 `Float32LE[channel][sample]`，
`GET /api/stations/:id/waveform` 以 `application/octet-stream` 下发。

---

## 3. 波形分析台：后台滤波寻相与零串台

### 3.1 动态加载与首屏预算

`/` 的首屏只有 `index.html + assets/theme.css + assets/entry.css + assets/entry.js +
/api/stations`（实测 CDP `encodedDataLength` 合计 **20,073 字节 ≈ 19.6 KB**，远低于
121 KB 上限）。点击「打开波形分析」并进入 `#/station/:id` 时，入口才
`import('/analysis/waveform-view.js')`，连带按需加载：

- `waveform-view.js`（视图装配/交互/检验钩子）
- `waveform-controller.js`（拉取、Worker 生命周期、缓存、纪元裁决）
- `plot.js`（Canvas 多通道绘制/抽稀/标记/悬停核验/回放）
- `dsp.js`（滤波与拾取，Worker 与 Node 目录生成共用）
- `session-guard.js`（纪元守卫纯逻辑）、`wave-codec.js`
- `filter-worker.js`（Module Worker）与 `waveform.css`（动态注入）

检验通过 CDP Network 断言：打开波形前**不请求**任何 `/analysis/` 单元。

### 3.2 后台处理链路（`public/analysis/dsp.js` + `filter-worker.js`）

1. **带通**：RBJ Cookbook Butterworth 节（Q=1/√2），高通 1.5 Hz + 低通 18 Hz，
   各 2 节级联为 8 阶带通；转置直接 II 型 biquad，O(N)，单站 6 通道 Worker 计算中位约 2–4 ms。
2. **初至触发**：RMS STA/LTA（STA 0.25 s / LTA 5 s，平方前缀和 O(N)），比值 ≥ 2.3 且连续 2 点确认。
3. **精修**：触发点紧窗口（前 0.20 s / 后 0.25 s）内做 Maeda (1999) AIC，
   前后两段分别用各自均值/方差、平方和前缀 O(W) 求最小突变点。
4. 输出每通道样本/到时/置信度与台站级 P 拾取（参考分量 HHE，索引 2；失败退化为有效通道中位）。

核心同集对拍（固定种子，确定性）：6 站参考通道拾取误差 **≤ 0.04 s**；全部 36 通道
误差 **≤ 0.33 s** 且全部检出。目录 v2 使用收紧参数（2.0–16 Hz、STA 0.2 s、AIC 窗口更紧）
二次拾取，形成真实的目录修订差异。

### 3.3 零串台：SessionGuard 纪元裁决

旧毛病的根因是异步结果无归属裁决。改造后每次切换台站都 `guard.open(id)` 得到单调递增
`epoch` 并登记 `currentStationId`；Worker 回包在提交面板前必须通过
`guard.accept({epoch, stationId})`——纪元或台站任一不符即计入 `droppedStale` 并丢弃，
**绝不触碰当前面板**。控制器不 abort 旧请求（避免连锁取消复杂度），旧 fetch/旧作业的
晚到结果统一在提交边界被拦。

浏览器实证含两轮：

- 8 连切序列 `BL→XP→ZT→NY→GK→DY→BL→GK`（真实可信点击），最终定格严格为 `GK-06`；
- 确定性乱序注入：清缓存后先发起 `BL-01` 且人为延后 350 ms，90 ms 后立即切 `DY-04`，
  BL 晚到结果被守卫丢弃，面板始终为东翼台（报告中该轮守卫累计丢弃 5 条旧结果）。

画布本身把 `台站 · ID · seed · epoch · P 到时@通道 · 置信` 与 P 标签胶囊直接烙进像素，
DOM 顶栏同步显示归属，检验钩子 `window.__waveformBench.getState()` 可读取
`lastRender / chipActive / attribText / guard` 取证。

### 3.4 缓冲所有权：两种交接的取舍与本项目选择

题目点出的两种成本：

- **Transferable 所有权移交**：`postMessage(buf, [buf.buffer])` 近零拷贝、峰值内存低，
  但发送方缓冲被 detach，无法原位再读，界面侧必须另行组装展示快照；
- **结构化拷贝传回 + 前端留存只读缓冲**：有克隆开销与瞬时双份内存，但主线程保留
  raw 只读平面缓冲，可直接做多通道叠加回放、STA/LTA 叠加、悬停逐点核验与钉选。

本项目数据规模小（单站最大 6×16384×4 ≈ **384 KB**，全网 raw 约 1.3 MB），实测同一 384 KB
缓冲 15 次往返中位：结构化拷贝 **0.2 ms** vs Transfer **0.1 ms**（P90 0.8 / 0.1 ms），
拷贝开销相对 16 ms 帧预算可忽略；而视图复用与逐点核验的便利是刚需。因此**生产路径选择
结构化拷贝**：发往 Worker 的载荷只放 `data` 视图（结构化克隆会连带克隆其底层 ArrayBuffer
并保留 byteOffset，故不再同包携带 `buffer` 引用以免双份克隆）；Worker 回传独立的
`filtered` 副本；主线程快照以只读约定留存（不写入），LRU 缓存上限 6 站，
`clearCache()` 与 `destroy()`（terminate Worker、清缓存、断监听、卸 Canvas）释放引用。

实测「8 切 + 乱序 + 缓冲基准」后执行清理销毁，CDP 强制 GC 后存活 JS 堆相对名录基线
增长 **≈ 0.77 MB（< 13 MB 门槛）**。

### 3.5 交互性能

重算全部在 Worker；主线程点击处理器只做纪元切换、DOM 状态与（缓存命中时）同步渲染调度。
最终检验实测：8 次快切 click 的 Event Timing 纯处理时间
（`processingEnd - startTime`）线性 P90 **1.23 ms**、最大 2 ms；应用内点击同步计量 P90
约 1.3 ms；画布 min/max 抽稀渲染 P90 ≈ 3.3 ms；快切期间 **无 ≥50 ms LongTask**。

> 报告同时记录 Event Timing 原始 `duration`（含到下一帧呈现的等待）：在本自检环境
> （无头 ARM64 + 软渲染、60 Hz 虚拟帧）空按钮也有约 16 ms 帧底噪，快切时为 16–40 ms；
> 因此预算口径采用直接反映主线程阻塞的处理时间与 LongTask，原始 duration 仅作环境对照。
> 在带 GPU 的常规桌面 Chrome 上该值通常即处理时间 + 一个帧。

绘图还提供：六通道堆叠与按像素列 min/max 抽稀、每通道拾取三角与台站级 P 全高虚线标签、
「叠加原始波形」「STA/LTA 曲线」（按需计算）、10 s 回放游标、鼠标悬停/单击钉选的
逐通道 raw/filtered 幅值表、点击拾取表行定位。

---

## 4. 震情复核端：目录版本、锁与配额、旧单冻结

`public/review.html` + `review.js` + `review.css` 为独立页面，业务裁决全部在服务端
`server/store.js`，前端只做编排与呈现；`window.__reviewBench` 供自动检验驱动。

### 4.1 数据模型与规则

- **台站运行态**：`maintenance`（标定检修开关）、`quotaTotal/quotaRemaining`（速报签发配额）。
  开机默认全部观测；东翼 `DY-04` 额度 5，其余各 3。演练标准场景一键置为
  西坡 `XP-02` 检修开、北岭 `BL-01` 配额 0、东翼 `DY-04` 正常且额度 5。
- **目录版本（冻结快照，只增不改）**：`CAT-NET-20261211-v1`（默认参数自动拾取）与
  升级产生的 `v2`（收紧参数复核修订）。每个版本含 6 站台站级 P 拾取与 36 通道明细；
  旧版本始终可经 `GET /api/catalog?version=...` 只读迟读，内容不变。
- **复核单台账（append-only + 哈希链）**：签发成功生成 `RV-YYYYMMDD-0001` 单据，
  记录台站、目录版本、拾取 id/到时/通道/置信/质量、复核员、备注、时间戳、`sealed:true`、
  `prevHash` 与 `recordHash = sha256(稳定序列化(记录+prevHash))`，并把链头更新为该哈希；
  仅成功签发扣减配额。

`POST /api/reviews` 的服务端校验顺序与响应：

| 情况 | 状态码 / code | 行为 |
| --- | --- | --- |
| 缺 stationId/catalogVersion | 400 `BAD_REQUEST` | 拒绝 |
| 台站不存在 | 404 `STATION_NOT_FOUND` | 拒绝 |
| 目录版本不存在 | 404 `CATALOG_NOT_FOUND` | 拒绝 |
| 持旧目录版本签发（旧视图迟写） | 409 `CATALOG_SUPERSEDED`（带 `currentVersion`） | 拒绝，引导刷新到新版；旧目录仍可读 |
| 标定检修开关开启 | 422 `CALIBRATION_LOCKED` | **立拒**（优先于配额） |
| 配额 ≤ 0 | 422 `QUOTA_EXHAUSTED` | **立拒**，不扣配额 |
| 拾取不存在/无效 | 404/422 `PICK_NOT_FOUND` | 拒绝 |
| 全部通过 | 201 + 密封复核单 | 入哈希链、扣 1 配额 |

对 `GET /api/reviews/:id` 的 `PUT/PATCH/DELETE` 一律 **405 `METHOD_NOT_ALLOWED`**
（响应 `Allow: GET` 并排空请求体）；`GET /api/reviews/verify` 重算整条哈希链。
同一台站随目录升级可对 v2 再签一张新单；两张旧单均保持各自哈希不变。

浏览器 B4 端到端实测 UI：西坡点击签发即见 `CALIBRATION_LOCKED`、北岭见 `QUOTA_EXHAUSTED`、
东翼 v1 签出成功入台账（配额 5→4）、目录升级后旧视图签发收到 409 并可一键刷新、
按 v2 出具第二张单、两张卡片均显示「🔒 已落锁」、哈希链校验通过。
API 套件另以 18 项断言覆盖全部上述分支（含篡改方法、未知资源、拒绝不扣配额、R1 哈希前后一致）。

### 4.2 本机演练管理接口（仅回环）

| 方法路径 | 作用 |
| --- | --- |
| `POST /api/admin/reset` | 重置：目录回 v1、开关/配额复原、台账清空 |
| `POST /api/admin/scenario/lock-quota` | 套用「西坡检修锁 + 北岭零配额 + 东翼有额度」场景 |
| `POST /api/admin/stations/:id/flags` | `{maintenance?, quotaRemaining?, quotaTotal?}` |
| `POST /api/admin/catalog/upgrade` | 目录升级到下一版本（可传 `revisionNote`） |
| `GET /api/admin/state` | 台站/版本/台账/哈希链总览 |

管理口校验 `socket.remoteAddress` 为回环地址；服务本身也只监听 `127.0.0.1`。
复核端页面右下「演练控制台」提供同等操作，轮询目录当前版本并在升级时弹出旧视图横幅。

---

## 5. 历史缺陷复现页（`/legacy`，对照检验专用）

该页与生产台共用同一份固定种子波形，但**刻意保留两类早年实现**，由检验脚本同集对照：

- **Case A 主线程同步滤波**：启动时预取全部波形，点击台站在点击事件调用栈内直接执行
  331 抽头 Hamming 窗 FIR 带通 + 朴素直接卷积（`legacy/naive-dsp.js`，O(N·T)）。
  北岭 16384×6×331 ≈ 32.5M 乘加，实测单次点击调用栈 **48–108 ms**（P90 约 105 ms），
  并出现 105–109 ms LongTask、rAF 最大间隔 83 ms —— 还原「每切一回僵死几十毫秒」。
  生产路径同一数据改用 IIR biquad，Worker 内仅 2–4 ms 且不阻塞主线程。
- **Case B 无守卫异步覆写**：每次切换新建一个 Module Worker（`legacy/legacy-worker.js`
  跑朴素 FIR），回包**不校验归属**就无条件重绘面板。检验钩子执行确定性乱序：
  先切北岭并注入 300 ms 调度延迟 → 90 ms 后快切东翼 → 东翼先返回正常定格，
  北岭晚到结果随后把面板覆盖为 `BL-01`，而按钮选中仍是 `DY-04`，
  页面记录红色「串台覆写」事件（`window.__legacyBench.stale.repro()` 返回
  `crossTalkReproduced=true`）。生产台的 SessionGuard 对同一乱序序列零串台。

---

## 6. 目录结构

```
.
├── package.json            # 仅脚本与元信息，无 dependencies
├── start.sh / start.cmd    # 单机自启
├── .gitignore
├── server/
│   ├── main.js             # 入口：装配 store/http、端口顺延、可选开浏览器
│   ├── seed.js             # 固定种子台网合成（6 站×6 通道+真值）
│   ├── store.js            # 台站开关/配额、冻结目录版本、append-only 哈希链台账
│   └── http-server.js      # 路由、静态安全托管、二进制波形、API、回环管理口
├── public/
│   ├── index.html          # 分析台入口（首屏仅名录）
│   ├── review.html         # 震情复核端
│   ├── legacy.html        # 历史缺陷复现
│   ├── review.css / review.js
│   ├── assets/             # theme.css、entry.css、entry.js（名录+hash 路由+动态 import）
│   └── analysis/
│       ├── dsp.js          # 带通/STA-LTA/AIC（浏览器 Worker 与 Node 共用）
│       ├── wave-codec.js   # SEISWAVE 二进制容器编解码（前后端同构）
│       ├── session-guard.js# 纪元守卫（纯逻辑，可 Node 单测）
│       ├── waveform-controller.js
│       ├── waveform-view.js / waveform.css / plot.js
│       ├── filter-worker.js
│       └── legacy/         # 缺陷复现专用：legacy.js / legacy-worker.js / naive-dsp.js / legacy.css
├── scripts/
│   ├── check-core.mjs      # 核心同集检验（12 项）
│   ├── api-checks.mjs      # 复核端场景断言（18 项，可被编排器复用）
│   ├── verify-api.mjs      # 自启服务跑 API 检验
│   ├── verify-browser.mjs  # Puppeteer/CDP 浏览器实证（18 项，含 CLI）
│   └── verify.mjs          # 总编排，产出 reports/verification-report.{json,md}
└── reports/
    ├── verification-report.md / .json
    └── screenshots/        # 七个关键界面的实测截图
```

---

## 7. 检验结论（最近一次 `npm run verify`，固定种子同集）

| 检验面 | 结果 | 关键数字 |
| --- | --- | --- |
| 核心同集 `check-core` | ✅ 12/12 | 种子逐样本可复现；参考通道拾取误差 ≤0.04 s，36 通道 ≤0.33 s 全检出；守卫乱序裁决正确；容器往返一致 |
| 复核端 API `verify-api` | ✅ 18/18 | 锁/配额立拒且不扣额；东翼不受牵连签出；v1→v2 升级；旧视图 409；旧单 PUT/PATCH/DELETE 405；哈希链通过 |
| 浏览器实证 `verify-browser` | ✅ 18/18 | 首屏 **19.60 KB ≤ 121 KB**；click 处理 P90 **1.23 ms ≤ 16 ms**；清理后堆涨 **0.77 MB < 13 MB**；8 切+乱序零串台；legacy 两类毛病均还原；复核 UI 全流程通过；无未捕获 pageerror |

> 检验在 Linux/arm64 容器 + Chrome for Testing 159（Puppeteer 23，浏览器与依赖库装在
> `/tmp` 自检目录、中文字体装在用户字体目录）下完成；这些环境设施不属于仓库内容。
> 报告 JSON 含每项断言的完整 detail 与全部采样原始值；截图目录可直接查看界面效果。

### 人工走查脚本（约 3 分钟）

1. `npm start`，打开 `/`：确认首屏只有 6 张台站卡（DevTools Network 中无 `/analysis/` 请求）。
2. 点「东翼台 → 打开波形分析」：六通道波形与 P 标记定格；试叠加原始/STA-LTA、悬停逐点、回放、定位拾取。
3. 在顶部台站 chip 间快速连点 8 次以上：顶栏归属、画布烙字、右侧拾取表始终等于最后选中台站；
   状态栏「丢弃旧结果」在乱序时增长但面板不错位。
4. 打开 `/review`：点右下「套用场景」；分别选西坡/北岭签发看红条拦截；选东翼签发成功；
   点「模拟目录升级」后直接在旧视图签发 → 409；点横幅/结果里的「刷新到新版」再签发 v2；
   点「校验哈希链」；尝试对台账接口发 `PATCH`（见报告脚本断言 405）。
5. 打开 `/legacy`：Case A 连点北岭观察 40–108 ms 阻塞指标；Case B 点红色
   「确定性复现」观察 DY 选中 / BL 定格的串台现场。

---

## 8. 设计要点备忘

- **归属正确性优先于结果到达顺序**：epoch + stationId 双因子裁决是唯一提交闸门；
  缓存命中也以当前纪元重新提交，画布/ DOM 只认 `lastRender`。
- **计算与渲染分层**：DSP 纯函数同构于 Worker 与 Node（目录拾取在启动时用同一份代码生成），
  保证「分析台看到的拾取」与「复核端目录里的拾取」来自同一算法、同一份种子数据。
- **内存可治理**：结构化拷贝保留可复用只读缓冲（本场景的正确取舍），LRU + 显式 dispose +
  CDP GC 计量证明清理后堆涨远低于预算；不使用任何对象 URL/长生命周期大对象。
- **记录不可变靠机制而非约定**：台账无更新/删除路由（405），哈希链可自检，管理口仅回环，
  配额只在成功签发后扣减，拦截路径无副作用。
- **可检验性内建**：前端暴露 `window.__waveformBench` / `window.__reviewBench` /
  `window.__legacyBench`；检验脚本不依赖视觉像素即可取证，截图仅作人工复核。
