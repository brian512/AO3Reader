# Concepts

> 域词汇表：只定义项目专有术语，承载 spec。行为细节链到 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) 或 [`docs/solutions/`](./docs/solutions/)。

## 项目治理

### 进度真源
唯一进度真源是 [`ROADMAP.md`](./ROADMAP.md)。状态词：`done` · `in_progress` · `blocked` · `todo` · `deferred`；待办使用稳定 ID `P2-xx`。

### 文档同步触发表
`AGENTS.md` 中「代码变更 → 需更新哪些文档」映射表；修改对应代码时必须同步对应文档并同批提交。

## AO3 域

### 单篇公开作品（Work）
AO3 上的一个作品页，URL 形如 `https://archiveofourown.org/works/<id>`（可带 `/chapters/<cid>`，归一化为同一 `workId`）。本项目只读公开作品。

### 作品引用（Work Ref）
`src/url.js` 解析出的 `{ workId, sourceUrl, canonicalUrl }`：
- `sourceUrl`：`https://archiveofourown.org/works/<id>`，用于展示/下载链接；
- `canonicalUrl`：附加 `?view_full_work=true&view_adult=true`，用于抓取全部章节并跳过成人内容确认页。

### 范围边界（Scope Boundary）
只接受 `archiveofourown.org` / `www.archiveofourown.org` 的 `/works/<id>` 单篇作品链接。搜索 `/works/search`、标签列表、书签、`/downloads/`、其他域名一律拒绝（`INVALID_URL`，退出码 2）。不做批量、不让工具登录、不绕过 restricted 限制。参见 [`README.md` 安全 FAQ](./README.md#安全-faq)。

### 章节（Chapter）
作品正文的组成单元。一个 work 可有多章；`view_full_work=true` 返回全部章节。本项目把每章标题转换为 `## <章节标题>`，正文按顺序拼接。

## 内容缓存

### 内容缓存 / 缓存目录（Data Dir）
本地目录，默认 `~/.ao3reader`（可用 `AO3R_DATA_DIR` 覆盖）。里面有两类东西：
- `works/<workId>/meta.json`：元数据与抓取来源；
- `works/<workId>/content.md`：正文 Markdown；
- `state.json` / `fetch.lock`：限频状态，不属于内容缓存。

### 正文（content.md）
所有章节的正文文本 Markdown，含 `## 章节标题`、列表/引用/链接/表格等基本结构，以及作品级 `## End Notes`（若存在）。**不包含**作品标题 H1、摘要、作者 start notes、标签/统计（这些在 `meta.json`）；WebUI 复制/下载会在前面补 `# 标题`。

### 元数据（meta.json）
`workId`、`url`、`canonicalUrl`、`title`、`authors`、`fandoms`、`rating`、`warnings`、`categories`、`relationships`、`characters`、`tags`、`language`、`words`、`chaptersText`、`chapterCount`、`publishedChapters`、`totalChapters`、`published`、`updated`、`summary`、`notes`、`endNotes`、`stats`、`chapterList`，以及抓取溯源 `fetchedAt`、`fetchedVia`、`fallback`、`fetchedUrl`。字段表见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

### 缓存命中（Cache Hit）
请求 `read` 且非 `refresh` 时，若 `works/<workId>/` 已完整存在，直接返回缓存结果（`fromCache: true`、`fetchedVia: "cache"`）。缓存命中**不经过限频器、不发网络请求**。

### 强制刷新（Refresh）
`read --refresh` 或 WebUI「重新抓取」：忽略已有缓存重新抓取并覆盖写入；仍然受限频与冷却约束。失败不会破坏旧缓存。

### 保存库 / 本地书架（Library）
缓存目录中所有 `works/<id>/meta.json` 的集合。CLI `ao3r list`、WebUI 左侧「本地书架」展示；按 `fetchedAt` 倒序排列。

## 抓取与限频

### 抓取通道（Fetch Channel）
真正向 AO3 发起请求的实现，共两个：
- **opencli 通道**：驱动 `opencli browser <session> open <url> --window background` → `eval` 取 `document.documentElement.outerHTML` → `close`，经 OpenCLI 浏览器桥接复用真实 Chrome 会话取原始 HTML；优先通道。
- **HTTP 通道**：Node `node:http2` 直连（不依赖 Node `fetch` 的 HTTP/1.1），诚实 `User-Agent`（可由 `AO3R_CONTACT` 加联系方式）；备选通道，能快速识别 429。

### opencli 私有适配器（ao3 page）
`adapters/ao3/page.js`（安装到 `~/.opencli/clis/ao3/page.js`）。只接受 `/works/<id>`，通过 `page.goto` 打开作品页并返回 `{url,title,html}`；不搜索、不重试、不管限频。当前它的存在同时作为 opencli 通道「已配置」标记（`available()` 检查该文件），也可手动执行 `opencli ao3 page <url> -f json`；自动抓取因 OpenCLI 1.8.7 adapter surface 在 AO3 上报 `Navigation rejected.` 而改走 `opencli browser` 子命令（browser surface 正常）。若未来 OpenCLI 修复 adapter surface，可切回单命令适配器通道（见 ROADMAP Open Questions）。

### 安全降级（Fallback）
`auto` 模式下 opencli 通道出现 `OPENCLI_UNAVAILABLE`（桥接未连接/未安装/opencli 缺失）或 `OPENCLI_FAILED` 时，不立即直连，而是回到 RateLimiter 重新排队等待一个完整 `minIntervalMs` 槽位后再尝试 HTTP 通道。`RATE_LIMITED`、`PLATFORM_BLOCKED`、`LOGIN_REQUIRED`、`NOT_FOUND`、`PARSE_ERROR` 不降级重试。详情见 [`docs/solutions/integration-issues/opencli-browser-bridge-fallback.md`](./docs/solutions/integration-issues/opencli-browser-bridge-fallback.md)。

### 限频槽位（Rate Slot）
一次真实网络尝试的许可。`RateLimiter.waitForSlot` 在持有文件锁时检查：必须已过冷却期，且距 `lastAttemptAtMs` 至少 `minIntervalMs`（默认 6000 ms，硬下限）。获得槽位时先把当前时间写进 `state.json` 再发请求，因此进程崩溃/重启也不会缩短间隔。缓存命中不占槽位。

### 最小间隔（Min Interval）
两次真实请求开始时间的最小差值，`AO3R_MIN_INTERVAL_MS` 默认 6000；配置小于 6000 直接报 `CONFIG_ERROR`。

### 冷却期（Cooldown）
收到 429/403（或页面级 robot/challenge 识别）后进入的状态：`cooldownUntilMs = max(旧冷却时间, now + max(AO3R_COOLDOWN_MS, Retry-After))`，默认 `AO3R_COOLDOWN_MS = 900000`（15 分钟）。冷却期内 `read` 直接抛 `RATE_LIMITED`（3）或 `PLATFORM_BLOCKED`（4），不发请求；不会自动重试。

### 文件锁（Fetch Lock）
`<dataDir>/fetch.lock`，`O_EXCL` 创建，内容含 pid 与获取时间；锁持有跨越「等待槽位 + 网络请求」全过程，保证跨进程单并发。PID 已死或超过 `lockStaleMs` 视为陈旧锁清理。等待锁超过 `lockTimeoutMs` 报 `LOCK_TIMEOUT`（3）。

## 边界与错误

### Typed Error
`src/errors.js` 的 `AppError`，带稳定 `code`、CLI 退出码与 HTTP 状态码；主要码：`INVALID_URL/INVALID_ARGUMENT`(2)、`RATE_LIMITED`(3)、`PLATFORM_BLOCKED`(4)、`NOT_FOUND`(5)、`LOGIN_REQUIRED`(6)、`OPENCLI_UNAVAILABLE`(7)、`UPSTREAM_ERROR/FETCH_FAILED/PARSE_ERROR`(1)。详见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

## Flagged ambiguities

- **「缓存」**：`opencli` 的 `OPENCLI_CACHE_DIR` 只存抓包/浏览器状态；本项目说「缓存」一律指 AO3Reader 内容缓存（`~/.ao3reader/works/`）。
- **「正文」**：不含作品标题、摘要、start notes、元数据；含章节标题与作品级 End Notes。章节级 notes/summary 目前不保存（见 ROADMAP P2-04）。
- **「read」**：`ao3r read` 的语义是「确保作品在本地缓存中并返回」——可能命中缓存，不一定发生网络请求；要强制请求用 `--refresh`。
- **「opencli 通道」**：当前指 `opencli browser <session> open/eval/close` 浏览器桥接取原始 HTML（原始导航为 `opencli web read` 产出的整页 Markdown 噪声多、缺结构化字段，已否决）；私有适配器 `opencli ao3 page` 保留为手动单命令与配置标记，因 OpenCLI 1.8.7 adapter surface 在 AO3 导航被拒而暂不作为自动抓取路径。
- **「限频」vs「冷却」**：限频是最小间隔 + 单并发；冷却是 429/403 后的一段时间直接拒绝请求。两者都由 `RateLimiter` 管理但触发条件不同。
