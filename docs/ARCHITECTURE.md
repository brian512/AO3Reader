---
date: 2026-12-31
canonical: true
audience: ai-agent
---
# 架构与数据流（agent 速览）

**代码真源：** `src/service.js`（编排）、`src/rate-limit.js`（限频/锁）、`src/fetchers.js`（Scrapling 通道封装与错误分类）、`src/environment.js`（启动环境检查/自动安装）、`scripts/scrapling_fetch.py`（Scrapling 子进程桥接）、`src/parser.js`（AO3 解析）、`src/cache.js`（存储）、`src/server.js` + `public/`（WebUI/API）、`src/cli.js`（CLI）、`src/url.js` / `src/config.js` / `src/errors.js`（领域/配置/错误）、`scripts/setup-scrapling.js`（跨平台 `.venv` 依赖安装）。文档是导航图，如果与代码不一致以代码为准并更新本文。

### 启动环境检查与自动安装（`ao3r serve` / `npm start`）

```mermaid
flowchart TD
  START[ao3r serve] --> RUNTIME[loadConfig + createRuntime]
  RUNTIME --> CHECK[ensureServeEnvironment<br/>inspectEnvironment: Node/Python/script/Scrapling/browser]
  CHECK -->|ok| SERVE[startServer WebUI]
  CHECK -->|缺失且可自动安装 且 AO3R_AUTO_INSTALL!=0| INSTALL[runSetupInstaller<br/>node scripts/setup-scrapling.js]
  INSTALL --> RECHECK[重新 inspectEnvironment]
  RECHECK -->|ok| SERVE
  RECHECK -->|仍失败| GUIDE[打印修复建议]
  CHECK -->|缺失/AO3R_AUTO_INSTALL=0| GUIDE
  GUIDE --> SERVE
```

- 检查项与问题码：`node_version`（Node < 22）、`python_missing`/`python_version`（Python 缺失或 < 3.10）、`bridge_missing`（`scripts/scrapling_fetch.py` 不存在）、`scrapling_missing`（Scrapling 未安装，`autoInstallable: true`）、`browser_missing`（系统 Chrome 或 bundled Chromium 不可用，不自动安装只给指引）、`check_failed`。
- 默认自动安装：仅 `scrapling_missing` 触发 `node scripts/setup-scrapling.js`（跨平台创建 `.venv` 并 `pip install "scrapling[fetchers]"`）；安装后重新检查。若仍失败或 `AO3R_AUTO_INSTALL=0`，打印每项 `guidanceForIssue` 建议，WebUI 仍启动（读取本地缓存可用，抓取依赖未就绪）。
- 跨平台：`venvPythonPath()` 返回 macOS/Linux 的 `.venv/bin/python` 或 Windows 的 `.venv\Scripts\python.exe`；`resolveScraplingPython(config)` 自动解析（`config.scraplingPython` 默认 `null`，显式 env 优先）；安装器用 Node 执行，不依赖 `/bin/sh`；Windows 创建 venv 依次尝试 `python`、`py -3`、`python3`；Python 侧按平台探测 Chrome 路径（含 `Program Files` / `Program Files (x86)` / `LOCALAPPDATA`）。

## 一、端到端脑图

```mermaid
flowchart TD
  UI[WebUI public/app.js] -->|POST /api/works| API[src/server.js]
  UI -->|GET /api/works, /api/works/:id| API
  CLI[ao3r CLI src/cli.js] --> SVC[src/service.js]
  API --> SVC
  SVC -->|1. 非 refresh 查缓存| CACHE[(dataDir/works/workId/)]
  CACHE -->|命中| HIT[返回 fromCache=true, fetchedVia=cache]
  SVC -->|未命中 / refresh| LOCK[RateLimiter.withLock 文件锁]
  LOCK --> RECHECK{锁内复查缓存}
  RECHECK -->|已存在且非 refresh| HIT
  RECHECK -->|仍需抓取| SLOT[RateLimiter.waitForSlot<br/>写 lastAttemptAtMs 占位]
  SLOT --> STEALTHY[ScraplingFetcher stealthy<br/>python scripts/scrapling_fetch.py stealthy url<br/>StealthyFetcher + solve_cloudflare]
  STEALTHY -->|成功| PARSE
  STEALTHY -->|SCRAPLING_FAILED 且 mode=auto| SLOT
  SLOT --> HTTP[ScraplingFetcher http<br/>Fetcher.get TLS impersonation]
  HTTP --> PARSE[parseWorkHtml / parseSeriesHtml<br/>检测错误页 + 元数据 + 章节 Markdown]
  PARSE -->|成功| SAVE[cache.save / cache.saveSeries 原子写]
  SAVE --> DONE[返回 work/series + fetchedVia + fallback]
  PARSE -->|429/403/页面级限流| COOLDOWN[recordOutcome 写冷却期]
  COOLDOWN --> ERR[抛 typed AppError]
  HTTP -->|429/403/网络/5xx| COOLDOWN
```

### 系列同步流程（`ensureSeriesByRef`）

1. `parseAo3Target` 识别 `/series/<id>` → `key=base`，缓存命中（且系列引用的全部作品都已缓存）直接返回 `fromCache:true`。
2. 逐页抓取系列页：`limiter.withLock(() => fetchThroughChannels(pageUrl, mode, parseSeriesHtml(...)))`；每页都单独走 6s 槽位/冷却/通道降级；解析 `works`（DOM 顺序）、元数据与 `nextPageUrl`，最多 50 页，按 workId 去重保持首次顺序。
3. 按 `workIds` 顺序逐篇调用 `ensureWorkByRef`：已缓存且非 `refresh` 的作品直接命中缓存不发请求；缺失作品逐个走完整抓取流程（每个真实请求独立等 6s；Cloudflare 挑战约 19s/次，无并发）。
4. 全部作品成功后写 `series/<id>/meta.json`（含 `workIds`/`works` 摘要/`pageCount`/`fetchedAt`/`fetchedVia`/`fallback`）；中途失败保留已缓存作品，重试可断点续抓。
5. `refresh=true` 时忽略系列与作品缓存，重新抓系列页并刷新全部作品（仍受限频约束）。
6. WebUI `/api/works` 返回 `works + series` 聚合书架；系列详情 `/api/series/:id` 按 `workIds` 返回完整作品；导出按 `workIds` 顺序合并。

## 二、核心状态机

### 限频状态机（`src/rate-limit.js` + `src/service.js`）

```mermaid
stateDiagram-v2
  [*] --> Locked: withLock 获得 fetch.lock
  Locked --> RejectCooldown: state.cooldownUntilMs > now
  RejectCooldown --> [*]: RATE_LIMITED(3) / PLATFORM_BLOCKED(4)
  Locked --> WaitInterval: 冷却已过
  WaitInterval --> RecordAttempt: sleep 到 lastAttemptAtMs + minIntervalMs
  RecordAttempt --> Fetching: state.lastAttemptAtMs = now, outcome=in_flight
  Fetching --> SaveCache: 成功解析
  Fetching --> RecordCooldown: RATE_LIMITED / PLATFORM_BLOCKED
  Fetching --> FallbackOrError: SCRAPLING_FAILED 且 auto
  FallbackOrError --> WaitInterval: 重新排队（再等一个完整槽位）
  FallbackOrError --> [*]: 其他错误直接抛出
  SaveCache --> [*]: outcome=ok
  RecordCooldown --> [*]: cooldownUntilMs=max(旧值, now+max(cooldownMs,Retry-After))
```

关键不变量：
1. 任何真实网络尝试开始前，都在持有 `fetch.lock` 时把 `lastAttemptAtMs` 写入 `state.json`。
2. 连续两次尝试开始时间差 ≥ `minIntervalMs`（默认 6000，硬下限 6000）。
3. 缓存命中不获取锁、不等待、不写 `state.json`。
4. Scrapling 内置重试在 Python 桥接里固定关闭（`retries=1, retry_delay=0`），一个限频槽位只对应一次请求。
5. 429/403 只进入冷却，不自动重试；后续请求在 `waitForSlot` 快速失败。
6. `--via auto` 下 stealthy 出现 `SCRAPLING_FAILED` 降级到 http 时必须重新调用 `waitForSlot`，不会连发两次。
7. 锁内会二次检查缓存：两个并发请求同一未缓存作品时只抓一次。

### 抓取错误分类（`src/fetchers.js` + `scripts/scrapling_fetch.py` → `src/service.js`）

| 来源 | 条件 | AppError code | 退出码 | 是否 auto 降级 |
|------|------|---------------|--------|----------------|
| 桥接进程 | Python 解释器/桥接脚本不存在、kind=`unavailable`（Scrapling 未安装） | `SCRAPLING_UNAVAILABLE` | 7 | 否（两通道都依赖 Scrapling） |
| 桥接进程 | kind=`argument`（非 AO3 URL 等） | `INVALID_ARGUMENT` | 2 | 否 |
| 桥接进程/返回 | kind=`browser_unavailable` / `timeout` / `fetch_error`，或超时/取页异常 | `SCRAPLING_FAILED` | 1 | 是（仅 stealthy→http，且重新等一个槽位） |
| Scrapling 响应 | status 429 / 页面级 robot 文本 | `RATE_LIMITED` | 3 | 否（进冷却） |
| Scrapling 响应 | status 403（含 Cloudflare "Shields are up!" 挑战） | `PLATFORM_BLOCKED` | 4 | 否（进冷却） |
| Scrapling 响应 | status 404 | `NOT_FOUND` | 5 | 否 |
| Scrapling 响应 | 其他非 2xx | `UPSTREAM_ERROR` | 1 | 否 |
| 解析 | restricted / 登录墙 | `LOGIN_REQUIRED` | 6 | 否 |
| 解析 | 404 / Page Not Found / 删除 | `NOT_FOUND` | 5 | 否 |
| 解析 | 无 `#workskin` / 无章节正文 / 成人确认页 | `PARSE_ERROR` / `UPSTREAM_ERROR` | 1 | 否 |

`--via stealthy` / `--via http` 时不做任何降级；`auto` 依次尝试 `stealthy`、`http`，但仅 `SCRAPLING_FAILED` 允许降级。

## 三、模块与文件

| 文件 | 关键导出 / 职责 |
|------|----------------|
| `src/url.js` | `parseAo3Target(input)`：数字 id、`/works/<id>`、`/works/<id>/chapters/<cid>`、`/series/<id>` 或 archiveofourown.org URL，输出 `{type:'work'|'series', ...}`；白名单域名；拒绝 `/works/search`、`/tags/...`、`/downloads/`、`/series/<id>/bookmarks` 等；`parseWorkRef`/`parseSeriesRef` 类型收窄；`isValidWorkId`/`isValidSeriesId` |
| `src/config.js` | `loadConfig(env)`：默认值、`AO3R_MIN_INTERVAL_MS >= 6000` 校验、Scrapling 解释器（`scraplingPython` 默认 `null`，由 `resolveScraplingPython` 自动选 `.venv/bin/python` 或 `.venv\Scripts\python.exe`，否则 `python3`/`python`）、`venvPythonPath(root, platform)`、脚本路径、超时、headless/realChrome/disableResources/solveCloudflare/impersonate/proxy/userAgent、端口 |
| `src/errors.js` | `AppError(code, message, {retryAtMs, retryAfterMs, details})`、`toAppError`、退出码/HTTP 状态映射、`toResponseJSON()`；错误码含 `SCRAPLING_UNAVAILABLE`(7)、`SCRAPLING_FAILED`(1) |
| `src/parser.js` | `parseHtml`、`parseWorkHtml(html,{workId})`、`parseSeriesHtml(html,{seriesId,pageUrl})`（系列元数据/有序作品/分页链接）、`htmlToMarkdown`、`textOf`、`findAll/findFirst`；错误页检测 |
| `src/exporter.js` | `workToTxt`（元数据头+简介/注释+章节纯文本）、`workToMarkdown`、`seriesToTxt`/`seriesToMarkdown`/`exportSeries`（系列头 + 按 `workIds` 顺序合并，`【第 i / N 篇】` 分隔）、`markdownToPlainText`、`safeFilename`（Windows 非法字符/保留名/80 字符截断）、`exportWork(work,'txt'\|'md')`、`writeExportFile`；纯函数可单测 |
| `src/cache.js` | `createCache(dataDir)` → 作品 `get/save/list/has/dirFor/workDir` + 系列 `getSeries/saveSeries/listSeries/seriesDirFor`；临时文件 + rename 原子写 |
| `src/rate-limit.js` | `RateLimiter`：`withLock`, `waitForSlot`, `recordOutcome`, `status` |
| `src/environment.js` | `ensureServeEnvironment(config,{env,log,warn,inspect,autoInstall,runInstall})`：启动环境检查、缺失项提示、自动运行安装器并复查、打印修复建议（不阻断 WebUI 启动）；`runSetupInstaller` 用 `process.execPath` 跨平台执行 `scripts/setup-scrapling.js`；`formatEnvironmentSummary`、`guidanceForIssue` |
| `src/fetchers.js` | `createScraplingFetcher(config,{mode:'stealthy'\|'http',execImpl,existsSyncImpl})`：检查桥接脚本/解释器是否存在，子进程调用 `<python> <script> <mode> <canonicalUrl>`，解析 JSON、映射 status/challenge/robot 与错误 kind；`inspectEnvironment(config,{execImpl,existsSyncImpl,nodeVersion})` 返回 `{ok,checks,issues}`；`checkScrapling(config,{...})` 执行 `--check`；`detectHtmlBlock`、`parseRetryAfter`、`parseBridgeOutput` |
| `scripts/scrapling_fetch.py` | 子进程桥接：`StealthyFetcher.fetch`（`headless`, `real_chrome`, `timeout` ms, `retries=1`, `retry_delay=0`, `disable_resources`, `solve_cloudflare`, 可选 `proxy`/`extra_headers`）或 `Fetcher.get`（`timeout` s, `retries=1`, `retry_delay=0`, `impersonate`, `stealthy_headers=True`, 可选 `proxy`/`headers`）；`--check` 输出 Python/Scrapling/浏览器状态；stdout 单个 JSON，日志走 stderr；校验 URL 仅允许 AO3 `/works/` |
| `scripts/setup-scrapling.js` | 跨平台 Node 安装器（`npm run setup`）：检测/创建 `.venv`（Windows `Scripts\python.exe`，macOS/Linux `bin/python`；Windows 尝试 `python`/`py -3`/`python3`），执行 `pip install --upgrade pip` 与 `pip install "scrapling[fetchers]"` |
| `src/service.js` | `createService({config,cache,limiter,fetchers,clock,logger})` → `ensureTarget`（按 `parseAo3Target` 分流 work/series）、`ensureWork`/`ensureSeries`、`getWork`/`getSeries`、`listWorks`/`listSeries`、`readContent`、`status`；通道列表 `stealthy`/`http`；降级仅对 `SCRAPLING_FAILED`；系列逐请求过限频 |
| `src/runtime.js` | `createRuntime(env, overrides)` 装配 config/cache/limiter/fetchers/service |
| `src/server.js` | `createServer({service,publicDir})`、`startServer({service,config,port,host})` |
| `src/cli.js` | `runCli(argv, io)`：命令解析、`--format`、`--via`、`--refresh`、`--no-content`、`setup` 检查 Scrapling；错误输出 |
| `public/*` | `index.html` 结构；`style.css`（浅/深色变量、响应式）；`app.js`（书架/阅读器/系列与分篇折叠展开（书架折叠状态持久化在 `localStorage` `ao3r-collapsed-series`）/右下角一键回顶部/状态轮询）；`markdown.js`（纯函数安全渲染，可单测） |

### Node ↔ Python 桥接协议

- 调用：`<python> scripts/scrapling_fetch.py <stealthy|http> <canonicalUrl>`；环境变量传递配置：`AO3R_SCRAPLING_TIMEOUT_MS`、`AO3R_SCRAPLING_HEADLESS`、`AO3R_SCRAPLING_REAL_CHROME`、`AO3R_SCRAPLING_DISABLE_RESOURCES`、`AO3R_SCRAPLING_SOLVE_CLOUDFLARE`、`AO3R_SCRAPLING_IMPERSONATE`、`AO3R_SCRAPLING_PROXY`、`AO3R_SCRAPLING_USERAGENT`、`PYTHONIOENCODING=utf-8`。
- 成功 stdout：`{ok:true,status,url,html,headers:{retry-after?,content-type?,location?},elapsedMs}`。
- 失败 stdout：`{ok:false,error:{kind,message}}`；`kind ∈ unavailable | argument | browser_unavailable | timeout | fetch_error`。
- Node 侧子进程超时为 `scraplingTimeoutMs + 15000`；Python 侧 `StealthyFetcher` 的 timeout 用毫秒、`Fetcher` 用秒。
- Scrapling 日志走 stderr；Node `parseBridgeOutput` 仍容错前置日志行。`--check` 输出 `{ok,python,pythonOk,scraplingVersion,browser:{mode,available,path,hint},issues:[{code,message}]}`，失败时附带 `error:{kind:'unavailable',message}`；问题码 `python_version` / `scrapling_missing` / `browser_missing`。
- 默认 `solve_cloudflare=True`：AO3 在风控网络返回 403 Cloudflare 托管挑战（"Shields are up!"，含 `_cf_chl_opt`），StealthyFetcher 求解后返回正常作品页（实测约 18 秒）；纯 `Fetcher`（http 模式）在挑战下返回 403 → `PLATFORM_BLOCKED`。
- 浏览器探测（Python `detect_browser`）：`AO3R_SCRAPLING_REAL_CHROME=1` 检查 macOS Chrome app、Linux `google-chrome`/`chromium`、Windows `Program Files`/`Program Files (x86)`/`LOCALAPPDATA` 下的 `chrome.exe` 及 `PATH`；`=0` 时通过 patchright 获取 bundled Chromium 可执行路径。缺失时返回 `browser.hint` 给启动检查/`ao3r setup`。

## 四、存储布局与数据 schema

```text
<dataDir>/                          # 默认 ~/.ao3reader（AO3R_DATA_DIR 可覆盖）
├── state.json                      # 限频/冷却状态（RateLimiter）
├── fetch.lock                      # 跨进程抓取锁（抓取结束即删）
├── works/
│   └── <workId>/
│       ├── meta.json               # 作品元数据 + 抓取溯源（schemaVersion: 1）
│       └── content.md              # 章节 Markdown（UTF-8）
└── series/
    └── <seriesId>/
        └── meta.json               # 系列元数据 + workIds（有序）+ works 摘要 + 抓取溯源
```

`series/<seriesId>/meta.json` 字段：`schemaVersion`、`seriesId`、`url`、`canonicalUrl`、`title`、`creators`、`summary`、`notes`、`begun`、`updated`、`stats{words,works,complete,bookmarks}`、`workIds`（严格按系列顺序）、`works[{workId,title,authors,fandoms}]`、`pageCount`、`fetchedAt`、`fetchedVia`、`fallback`、`fetchedUrl`。系列本身不另存正文，导出/阅读时按 `workIds` 从 `works/` 读取并合并。

`meta.json` 字段（由 `parseWorkHtml().meta` + `service.js` 补充）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `schemaVersion` | number | 当前 1 |
| `workId` / `url` / `canonicalUrl` | string | 作品 id、来源链接、抓取 URL |
| `title` / `authors` | string / string[] | 标题、作者（`a[rel=author]` 文本，多个去重） |
| `fandoms` `warnings` `categories` `relationships` `characters` `tags` | string[] | AO3 标签；`tags` 对应 Additional Tags（`dd.freeform`） |
| `rating` | string | `dd.rating` 首个 tag |
| `language` | string | `dd.language` 文本 |
| `words` | number\|null | `dl.stats dd.words` 去逗号解析 |
| `chaptersText` | string | 如 `"9/?"`、`"2/3"`、`"1"` |
| `chapterCount` | number | 实际抓取到的章节节点数 |
| `publishedChapters` / `totalChapters` | number\|null | 从 `chaptersText` 拆 `x/y`；`?` → null |
| `published` / `updated` | string | `dd.published` / `dd.status`（Updated） |
| `summary` / `notes` / `endNotes` | string | 摘要、作品 start notes、`#work_endnotes` 文本（去 heading） |
| `stats` | object | `{comments,kudos,bookmarks,hits}`（number\|null） |
| `chapterList` | array | `[{index,title,chars}]`，`chars` 为章节 Markdown 长度 |
| `fetchedAt` | ISO string | 抓取时间（service 注入的 clock） |
| `fetchedVia` | `"stealthy"` \| `"http"` | 实际成功的 Scrapling 模式（旧缓存可能保留历史值如 `"opencli"`） |
| `fallback` | boolean | 是否由 stealthy 降级到 http |
| `fetchedUrl` | string | 通道返回的最终 URL（可能含重定向） |
| `contentFile` | string | 固定 `"content.md"` |
| `contentChars` | number | `content` 字符串长度（UTF-16 code unit） |

`state.json` 字段：`schemaVersion`、`lastAttemptAtMs`、`lastVia`（`stealthy` / `http`）、`lastOutcome`（`in_flight` / `ok` / `error` / `rate_limited` / `blocked` / `channel_unavailable`）、`lastErrorCode`、`cooldownUntilMs`、`cooldownCode`、`updatedAtMs`。`status()` 对外转换为 ISO 时间与 `retryAfterMs`。

## 五、解析规则与选择器（`src/parser.js`）

- 轻量 DOM：`parseHtml` 容错解析（注释/doctype/CDATA 跳过，`script/style` 原文跳过，布尔属性、`<br>`/`<img>` 等 void 标签、自闭合标签处理；闭合标签不匹配时向上找同名标签出栈）。
- 失败页识别（仅在缺少 `#workskin` 或缺少章节正文时）：
  - robot/429 文案 → `RATE_LIMITED`；`Only available to registered users` / `restricted` / `log in to read` → `LOGIN_REQUIRED`；`could have adult content` + `proceed/continue` → `UPSTREAM_ERROR`；`Page Not Found` / `couldn't find` / `deleted` → `NOT_FOUND`；其余 → `PARSE_ERROR`。
- 元数据：
  - `metaDl = #workskin 内 dl.work.meta 或 整页 dl.work.meta`（**注意必须在 workskin 外也找**）。
  - 遍历 `dl` 直接子 `dt`/`dd`，用 `dt` 的 class token（`rating/warning/fandom/relationship/character/freeform/category/language/stats`）配对。
  - tag 列表优先取 `dd` 内带 `.tag` 的节点文本，否则按逗号切 `textOf(dd)`。
  - stats 取 `dd.stats` 内嵌 `dl.stats` 的 `dt`/`dd`（`published/status/words/chapters/comments/kudos/bookmarks/hits`）。
- 标题/作者/摘要/注释：
  - 标题：`workskin` 内 `h2.title` 或任意 `.title`，回退文档 `<title>`（用 `rawTextOf` 去掉 `[Archive of Our Own]`）。
  - 作者：`preface` 内 `.byline` 下 `a[rel~=author]`，回退整页 `a[rel~=author]`；无链接时按逗号切 byline 文本。
  - 摘要：`.preface .summary`（`textOf(..., {skipHeadings:true})`）；start notes：`.preface .notes`；endnotes：`#work_endnotes`。
- 章节：
  - `chaptersRoot = #chapters || workskin`；章节节点 = `hasClass(chapter)` 且 `id` 匹配 `/^chapter-\d+$/`（不能只按 class，内部 `.chapter.preface` 也带 `chapter`）。
  - 章节标题：章节内第一个 `.title`，为空/`Chapter Text` 时回退 `Chapter N`。
  - 正文容器：章节内第一个同时带 `userstuff` 与 `module` class 的节点；`h3.landmark.heading`、`.landmark`、`script/style` 等在转换时跳过。
  - 无 `id=chapter-*` 的**单章作品**回退：`#chapters` 下结构为 `h3.landmark + div.userstuff`（没有 `module` class）；优先找 `userstuff.module`，再找第一个带 `userstuff` 的节点作为单章，标题 `Chapter 1`。相关坑见 `docs/solutions/parsing/single-chapter-work-body.md`。
  - 章节 Markdown 拼接：`## <title>\n\n<body>`；若有 `#work_endnotes` 追加 `## End Notes\n\n<markdown>`；`normalizeMarkdown` 收敛空行到最多 2 个。
- `htmlToMarkdown` 支持：`p/br/hr`、`h1-h6`、`blockquote`、`ul/ol/li`、`pre/code`、`em/i`、`strong/b`、`s/strike/del`、`a`（相对路径补全为 `https://archiveofourown.org/...`）、`img`（仅 alt → `[image: alt]`）、`table`（th 首行生成表头分隔）、`dl/dt/dd`；`h3.heading`（Summary:/Notes: 等）与 `.landmark` 跳过。
- 纯函数无 I/O，可用合成 HTML fixture 离线测试（`test/fixtures/work.html`）。
- **系列页解析（`parseSeriesHtml`）**：
  - 标题：`#main` 内 `h2.heading`（或 h1），回退 `<title>`；元数据 `dl.series.meta.group` 的 `dt/dd`：Creator(s)（`a[rel~=author]` 或逗号分隔）、Series Begun、Series Updated、Description、Notes、Stats（嵌套 `dl.stats`：words/works/complete/bookmarks）。
  - 作品列表：`ul.series.work.index.group` 内 `li[id^="work_"]`（或整页 `li#work_<digits>`）；**DOM 顺序即系列顺序**；每个 li 取 `h4.heading a[href^="/works/"]` 标题、`a[rel~=author]` 作者、`h5.fandoms .tag` 原作；按 workId 去重。
  - 分页：`.pagination`/`.pager` 内的 `a.next_page` / `rel=next` / 文本含 Next/›，或同 `/series/<id>` 路径 `?page=N` 中大于当前页的最小页；返回绝对 `nextPageUrl`（非同系列链接忽略）；最多跟随 50 页（`MAX_SERIES_PAGES`）。
  - 失败页识别与作品页相同（`detectUnavailablePage`）；无系列元数据/无作品抛 `PARSE_ERROR`。真实页面结构记录见 `docs/solutions/parsing/ao3-series-pages.md`。

## 六、CLI 与退出码（`src/cli.js`）

| 命令 | 作用 | 关键参数 / 输出 |
|------|------|----------------|
| `ao3r read <url\|id>` | 确保作品或系列已缓存并返回（缓存优先） | `--refresh`、`--via auto\|stealthy\|http`、`--format json\|md\|text`、`--no-content`；支持 `/works/<id>` 与 `/series/<id>`（系列按顺序逐个同步并返回 `{type:'series',series,works}`）；TTY 默认 `md`，非 TTY 默认 `json` |
| `ao3r list` | 列出本地书架（JSON 含 works+series；文本按系列分组） | 非 TTY 默认 `json` |
| `ao3r show <id\|url>` | 只读元数据（作品或系列，不含正文） | 非 TTY 默认 `json` |
| `ao3r cat <id\|url>` | 输出 `content.md`（系列输出按顺序合并的 Markdown） | 默认 `md`；`--json` 输出 `{ok,workId,content}` / `{ok,type:'series',seriesId,content}` |
| `ao3r export <id\|url>` | 将缓存作品或系列导出为完整 TXT（或 MD）文件 | `--output/-o <path>`（默认 cwd `<标题>.txt`）；`--type txt\|md`（默认 txt）；`--format json\|text`；只读缓存不触发网络；系列严格按 `workIds` 顺序合并；JSON 返回 `{ok,kind,type,path,filename,bytes,chars,...}` |
| `ao3r status` | 数据目录、作品数、限频状态、通道可用性 | `channels.stealthy{python,script,available}` / `channels.http`；不含敏感信息 |
| `ao3r serve` | 启动 WebUI | 启动前执行 `ensureServeEnvironment` 环境检查 + 缺失自动安装；`--port`、`--host` |
| `ao3r setup` | 检查 Scrapling 运行时（调用桥接 `--check`） | 成功输出 `{ok:true,available:true,scraplingVersion,python,bridgePython,script,browser?}`；缺失抛 `SCRAPLING_UNAVAILABLE`(7) |

- 全局：`--data-dir <dir>`、`-f/--format`、`--json`、`-h/--help`、`--version`。
- 成功 JSON 形状：`{ok:true, ...}`；错误写到 **stderr**：`{"ok":false,"error":{"code","message","retryAt?","retryAfterSeconds?","details?"}}`，退出码：
  - `0` 成功；`1` upstream/internal（`UPSTREAM_ERROR/FETCH_FAILED/PARSE_ERROR/SCRAPLING_FAILED/INTERNAL/CACHE_CORRUPT`）；`2` 参数/配置（`INVALID_URL/INVALID_ARGUMENT/CONFIG_ERROR`）；`3` `RATE_LIMITED` / `LOCK_TIMEOUT`；`4` `PLATFORM_BLOCKED`；`5` `NOT_FOUND`；`6` `LOGIN_REQUIRED/RESTRICTED`；`7` `SCRAPLING_UNAVAILABLE`。

## 七、Web API 与 WebUI（`src/server.js` + `public/`）

| 方法 | 路径 | 请求 | 响应 |
|------|------|------|------|
| GET | `/`、`/app.js`、`/style.css`、`/markdown.js`、`/favicon.svg` | — | 静态资源（`public/`，拒绝路径穿越） |
| GET | `/api/status` | — | `{ok:true, app, dataDir, fetchMode, worksCount, limiter:{...}, channels:{stealthy:{available,python,script},http:{available}}}` |
| GET | `/api/works` | — | `{ok:true, count, seriesCount, works:[meta...], series:[...]}`（works 不含 content；series 为系列 meta 列表用于书架聚合） |
| POST | `/api/works` | JSON `{url, refresh?, via?}`，`Content-Type: application/json`；url 可为作品或系列 | 作品：`{ok:true,type:'work',fromCache,fetchedVia,fallback,work}`；系列：`{ok:true,type:'series',fromCache,fetchedVia,fallback,series,works:[完整作品...]}`；错误映射见上表并在 `Retry-After` 出头 |
| GET | `/api/works/:id` | — | `{ok:true, work:{...meta, content}}`；无缓存 404 `NOT_FOUND`；非法 id 400 `INVALID_URL` |
| GET | `/api/works/:id/export?format=txt\|md` | — | 附件下载：TXT 为 `text/plain; charset=utf-8` 完整元数据+章节纯文本；MD 为 `# 标题 + content.md`；`Content-Disposition` 含 ASCII fallback `ao3-<id>.<ext>` 与 RFC 5987 UTF-8 文件名；非法 format 400 `INVALID_ARGUMENT`，未缓存 404 |
| GET | `/api/series/:id` | — | `{ok:true, series, works:[按 workIds 顺序的完整作品...]}`；无缓存 404 `NOT_FOUND`；非法 id 400 `INVALID_URL` |
| GET | `/api/series/:id/export?format=txt\|md` | — | 附件下载：系列头 + 按 `workIds` 顺序合并的全部作品；ASCII fallback `ao3-series-<id>.<ext>` + UTF-8 系列标题文件名；非法 format 400，未缓存 404 |

WebUI 防护：默认只绑定 `127.0.0.1`；POST 要求 JSON Content-Type（否则 415）且若带 `Origin` 必须等于 `http://<Host>`（否则 403）；响应带 CSP（`default-src 'self'; script-src 'self'; style-src 'self'` 等）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`；API `Cache-Control: no-store`。前端 `public/markdown.js` 先 `escapeHtml` 再做有限 Markdown 替换，链接仅允许 `http(s)://`，正文 HTML 不会带入页面。

## 八、配置表（`src/config.js`）

见 `README.md` 配置项表；实现要点：`AO3R_MIN_INTERVAL_MS` 最小 6000（低于直接 `CONFIG_ERROR`），`AO3R_FETCH_MODE` 仅 `auto|stealthy|http`，`AO3R_PORT` 0–65535，`AO3R_SCRAPLING_TIMEOUT_MS` 5000–300000；布尔变量接受 `1/0/true/false/yes/no/on/off`，非法值 `CONFIG_ERROR`；`AO3R_SCRAPLING_PYTHON` 默认 `null` 自动解析（项目 `.venv` 解释器存在时优先，否则 `python3`（POSIX）/`python`（Windows））；`AO3R_AUTO_INSTALL` 默认 `1`（`0` 关闭启动自动安装）；默认 `solve_cloudflare=true`、`real_chrome=true`、`headless=true`、`disable_resources=true`、`impersonate=chrome`。`loadConfig` 抛 `AppError('CONFIG_ERROR')`。

## 九、测试地图

| 测试文件 | 覆盖 |
|----------|------|
| `test/url.test.js` | 合法作品/系列 id 与 URL、规范化、拒绝搜索/标签/下载/其他域名/非法 series 路径 |
| `test/parser.test.js` | DOM 解析、实体、作品元数据、章节 Markdown、单章回退、系列元数据/有序作品/分页链接与系列错误页、restricted/not found/adult/robot 识别 |
| `test/rate-limit.test.js` | 6s 间隔持久化、冷却 `Retry-After`、`PLATFORM_BLOCKED`、并发锁串行、陈旧锁清理 |
| `test/fetchers.test.js` | HTML 阻断页检测、Scrapling 桥接脚本静态断言（两处 `retries=1`、AO3 host 校验）、stealthy/http 命令参数与 env、status 429/403/404/5xx/challenge/robot 映射、错误 kind 分类、spawn ENOENT、超时、`--check` |
| `test/environment.test.js` | `inspectEnvironment`（通过/缺失 Scrapling/浏览器/旧 Node/缺 Python/坏输出/Python 过旧）、`ensureServeEnvironment`（通过/自动安装并复查/`AO3R_AUTO_INSTALL=0`/安装失败）、安装器与脚本跨平台静态断言（Windows `Scripts`/`python.exe`/`scrapling.exe`/`py -3`、无 `/bin/sh`、无 `spawn('sh')`） |
| `test/service.test.js` | 缓存命中不请求、refresh 等待、auto 降级（仅 `SCRAPLING_FAILED`）重新排队、`SCRAPLING_UNAVAILABLE` 不降级、限频冷却不降级、解析级错误不重试、系列分页同步/作品顺序/每请求 6s 槽位/系列缓存命中 |
| `test/cache.test.js` | 作品原子保存/读取/列表、损坏缓存报告与列表跳过、系列记录保存/读取/列表/非法 id/损坏报告 |
| `test/exporter.test.js` | Markdown→纯文本（标题/强调/链接/图片/表格/引用）、完整 TXT 头部与章节、MD 导出、非法格式、`safeFilename`（Windows 非法字符/保留名/长标题/中文）、`writeExportFile`、系列按顺序合并 TXT/MD 与系列文件名 |
| `test/server.test.js` | 静态资源、CSP、API CRUD、缓存、CSRF/Content-Type 校验、404/400、status channels、TXT/MD 导出路由与 `Content-Disposition`、系列列表/详情/合并导出、POST 系列同步（分页两页 + 3 篇作品顺序） |
| `test/cli.test.js` | 缓存读取 JSON/Markdown、typed error 退出码、冷却快速失败、`setup` 检查成功/缺失、`export` TXT/MD/非法类型/未缓存、系列 `list/show/read/export/cat` 按顺序合并 |
| `test/markdown.test.js` | XSS 转义、javascript 链接拦截、块级/行内渲染与表格 |
| `test/config.test.js` | 默认值、env 解析（Scrapling 布尔/数值/路径）、非法配置拒绝、macOS/Linux/Windows venv Python 路径 |

## 延伸阅读

- [`CONCEPTS.md`](../CONCEPTS.md) — 域词汇与已消解歧义
- [`ROADMAP.md`](../ROADMAP.md) — 唯一进度真源与待办 P2-xx
- [`docs/solutions/integration-issues/scrapling-ao3-fetch.md`](../solutions/integration-issues/scrapling-ao3-fetch.md) — Scrapling 桥接、Cloudflare 托管挑战（`solve_cloudflare`）、`retries=1` 与错误分类
- [`docs/solutions/parsing/single-chapter-work-body.md`](../solutions/parsing/single-chapter-work-body.md) — 单章作品 `div.userstuff` 无 `module` / 无 `chapter-N` 的解析回退
- [`docs/solutions/parsing/ao3-series-pages.md`](../solutions/parsing/ao3-series-pages.md) — 系列页结构、作品顺序、分页与逐请求限频同步
- [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](../brainstorms/2026-12-31-ao3-reader-requirements.md) — 需求与范围 origin（含改用 Scrapling 的修订）
- [`docs/plans/2026-12-31-01-feature-ao3-reader-plan.md`](../plans/2026-12-31-01-feature-ao3-reader-plan.md) — 实施计划与验证记录
