---
date: 2026-12-31
seq: 01
type: feature
slug: ao3-reader
status: done
audience: ai-agent
---
# AO3Reader 实施计划（2026-12-31）

需求 origin：[`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](../brainstorms/2026-12-31-ao3-reader-requirements.md)

## 目标拆解

1. **领域与配置层**：`/works/<id>` 范围校验、typed error、env 配置（最小间隔硬下限 6000ms）。
2. **解析层**：轻量 DOM + AO3 元数据/章节抽取 + HTML→Markdown + 错误页识别（restricted/not found/adult/robot）。
3. **限频与存储**：跨进程文件锁、持久化最小间隔、429/403 冷却、原子缓存写。
4. **抓取层**：Scrapling Python 桥接 `scripts/scrapling_fetch.py` + `src/fetchers.js`（stealthy / http 两模式）+ 错误分类。
5. **编排层**：缓存命中短路、锁内二次检查、auto 安全降级（重新排队等一个槽位）、outcome 记录。
6. **CLI**：`read/list/show/cat/status/serve/setup`，TTY 友好 + 非 TTY JSON 默认 + 稳定退出码。
7. **WebUI/API**：本地上环服务、静态页、JSON API、CSRF/CSP、安全 Markdown 渲染、书架/阅读器/限频状态。
8. **测试与实测**：`node:test` 单测/集成测试、Scrapling 运行时检查、一次真实低频抓取、headless Chrome 截图核对 UI。
9. **文档规范**：四份根文档 + `docs/`（ARCHITECTURE、brainstorms、plans、solutions）+ 同步触发表。

## 实施记录

- [x] 创建项目骨架、`package.json`（ESM、零依赖、`bin: ao3r`、scripts）。
- [x] `src/errors.js` / `src/config.js` / `src/url.js`：异常码/退出码/HTTP 状态统一；`AO3R_MIN_INTERVAL_MS` 低于 6000 直接 `CONFIG_ERROR`。
- [x] `src/parser.js`：实现 DOM 解析、元数据、章节、HTML→Markdown；用真实 AO3 页面临时样本校验并修复 `dl.work.meta.group` 位于 `#workskin` 之外的坑；用合成 `test/fixtures/work.html` 固化回归。
- [x] `src/cache.js`：`works/<id>/meta.json` + `content.md`，临时文件 + rename 原子写，损坏缓存 `CACHE_CORRUPT`。
- [x] `src/rate-limit.js`：文件锁（PID + 时间陈旧判定）、`waitForSlot` 先落盘再请求、`recordOutcome` 冷却计算（`max(cooldownMs, Retry-After)`）、`status`。
- [x] `src/fetchers.js`：HTTP 状态与 challenge/robot 检测；opencli 参数/环境变量/JSON 解析与错误分类；`detectHtmlBlock` 保护正常作品页不误判。
- [x] `src/service.js`：缓存命中不触碰限频器；锁内复查；auto 降级仅对 `OPENCLI_UNAVAILABLE/OPENCLI_FAILED` 且重新 `waitForSlot`；429/403/解析错误不降级。
- [x] `src/cli.js` + `bin/ao3r.js`：命令、格式、错误输出、退出码、`serve`/`setup`。
- [x] `src/server.js` + `public/{index.html,style.css,app.js,markdown.js,favicon.svg}`：WebUI 与 API。
- [x] 测试：12 个测试文件共 55 项，全部通过（`node --test`，当前机器 Node v24.18.1 + Python 3.11 / Scrapling 0.5.4）。
- [x] `npm run setup` 安装适配器到 `~/.opencli/clis/ao3/page.js`；`opencli validate ao3` → PASS（1 command，0 errors / 0 warnings）。
- [x] 真实低频验证：`AO3R_DATA_DIR=/tmp/ao3r-live node bin/ao3r.js read 62407186 --via http --format json` 成功（元数据 9 章 / 9965 words / 19384 字符正文），重复读取命中缓存不发请求；`status` 显示限频等待。
- [x] UI 验证：本地 serve + headless Chrome 截图核对书架/阅读器/表格/状态胶囊，随后清理临时目录与截图。
- [x] 文档规范：`AGENTS.md`、`README.md`、`ROADMAP.md`、`CONCEPTS.md`、`CLAUDE.md` 指针、`docs/ARCHITECTURE.md`、brainstorm/plan/solution。

## 验证命令与结果

| 检查 | 命令 | 结果 |
|------|------|------|
| 单元/集成测试 | `node --test` | 43 pass / 0 fail |
| 跨平台安装器 | `node scripts/setup-scrapling.js`（macOS 实测；Windows 路径与 `py -3` 由静态/单测覆盖） | 幂等成功，`.venv` 已满足 |
| Scrapling 运行时检查 | `node bin/ao3r.js setup --json` | `available: true`，scrapling 0.5.4，Python 3.11.15，`.venv/bin/python` |
| 真实 Scrapling stealthy 抓取 | `AO3R_DATA_DIR=/tmp/ao3r-scr-solve node bin/ao3r.js read 85531666 --via stealthy --format json`（默认 solve_cloudflare=1） | 成功，约 18.6s，`fetchedVia: stealthy`，正文 7228 字符，作品标题解析正确 |
| 真实 Scrapling http 抓取 | `--via http` | 当前网络返回 Cloudflare 托管挑战 403 → `PLATFORM_BLOCKED`(4)（预期） |
| 缓存命中 | 再次 `ao3r read 85531666` | `fromCache:true`、`fetchedVia:"cache"`，无请求 |
| WebUI 渲染 | headless Chrome 截图 | 书架、阅读器、表格、限频状态正常 |
| 文档同步检查 | `rg -n "opencli|OPENCLI_|adapters/"` | 仅历史说明/迁移记录保留，代码与当前文档无残留引用 |

## 后续修订（2026-12-31，同日）

### 阶段一：OpenCLI / HTTP/2 调试（已被阶段二取代）

- 修复 opencli 适配器默认 COOKIE+domain 预导航触发 429（`navigateBefore:false`）；adapter surface 在 AO3 报 `Navigation rejected.` 后改走 `opencli browser` 子命令；Node HTTP 通道从 `fetch` 改为 `node:http2`；解析器补单章回退。相关 opencli 文件与专题 solution 已按阶段二清理。

### 阶段二：改为 Scrapling 抓取（当前实现）

- 在项目 `.venv` 安装 `scrapling[fetchers]` 0.5.4；新增 `scripts/setup-scrapling.js`（`npm run setup`，跨平台）与 `scripts/scrapling_fetch.py`（JSON 桥接，stdout 单个 JSON，日志走 stderr）。
- `StealthyFetcher.fetch`（stealthy 通道）：`real_chrome=True`、`headless=True`、`disable_resources=True`、`solve_cloudflare=True`（默认）、`retries=1`、`retry_delay=0`；实测当前网络 AO3 返回 Cloudflare 托管挑战（403 "Shields are up!"，含 `_cf_chl_opt`），`solve_cloudflare=True` 约 18.6 秒求解成功并保存作品 85531666（`fetchedVia: stealthy`，未降级）。
- `Fetcher.get`（http 通道）：`impersonate='chrome'`、`stealthy_headers=True`、`retries=1`；在挑战下返回 403 → `PLATFORM_BLOCKED`，仅作为 stealthy `SCRAPLING_FAILED` 后重新排队一个槽位的备选。
- `src/fetchers.js` 重写为 `createScraplingFetcher` / `checkScrapling`；新增错误码 `SCRAPLING_UNAVAILABLE`(7)/`SCRAPLING_FAILED`(1)；`src/service.js` 通道改为 `stealthy`/`http`，仅 `SCRAPLING_FAILED` 可降级；CLI `--via auto|stealthy|http`、`ao3r setup` 检查运行时；配置项改为 `AO3R_SCRAPLING_*`（移除 OpenCLI/AO3R_CONTACT/HTTP_TIMEOUT 配置）。
- 删除 OpenCLI 适配器与安装脚本、移除 opencli/http2 相关文档与测试；新增 `docs/solutions/integration-issues/scrapling-ao3-fetch.md`，更新全部文档。
- 验证：`node --test` 34 pass / 0 fail；`node bin/ao3r.js setup --json` 输出 Scrapling 0.5.4；`AO3R_SCRAPLING_SOLVE_CLOUDFLARE=1 ... --via stealthy` 实机抓取成功；`--via http` 在当前挑战网络返回 403（预期，进入冷却）。

### 阶段三：启动环境检查 + 自动安装 + macOS/Windows 兼容

- 扩展 `scripts/scrapling_fetch.py --check`：输出 `{ok,python,pythonOk,scraplingVersion,browser:{mode,available,path,hint},issues}`；浏览器探测覆盖 macOS Chrome app、Linux `google-chrome`/`chromium`、Windows `Program Files`/`Program Files (x86)`/`LOCALAPPDATA` 的 `chrome.exe`，以及 bundled Chromium 路径。
- 新增 `src/fetchers.js` `inspectEnvironment` 与 `src/environment.js` `ensureServeEnvironment`：`ao3r serve` 启动前检查；`scrapling_missing` 默认自动运行 `node scripts/setup-scrapling.js` 并复查；失败/`AO3R_AUTO_INSTALL=0` 时打印逐项修复建议后仍启动 WebUI。
- 安装器改为跨平台 Node 脚本 `scripts/setup-scrapling.js`（删除 POSIX `setup-scrapling.sh`）：`venvPythonPath()` 区分 `.venv/bin/python` 与 `.venv\Scripts\python.exe`，Windows 依次尝试 `python` / `py -3` / `python3`；`config.scraplingPython` 默认 `null` 由 `resolveScraplingPython()` 动态解析（安装前后自动切换）；`src/environment.js` 使用 `process.execPath` 启动安装器。
- CLI `ao3r setup` 输出增加浏览器状态；`ao3r serve` 日志输出环境检查摘要；测试增至 43 项全部通过。

### 阶段四：完整 TXT 导出

- 新增 `src/exporter.js`：`workToTxt`（元数据头 + 简介/作者注释 + 全章节，`markdownToPlainText` 去除 Markdown 语法）、`workToMarkdown`、`safeFilename`（非法字符 + Windows 保留名 + 80 字符截断）、`exportWork`、`writeExportFile`。
- WebUI 增加「下载 .txt」按钮，走 `GET /api/works/:id/export?format=txt`（附件下载，`Content-Disposition` 含 UTF-8 文件名与 ASCII fallback）；同时支持 `?format=md`。
- CLI 新增 `ao3r export <id> [--output/-o <path>] [--type txt|md] [--format json|text]`；只读本地缓存，不触发网络请求。
- 实测缓存作品 85531666 导出 TXT 成功（21110 bytes / 7582 chars，文件名《在昨天的明天相爱.txt》，无 `##` Markdown 标记）；测试增至 48 项全部通过。

### 阶段五：连载 / 系列 / 分页与书架聚合导出

- 范围扩展：`src/url.js` 新增 `parseAo3Target`（`/works/<id>` + `/series/<id>`）与 `parseSeriesRef`；`scripts/scrapling_fetch.py` URL 白名单同步支持 `/series/`。
- 解析实机校验：用 Scrapling 抓取真实系列页（series 4824256）检查 DOM：`dl.series.meta.group`、`ul.series.work.index.group > li#work_<id>`、DOM 顺序即系列顺序；实现 `parseSeriesHtml`（元数据/统计/作品列表/`.pagination` next 或 `?page=N` 分页）并做合成 fixture `test/fixtures/series.html`。
- 缓存：`series/<seriesId>/meta.json`（`workIds` 有序、`works` 摘要、`pageCount`、溯源）及 `getSeries/saveSeries/listSeries`。
- 服务：`ensureTarget` 分流作品/系列；`ensureSeriesByRef` 逐页抓系列页再按顺序逐篇调用 `ensureWorkByRef`，每个真实请求独立经限频槽位（无并发），默认跳过已缓存作品，`refresh` 刷新全部；全部成功后才保存系列记录。
- CLI：`read/show/cat/list/export` 支持系列链接；`export <series-url>` 按顺序合并；`list --json` 增加 `series`/`seriesCount`。
- WebUI：`/api/works` 返回 `works+series`；新增 `/api/series/:id`、`/api/series/:id/export`；书架按系列分组（系列卡片 + 子作品），系列聚合阅读页按顺序渲染全部作品，支持系列 TXT/MD 合并下载与重新同步。
- 导出：`seriesToTxt` / `seriesToMarkdown` / `exportSeries`（系列头 + `【第 i / N 篇】` 分隔，顺序严格来自 `workIds`）。
- 测试增至 55 项全部通过（覆盖系列分页、顺序、限频槽位、缓存命中、API/CLI/导出合并）。

## 遗留

- 当前出口 IP 直连/纯 HTTP 方式被 AO3 Cloudflare 托管挑战拦截；Scrapling stealthy + `solve_cloudflare=true` 可用（每次约 18 秒）。持久 profile 复用 clearance 作为 ROADMAP P2-05。
- 其他 deferred 能力（P2-02 原始 HTML 缓存、P2-03 WebUI 删除、P2-04 章节级 notes）与 Open Questions 见 `ROADMAP.md`。
