# AGENTS.md

给在这个仓库里工作的 AI agent 的项目说明。先读本文 + [`ROADMAP.md`](./ROADMAP.md) + [`CONCEPTS.md`](./CONCEPTS.md) 再动手。

## 项目现状

个人低频 AO3 阅读存档工具（CLI + 本地 WebUI），零 npm 依赖，Node.js ≥ 22 ESM；抓取使用 Python [Scrapling](https://github.com/D4Vinci/Scrapling)（项目 `.venv`，`npm run setup` 安装）。

| 模块 | 路径 | 职责 |
|------|------|------|
| CLI | `bin/ao3r.js` → `src/cli.js` | `read/list/show/cat/status/serve/setup`，JSON 错误契约与退出码 |
| WebUI/API | `src/server.js` + `public/` | 本地静态页面、`/api/*` JSON API、CSRF/CSP 防护、安全 Markdown 渲染 |
| 编排 | `src/service.js` | 单篇：缓存命中 → 文件锁 → 限频槽位 → 抓取 → 解析 → 落盘；系列：系列页（含分页）→ 按顺序逐篇同步（每请求独立过限频） |
| 限频 | `src/rate-limit.js` | 跨进程文件锁、持久化最小间隔 6s、429/403 冷却期 |
| 抓取 | `src/fetchers.js` | Scrapling 桥接通道（stealthy / http）封装、HTML 阻断页识别、错误分类、`inspectEnvironment` / `checkScrapling` |
| 启动环境 | `src/environment.js` | `ao3r serve` 启动前检查 Node/Python/Scrapling/浏览器，缺失时提示并自动运行安装器、复查、打印修复建议 |
| 抓取桥接 | `scripts/scrapling_fetch.py` | 子进程调用 Scrapling `StealthyFetcher` / `Fetcher`，输出 JSON；`retries=1`；`--check` 环境探测；URL 白名单含 `/works/` 与 `/series/` |
| 解析 | `src/parser.js` | 轻量 DOM、作品元数据/章节抽取（含单章 `userstuff` 回退）、系列页元数据/有序作品列表/分页链接解析、HTML→Markdown、错误页识别 |
| 导出 | `src/exporter.js` | `workToTxt` / `workToMarkdown` / `seriesToTxt` / `seriesToMarkdown` / `exportWork` / `exportSeries` / `writeExportFile` / `safeFilename` / `markdownToPlainText`（系列导出按 `workIds` 顺序合并） |
| 缓存 | `src/cache.js` | `works/<id>/{meta.json,content.md}` 与 `series/<id>/meta.json` 原子读写、列表 |
| 领域/配置 | `src/url.js` `src/config.js` `src/errors.js` | `parseAo3Target`（作品 `/works/<id>` + 系列 `/series/<id>`）、`parseWorkRef` / `parseSeriesRef`；env 配置（最小间隔硬下限 6000、跨平台 venv Python 推导）、typed error |
| 依赖安装 | `scripts/setup-scrapling.js` | `npm run setup`：跨平台 Node 脚本创建 `.venv`（macOS/Linux `bin/python`，Windows `Scripts/python.exe`）并安装 `scrapling[fetchers]` |
| 测试 | `test/` | `node --test`，57 项，合成 fixture（`work.html` / `series.html`）不含真实作品正文 |

## 架构

端到端一句话：`WebUI/CLI → service（缓存优先）→ RateLimiter（文件锁 + 6s 槽位 + 冷却）→ Node 子进程运行 scripts/scrapling_fetch.py（Scrapling StealthyFetcher 或 Fetcher）→ parser（作品页 / 系列页）→ 本地缓存`。系列链接会先同步系列页（含分页），再按系列顺序逐篇走同一作品抓取流程。

状态真源：[`ROADMAP.md`](./ROADMAP.md)；架构导航：[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)（代码是真源，文档是导航图）；需求 origin：[`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md)；问题沉淀：[`docs/solutions/`](./docs/solutions/)。

## 常用命令

```bash
node --test                          # 全量测试（当前 57 个）
npm test                             # 等价
npm run setup                        # 跨平台 Node 安装器：创建 .venv 并安装 scrapling[fetchers]
node bin/ao3r.js setup --json        # 检查 Scrapling 运行时（Python / Scrapling / 浏览器）
npm start                            # 启动 WebUI；启动前自动做环境检查（缺失时自动安装）
node bin/ao3r.js read <url|id> --format json --via stealthy   # 默认隐身浏览器通道（支持 /works/ 与 /series/ 链接）
node bin/ao3r.js read <url|id> --format json --via http       # Scrapling TLS impersonation 通道
node bin/ao3r.js list --json
node bin/ao3r.js status --json
node bin/ao3r.js cat <id>
node bin/ao3r.js export <id> -o /tmp/work.txt --json   # 导出完整 TXT（单篇或系列链接，仅从本地缓存读取）
AO3R_DATA_DIR=/tmp/ao3r-smoke node bin/ao3r.js ...           # 用临时数据目录做冒烟，避免污染个人书架
```

## 已知坑

- **不要绕过限频。** `state.json` / `fetch.lock` 是限频正确性的一部分；测试或排查用 `AO3R_DATA_DIR` 指向临时目录，不要删个人数据目录里的状态。最小间隔硬下限 6000 ms 在 `src/config.js` 校验，不能通过 env 调低。
- **Scrapling 自带重试必须保持关闭。** `scripts/scrapling_fetch.py` 对 `StealthyFetcher.fetch` 与 `Fetcher.get` 都显式传 `retries=1, retry_delay=0`（Scrapling 默认重试 3 次，会在一个限频槽位内发多次请求）；`test/fetchers.test.js` 有静态防回归断言。
- **AO3 的 403 通常是 Cloudflare 托管挑战（"Shields are up!"）。** 响应 HTML 含 `cf_chl_opt`，纯 HTTP `Fetcher`/`http` 通道拿不到正文；`StealthyFetcher` 需要 `solve_cloudflare=True`（默认 `AO3R_SCRAPLING_SOLVE_CLOUDFLARE=1`）才可通过，实测单次约 18 秒。若 `solve_cloudflare=False`，会返回 403 并被映射为 `PLATFORM_BLOCKED`（退出码 4，进入冷却）。
- **服务启动会检查环境并自动安装缺失依赖。** `ao3r serve` 启动前调用 `ensureServeEnvironment`（`src/environment.js`）：检查 Node>=22、Python>=3.10、桥接脚本、Scrapling 与浏览器；若缺 `scrapling_missing` 等可自动安装项，默认自动执行 `node scripts/setup-scrapling.js` 并重新检查；`AO3R_AUTO_INSTALL=0` 关闭自动安装只打印建议；仍缺依赖时 WebUI 仍启动（缓存可用）并在 stderr 打印修复指引。浏览器缺失（`browser_missing`）不自动安装，只给指引。
- **跨平台（macOS + Windows）硬要求。** 不要用 `sh`/bash 脚本或 POSIX 假设：安装器是 Node 脚本 `scripts/setup-scrapling.js`，`src/environment.js` 用 `process.execPath` 启动它；虚拟环境路径用 `venvPythonPath()`（macOS/Linux `.venv/bin/python`，Windows `.venv\Scripts\python.exe`），Windows 创建 venv 依次尝试 `python` / `py -3` / `python3`；`config.scraplingPython` 默认 `null`（自动解析，用 `resolveScraplingPython(config)`，不要直接读成字符串）；Python 侧同样区分 `chrome.exe` 的 `Program Files` / `Program Files (x86)` / `LOCALAPPDATA` 路径与 `scrapling.exe`。测试里的假解释器用 `process.execPath`（Node）+ JS 脚本，不要写 `#!/bin/sh` shell 脚本。
- **stealthy 默认用系统 Chrome。** `AO3R_SCRAPLING_REAL_CHROME=1` 使用已安装的 Google Chrome；无 Chrome 时需运行 Scrapling CLI 的 `install` 下载 bundled Chromium 并设 `AO3R_SCRAPLING_REAL_CHROME=0`（macOS/Linux `.venv/bin/scrapling install`；Windows `.venv\Scripts\scrapling.exe install`），否则报 `browser_unavailable` → `SCRAPLING_FAILED`。`AO3R_SCRAPLING_DISABLE_RESOURCES=1` 屏蔽图片/字体/CSS 等子资源，减少页面额外请求。
- **stealthy 失败会消耗一个槽位再降级。** `--via auto` 下先尝试 stealthy；仅 `SCRAPLING_FAILED`（超时/浏览器启动失败/取页错误）会在重新等待一个完整 `minIntervalMs` 后尝试 http（见 `src/service.js`）。`SCRAPLING_UNAVAILABLE`（Python/Scrapling 缺失，退出码 7）、`RATE_LIMITED`、`PLATFORM_BLOCKED` 永不降级重试。这是有意保守设计。
- **Node ↔ Python 桥接协议。** Python stdout 只输出单个 JSON（成功 `{ok:true,status,url,html,headers,elapsedMs}`；失败 `{ok:false,error:{kind,message}}`），Scrapling 日志走 stderr；Node 用 `parseBridgeOutput` 容错前置日志行。错误 kind：`unavailable`→`SCRAPLING_UNAVAILABLE`(7)、`argument`→`INVALID_ARGUMENT`(2)、`browser_unavailable`/`timeout`/`fetch_error`→`SCRAPLING_FAILED`(1)。Python 侧同样校验只允许 `https://archiveofourown.org/works/...`。
- **429/403 绝不自动重试。** `RATE_LIMITED` / `PLATFORM_BLOCKED` 会写入冷却（默认 15 分钟，`Retry-After` 更长时取更长者）；`LOGIN_REQUIRED`/`NOT_FOUND`/`PARSE_ERROR` 不换通道重试。
- **AO3 元数据 `dl.work.meta.group` 在 `#workskin` 之外。** 解析要先在 `#workskin` 找，找不到回落整页（`src/parser.js` `parseWorkHtml`）。
- **章节选择器不能只按 class。** 章节内部还有 `.chapter.preface` 也带 `chapter` class；必须匹配 `id="chapter-N"`。
- **单章作品 #chapters 结构不同。** 新版 AO3 单章页是 `#chapters > h3.landmark + div.userstuff`，没有 `id="chapter-N"`，`userstuff` 也没有 `module` class；解析回退必须接受纯 `userstuff`（`test/parser.test.js` 覆盖）。
- **`textOf` 会跳过 `<title>`/`<script>` 等标签。** 取文档 `<title>` 回退用 `rawTextOf`，不要用 `textOf`。
- **范围边界（已扩展）：`/works/<id>` 单篇 + `/series/<id>` 系列。** 作品链接允许 `?view_full_work=true` 全文参数与 `/works/<id>/chapters/<cid>` 单章路径，二者都归一化为同一 `workId` 和 `canonicalUrl = /works/<id>?view_full_work=true&view_adult=true`，整篇抓取并缓存全部章节；不同 URL 形态共享同一份缓存。系列页仅用于获取该系列的有序作品列表（含其 `?page=N` 分页），仍然不做站内搜索、标签列表、书签、`/downloads/`、登录。`parseAo3Target` 区分 `type:'work'|'series'`；`parseWorkRef` 只接受作品，`parseSeriesRef` 只接受系列。
- **系列页解析规则（`parseSeriesHtml`）。** 元数据在 `dl.series.meta.group`（Creator/Series Begun/Series Updated/Description/Notes/嵌套 `dl.stats`）；作品按 DOM 顺序取 `ul.series.work.index.group > li[id^="work_"]`，标题 `h4.heading a[href^="/works/"]`，作者 `a[rel~=author]`，fandom `.fandoms .tag`；**DOM 顺序即系列顺序，不要按 workId 排序**。分页识别 `.pagination` 内 `a.next_page` / `rel=next` / 文本 Next，或同路径 `?page=N` 中大于当前页的最小页；最多跟随 `MAX_SERIES_PAGES = 50` 页并去重 workId 保持首次出现顺序。详见 `docs/solutions/parsing/ao3-series-pages.md`。
- **系列同步必须逐请求受限频约束。** `ensureSeriesByRef` 每页、每篇都单独走 `fetchThroughChannels`/`ensureWorkByRef`（各自 `limiter.withLock` + `waitForSlot`），绝不并发或一次拿锁包住整批；默认只抓未缓存作品，`--refresh`/勾选重新同步会重新抓系列页并刷新全部作品；系列记录只在全部作品成功后写入 `series/<id>/meta.json`，中途失败已缓存的作品保留，重试会跳过缓存作品。
- **书架聚合与系列导出顺序。** WebUI `/api/works` 同时返回 `works` 与 `series`，属于已缓存系列的 work 只在系列分组下显示子项；系列详情 `/api/series/:id` 按 `workIds` 顺序返回完整作品；`exportSeries` 严格按 `workIds` 顺序合并（`【第 i / N 篇】` 分隔）；`series/<id>/meta.json` 存 `workIds`、`works` 摘要、`pageCount`、`fetchedAt`/`fetchedVia`/`fallback` 等。
- **`content.md` 只含章节正文 + `##` 标题 + `## End Notes`。** 标题、摘要、作者注释、标签、统计在 `meta.json`；复制/下载/`# title` 前置由调用方（CLI `cat` 只输出 content.md，WebUI 复制/下载会加 H1）。导出 TXT 由 `src/exporter.js` 统一生成（元数据头 + 简介/注释 + Markdown→纯文本，去除 `##`/强调/链接/表格语法），CLI `export` 只读缓存不触发网络请求；系列导出合并各篇的完整 TXT。
- **导出文件名需兼容 Windows。** `safeFilename` 清洗 `\\/:*?"<>|` 与控制字符、Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）、尾随点/空格并截断 80 字符；WebUI 下载走 `/api/works/:id/export` 或 `/api/series/:id/export` 的 `Content-Disposition`（ASCII fallback + RFC 5987 UTF-8 文件名）。
- **缓存目录默认在 `~/.ao3reader`，不要在仓库内提交缓存。** `.gitignore` 已忽略 `data/`、`.venv/`、`__pycache__/`；不要改默认值到 repo 内，不要提交 `.venv`。
- **降级诊断看 stderr。** `auto` 模式 stealthy 失败降级前会在 stderr 打印 `[ao3r] stealthy channel failed (...)`；排查 403/429 时先看这条原因，不要盲目清 `state.json` 冷却。
- **Node ≥ 22 / Python ≥ 3.10。** Node 依赖原生 `fetch`、`AbortSignal.timeout`、`node:test`；Python 侧 Scrapling 0.5.4 在 `.venv`；没有 `npm install` 步骤。
- **WebUI 无鉴权且默认只绑 `127.0.0.1`。** 不要把 `--host`/`AO3R_HOST` 改成 `0.0.0.0` 暴露到公网；POST 接口依赖 JSON Content-Type 与同源 Origin 校验防 CSRF。

## 文档同步约定

| 代码变更 | 需更新的文档 |
|----------|-------------|
| `src/parser.js` | `docs/ARCHITECTURE.md` §解析规则与选择器（含系列页解析）；`CONCEPTS.md`（若新增术语） |
| `src/url.js` / `src/service.js` 系列同步 | `docs/ARCHITECTURE.md` §数据流、§存储布局、§Web API/CLI 表；`CONCEPTS.md`「系列 / 系列同步」；本文件「已知坑」 |
| `src/rate-limit.js` / `src/service.js` / `src/fetchers.js` | `docs/ARCHITECTURE.md` §数据流、§限频状态机、§错误映射；`README.md` 安全 FAQ |
| `src/environment.js` / `scripts/setup-scrapling.js` / 启动环境检查 | `docs/ARCHITECTURE.md` §启动环境检查与 §配置表；`README.md` 快速开始/安全 FAQ；本文件「已知坑」 |
| `scripts/scrapling_fetch.py` / Scrapling 模式与参数 | `docs/ARCHITECTURE.md` §抓取桥接协议与配置表；`README.md` 技术栈/配置项/安全 FAQ；`CONCEPTS.md`「抓取通道」 |
| `src/exporter.js` / 导出格式（TXT/MD，单篇与系列合并） | `docs/ARCHITECTURE.md` §导出规则与 Web API/CLI 表；`CONCEPTS.md`「导出 TXT / 导出系列」；`README.md` 功能/使用 |
| `src/cache.js` / 缓存 schema（`meta.json` 字段） | `docs/ARCHITECTURE.md` §存储布局与字段表；`CONCEPTS.md`（如「正文」「元数据」口径变化） |
| `src/server.js` / `public/*` | `docs/ARCHITECTURE.md` §Web API 表与 §WebUI 安全；`README.md` 安全 FAQ |
| `src/cli.js` / `bin/ao3r.js` / 退出码 | `README.md` 快速开始；`docs/ARCHITECTURE.md` §CLI 表与退出码；本文件「常用命令」 |
| `src/url.js` / 抓取范围边界 / 合规策略 | `README.md` 安全 FAQ；`docs/brainstorms/...requirements.md`；`CONCEPTS.md`「范围边界」 |
| `src/config.js` / 新增环境变量 | `README.md` 配置项表；`docs/ARCHITECTURE.md` §配置表 |
| 解决非平凡问题 / 踩坑 | `docs/solutions/<category>/<prefix>-<topic>.md`；`ROADMAP.md` 文档索引 |
| 进度、待办、Open Questions 变化 | 只更新 `ROADMAP.md`（唯一进度真源） |

## Git 提交

- Commit message 使用中文，简要说明变更目的。
- 文档变更与相关代码变更同一 commit/批次提交。
- 不提交缓存正文（`~/.ao3reader` 在仓库外；`data/` 已忽略）、不提交 `.venv/`，不把真实作品正文固化进测试 fixture（只用合成示例）。
