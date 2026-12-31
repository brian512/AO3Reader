# Concepts

> 域词汇表：只定义项目专有术语，承载 spec。行为细节链到 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) 或 [`docs/solutions/`](./docs/solutions/)。

## 项目治理

### 进度真源
唯一进度真源是 [`ROADMAP.md`](./ROADMAP.md)。状态词：`done` · `in_progress` · `blocked` · `todo` · `deferred`；待办使用稳定 ID `P2-xx`。

### 文档同步触发表
`AGENTS.md` 中「代码变更 → 需更新哪些文档」映射表；修改对应代码时必须同步对应文档并同批提交。

## AO3 域

### 单篇公开作品（Work）
AO3 上的一个作品页，URL 形如 `https://archiveofourown.org/works/<id>`（可带 `?view_full_work=true` 全文参数或 `/chapters/<cid>` 单章路径，均归一化为同一 `workId` 并整篇缓存全部章节）。本项目只读公开作品。

### 作品引用（Work Ref）
`src/url.js` `parseAo3Target` / `parseWorkRef` 解析出的 `{ type:'work', workId, sourceUrl, canonicalUrl }`：
- `sourceUrl`：`https://archiveofourown.org/works/<id>`，用于展示/下载链接；
- `canonicalUrl`：附加 `?view_full_work=true&view_adult=true`，用于一次抓取全部章节（多章节连载全文）并跳过成人内容确认页。

### 系列（Series）
AO3 上按顺序组织多个作品的集合，URL 形如 `https://archiveofourown.org/series/<id>`。`parseAo3Target` 返回 `{ type:'series', seriesId, sourceUrl, canonicalUrl }`（canonicalUrl 带 `?view_adult=true`）。系列作品放在同一个 work 列表里由 DOM 顺序决定前后，**顺序即 `workIds` 顺序**；系列页可能分页（`?page=N`），同步时按 `next` 链接顺序抓取所有列表页并去重。

### 范围边界（Scope Boundary）
只接受 `archiveofourown.org` / `www.archiveofourown.org` 的 `/works/<id>` 单篇作品链接与 `/series/<id>` 系列链接（系列页只跟随其自身分页以取有序作品列表）。搜索 `/works/search`、标签列表、书签、`/downloads/`、其他域名一律拒绝（`INVALID_URL`，退出码 2）。不做站内搜索、批量/队列、不做 `/downloads/`、不让工具登录、不绕过 restricted 限制。参见 [`README.md` 安全 FAQ](./README.md#安全-faq)。

### 章节（Chapter）
作品正文的组成单元。一个 work 可有多章；`view_full_work=true` 返回全部章节。本项目把每章标题转换为 `## <章节标题>`，正文按顺序拼接。

## 内容缓存

### 内容缓存 / 缓存目录（Data Dir）
本地目录，默认 `~/.ao3reader`（可用 `AO3R_DATA_DIR` 覆盖）。内容包括：
- `works/<workId>/meta.json`：作品元数据与抓取来源；
- `works/<workId>/content.md`：作品正文 Markdown；
- `series/<seriesId>/meta.json`：系列元数据、`workIds`（按系列顺序）、`works` 摘要、`pageCount`、抓取来源；
- `state.json` / `fetch.lock`：限频状态，不属于内容缓存。

### 系列同步（Series Sync）
`service.ensureSeries`：先逐页抓取系列页（含分页，每页单独走限频槽位），解析出有序 `workIds`，再按顺序逐篇调用作品抓取流程（`ensureWorkByRef`，已缓存且非 `refresh` 的作品直接跳过，每个真实请求都独立等待 6s 槽位）。全部作品成功后才写入 `series/<id>/meta.json`；中途失败保留已抓作品，重试可续。`--refresh` 会重新抓系列页并刷新全部作品（仍受限频与冷却约束）。

### 书架聚合（Series Grouping）
WebUI `/api/works` 同时返回 `works` 与 `series`；属于已缓存系列的 works 在书架中只显示在系列分组下（系列卡片 + 按顺序的子作品按钮），不再单独平铺。点击系列卡片打开系列聚合阅读页（按 `workIds` 顺序渲染全部作品与下载入口）；点击子作品打开单篇阅读页。CLI `list` 同样按系列分组显示。

### 正文（content.md）
所有章节的正文文本 Markdown，含 `## 章节标题`、列表/引用/链接/表格等基本结构，以及作品级 `## End Notes`（若存在）。**不包含**作品标题 H1、摘要、作者 start notes、标签/统计（这些在 `meta.json`）；WebUI 复制/下载会在前面补 `# 标题`。

### 元数据（meta.json）
`workId`、`url`、`canonicalUrl`、`title`、`authors`、`fandoms`、`rating`、`warnings`、`categories`、`relationships`、`characters`、`tags`、`language`、`words`、`chaptersText`、`chapterCount`、`publishedChapters`、`totalChapters`、`published`、`updated`、`summary`、`notes`、`endNotes`、`stats`、`chapterList`，以及抓取溯源 `fetchedAt`、`fetchedVia`（`stealthy` / `http`，旧缓存可能保留历史值）、`fallback`、`fetchedUrl`。字段表见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

### 缓存命中（Cache Hit）
请求 `read` 且非 `refresh` 时，若 `works/<workId>/` 已完整存在，直接返回缓存结果（`fromCache: true`、`fetchedVia: "cache"`）。缓存命中**不经过限频器、不发网络请求**。

### 强制刷新（Refresh）
`read --refresh` 或 WebUI「重新抓取」：忽略已有缓存重新抓取并覆盖写入；仍然受限频与冷却约束。失败不会破坏旧缓存。

### 保存库 / 本地书架（Library）
缓存目录中所有 `works/<id>/meta.json` 的集合。CLI `ao3r list`、WebUI 左侧「本地书架」展示；按 `fetchedAt` 倒序排列。

### 导出 TXT（TXT Export）
由 `src/exporter.js` 从缓存作品生成的一个完整纯文本文件：元数据头（《标题》/作者/原作/分级/预警/分类/配对/角色/标签/语言/字数/章节/日期/原文链接）+【简介】+【作者注释】+ 全部分章正文（`content.md` 经 `markdownToPlainText` 去除 `##` 标题标记、`**`/`*`/`~~` 强调、Markdown 链接/图片/表格围栏与分隔行）。文件名由 `safeFilename` 生成（清洗非法字符、Windows 保留名并截断 80 字符）。导出只读本地缓存，不触发网络请求；WebUI 通过 `GET /api/works/:id/export?format=txt` 下载，CLI 通过 `ao3r export`。

### 导出系列（Series Export）
`exportSeries(series, works, 'txt'|'md')`：系列元数据头（《系列标题》/作者/作品数/总字数/起止日期/原文链接 +【系列简介】【系列注释】），然后严格按 `workIds`（即 `series` 顺序）将每篇作品的完整 `workToTxt` 用 `【第 i / N 篇】` 分隔合并成一个 `.txt`；WebUI 通过 `GET /api/series/:id/export?format=txt` 下载，CLI 通过 `ao3r export <series-url>`。单篇导出仍是 `导出 TXT`。

## 抓取与限频

### 抓取通道（Fetch Channel）
真正向 AO3 发起请求的实现，由 Python 桥接调用 Scrapling，共两个模式：
- **stealthy 通道**：Scrapling `StealthyFetcher.fetch`（真实 Chrome / bundled Chromium + 反检测；`solve_cloudflare=True` 解决 AO3 的 Cloudflare 托管挑战；`disable_resources=True` 减少页面子资源请求）；优先通道。
- **http 通道**：Scrapling `Fetcher.get`（curl_cffi 的浏览器 TLS/请求头伪装，无浏览器）；备选通道；在 Cloudflare 挑战下返回 403，此时不降级重试而是 `PLATFORM_BLOCKED` 冷却。

### Scrapling 桥接（scrapling_fetch.py）
`scripts/scrapling_fetch.py` 是 Node 与 Scrapling 之间的子进程桥接：`<python> scripts/scrapling_fetch.py <stealthy|http> <url>`，stdout 输出单个 JSON（`{ok:true,status,url,html,headers,elapsedMs}` 或 `{ok:false,error:{kind,message}}`），Scrapling 日志走 stderr。`--check` 用于 `ao3r setup` 与服务启动环境检查，输出 `{ok,python,pythonOk,scraplingVersion,browser:{mode,available,path,hint},issues}`。**Scrapling 自带重试在桥接里固定 `retries=1`、`retry_delay=0`**，限频只由 AO3Reader 的 RateLimiter 控制。`AO3R_SCRAPLING_PYTHON` 默认由 `resolveScraplingPython()` 自动推导：优先项目 `.venv/bin/python`（macOS/Linux）或 `.venv\Scripts\python.exe`（Windows），否则 `python3`/`python`。

### 环境检查（Environment Check）与自动安装（Auto Install）
`ao3r serve` / `npm start` 启动前由 `src/environment.js` 的 `ensureServeEnvironment` 检查：Node ≥ 22、Python ≥ 3.10、桥接脚本存在、Scrapling 已安装、浏览器可用（系统 Chrome 或 bundled Chromium）。缺失项分是否可自动安装：`scrapling_missing` 可自动安装——默认调用 `node scripts/setup-scrapling.js`（跨平台创建 `.venv` 并 `pip install scrapling[fetchers]`）后复查；`AO3R_AUTO_INSTALL=0` 可关闭自动安装只打印修复建议。仍缺失时 WebUI 仍会启动（缓存阅读可用）但抓取依赖未就绪。浏览器缺失只给指引不自动下载；Node/Python 版本不足需用户手动升级。

### Cloudflare 托管挑战（"Shields are up!"）
AO3 通过 Cloudflare 对部分网络/客户端返回 403 HTML 挑战页（标题 "Shields are up!"，含 `window._cf_chl_opt` / `Enable JavaScript and cookies to continue`）。纯 HTTP `Fetcher` 无法通过；`StealthyFetcher` 需 `solve_cloudflare=True`（默认开启）自动求解，实测约 18 秒。挑战页会被识别为 `PLATFORM_BLOCKED`（403）或由 `solve_cloudflare` 解决后返回正常页面。

### 安全降级（Fallback）
`auto` 模式下 stealthy 通道出现 `SCRAPLING_FAILED`（超时/浏览器启动失败/取页失败等）时，不立即改走 http，而是回到 RateLimiter 重新排队等待一个完整 `minIntervalMs` 槽位后再尝试 http 通道。`SCRAPLING_UNAVAILABLE`（Python/Scrapling 依赖缺失）、`RATE_LIMITED`、`PLATFORM_BLOCKED`、`LOGIN_REQUIRED`、`NOT_FOUND`、`PARSE_ERROR` 不降级重试。详情见 [`docs/solutions/integration-issues/scrapling-ao3-fetch.md`](./docs/solutions/integration-issues/scrapling-ao3-fetch.md)。

### 限频槽位（Rate Slot）
一次真实网络尝试的许可。`RateLimiter.waitForSlot` 在持有文件锁时检查：必须已过冷却期，且距 `lastAttemptAtMs` 至少 `minIntervalMs`（默认 6000 ms，硬下限）。获得槽位时先把当前时间写进 `state.json` 再发请求，因此进程崩溃/重启也不会缩短间隔。缓存命中不占槽位。Scrapling 关闭内置重试，保证一个槽位只对应一次请求。

### 最小间隔（Min Interval）
两次真实请求开始时间的最小差值，`AO3R_MIN_INTERVAL_MS` 默认 6000；配置小于 6000 直接报 `CONFIG_ERROR`。

### 冷却期（Cooldown）
收到 429/403（或页面级 robot/challenge 识别）后进入的状态：`cooldownUntilMs = max(旧冷却时间, now + max(AO3R_COOLDOWN_MS, Retry-After))`，默认 `AO3R_COOLDOWN_MS = 900000`（15 分钟）。冷却期内 `read` 直接抛 `RATE_LIMITED`（3）或 `PLATFORM_BLOCKED`（4），不发请求；不会自动重试。

### 文件锁（Fetch Lock）
`<dataDir>/fetch.lock`，`O_EXCL` 创建，内容含 pid 与获取时间；锁持有跨越「等待槽位 + 网络请求」全过程，保证跨进程单并发。PID 已死或超过 `lockStaleMs` 视为陈旧锁清理。等待锁超过 `lockTimeoutMs` 报 `LOCK_TIMEOUT`（3）。

## 边界与错误

### Typed Error
`src/errors.js` 的 `AppError`，带稳定 `code`、CLI 退出码与 HTTP 状态码；主要码：`INVALID_URL/INVALID_ARGUMENT`(2)、`RATE_LIMITED`(3)、`LOCK_TIMEOUT`(3)、`PLATFORM_BLOCKED`(4)、`NOT_FOUND`(5)、`LOGIN_REQUIRED`(6)、`SCRAPLING_UNAVAILABLE`(7)、`SCRAPLING_FAILED`/`UPSTREAM_ERROR`/`PARSE_ERROR`(1)。详见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

## Flagged ambiguities

- **「缓存」**：本项目说「缓存」一律指 AO3Reader 内容缓存（`~/.ao3reader/works/`）；不是 Scrapling / 浏览器的临时 profile 或安装缓存。
- **「正文」**：不含作品标题、摘要、start notes、元数据；含章节标题与作品级 End Notes。章节级 notes/summary 目前不保存（见 ROADMAP P2-04）。
- **「read」**：`ao3r read` 的语义是「确保作品在本地缓存中并返回」——可能命中缓存，不一定发生网络请求；要强制请求用 `--refresh`。
- **「stealthy / http」**：是 Scrapling 的两个 fetcher 模式名称，不是旧版 OpenCLI/http2 实现；OpenCLI 集成已按用户要求移除。
- **「限频」vs「冷却」**：限频是最小间隔 + 单并发 + 关闭内置重试；冷却是 429/403 后的一段时间直接拒绝请求。两者都由 `RateLimiter` 管理但触发条件不同。
- **「连载」vs「系列」**：连载指单个多章节作品（`/works/<id>`，一个 `workId`，`view_full_work=true` 一次取全部章节）；系列指多个独立作品按顺序组成的集合（`/series/<id>`，多个 `workIds`，可聚合在书架并合并导出）。系列页的分页（`?page=N`）与作品页分页是两回事，当前作品通过 `view_full_work=true` 取全文。
