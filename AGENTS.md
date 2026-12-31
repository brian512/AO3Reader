# AGENTS.md

给在这个仓库里工作的 AI agent 的项目说明。先读本文 + [`ROADMAP.md`](./ROADMAP.md) + [`CONCEPTS.md`](./CONCEPTS.md) 再动手。

## 项目现状

个人低频 AO3 阅读存档工具（CLI + 本地 WebUI），零 npm 依赖，Node.js ≥ 22 ESM。

| 模块 | 路径 | 职责 |
|------|------|------|
| CLI | `bin/ao3r.js` → `src/cli.js` | `read/list/show/cat/status/serve/setup`，JSON 错误契约与退出码 |
| WebUI/API | `src/server.js` + `public/` | 本地静态页面、`/api/*` JSON API、CSRF/CSP 防护、安全 Markdown 渲染 |
| 编排 | `src/service.js` | 缓存命中 → 文件锁 → 限频槽位 → 抓取 → 解析 → 落盘；auto 降级 |
| 限频 | `src/rate-limit.js` | 跨进程文件锁、持久化最小间隔 6s、429/403 冷却期 |
| 抓取 | `src/fetchers.js` | opencli 浏览器通道（`opencli browser` open/eval/close）+ HTTP/2 直连备选；错误分类 |
| 解析 | `src/parser.js` | 轻量 DOM、元数据/章节抽取（含单章 `userstuff` 回退）、HTML→Markdown、错误页识别 |
| 缓存 | `src/cache.js` | `works/<id>/{meta.json,content.md}` 原子写、列表 |
| 领域/配置 | `src/url.js` `src/config.js` `src/errors.js` | `/works/<id>` 范围校验、env 配置（最小间隔硬下限 6000）、typed error |
| OpenCLI 适配器 | `adapters/ao3/page.js` | 单篇作品原始 HTML 适配器（安装到 `~/.opencli/clis/ao3/page.js`，作为通道配置标记/手动命令；自动抓取走 browser 子命令） |
| 测试 | `test/` | `node --test`，合成 fixture 不含真实作品正文 |

## 架构

端到端一句话：`WebUI/CLI → service（缓存优先）→ RateLimiter（文件锁 + 6s 槽位 + 冷却）→ opencli browser 桥接或 HTTP/2 直连 → parser → 本地缓存`。

状态真源：[`ROADMAP.md`](./ROADMAP.md)；架构导航：[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)（代码是真源，文档是导航图）；需求 origin：[`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md)；问题沉淀：[`docs/solutions/`](./docs/solutions/)。

## 常用命令

```bash
node --test                          # 全量测试（当前 32 个）
npm test                             # 等价
npm run setup                        # 安装 opencli 私有适配器到 ~/.opencli/clis/ao3/page.js
opencli validate ao3                 # 校验私有适配器（不需要浏览器桥接）
npm start                            # 启动 WebUI: http://127.0.0.1:4173
node bin/ao3r.js read <url|id> --format json --via http   # 直接走 HTTP 通道
node bin/ao3r.js list --json
node bin/ao3r.js status --json
node bin/ao3r.js cat <id>
AO3R_DATA_DIR=/tmp/ao3r-smoke node bin/ao3r.js ...        # 用临时数据目录做冒烟，避免污染个人书架
```

## 已知坑

- **不要绕过限频。** `state.json` / `fetch.lock` 是限频正确性的一部分；测试或排查用 `AO3R_DATA_DIR` 指向临时目录，不要删个人数据目录里的状态。最小间隔硬下限 6000 ms 在 `src/config.js` 校验，不能通过 env 调低。
- **opencli 桥接不可用会消耗一个槽位再降级。** `--via auto` 下先尝试 opencli；`OPENCLI_UNAVAILABLE/OPENCLI_FAILED` 后必须重新等一个完整 `minIntervalMs` 才走 HTTP（见 `src/service.js`）。这是有意保守设计，不是 bug。只想直连用 `--via http` 或 `AO3R_FETCH_MODE=http`。
- **429/403 绝不自动重试。** `RATE_LIMITED` / `PLATFORM_BLOCKED` 会写入冷却（默认 15 分钟，`Retry-After` 更长时取更长者），其他错误只在 opencli 通道自动降级；`LOGIN_REQUIRED`/`NOT_FOUND`/`PARSE_ERROR` 不换通道重试。
- **AO3 元数据 `dl.work.meta.group` 在 `#workskin` 之外。** 解析要先在 `#workskin` 找，找不到回落整页（`src/parser.js` `parseWorkHtml`）。
- **章节选择器不能只按 class。** 章节内部还有 `.chapter.preface` 也带 `chapter` class；必须匹配 `id="chapter-N"`。
- **`textOf` 会跳过 `<title>`/`<script>` 等标签。** 取文档 `<title>` 回退用 `rawTextOf`，不要用 `textOf`。
- **`content.md` 只含章节正文 + `##` 标题 + `## End Notes`。** 标题、摘要、作者注释、标签、统计在 `meta.json`；复制/下载/`# title` 前置由调用方（CLI `cat` 只输出 content.md，WebUI 复制/下载会加 H1）。
- **缓存目录默认在 `~/.ao3reader`，不要在仓库内提交缓存。** `.gitignore` 已忽略 `data/`，不要改默认值到 repo 内。
- **opencli 适配器是双份文件。** 仓库源 `adapters/ao3/page.js`，安装副本 `~/.opencli/clis/ao3/page.js`；改完源文件必须 `npm run setup` 并 `opencli validate ao3`。它只返回原始 HTML，字段解析统一在 `src/parser.js`。
- **opencli 适配器必须保留 `navigateBefore: false`。** OpenCLI 对 `Strategy.COOKIE` + `domain` 默认会先预导航到 `https://archiveofourown.org`，导致每次抓取额外发一次 AO3 首页请求（不受限频计数、易触发 429）；`page.goto` 只允许在 `func` 内显式调用一次。`test/adapter.test.js` 做了静态防回归。
- **当前 opencli 抓取走 `opencli browser` 子命令而不是 adapter surface。** OpenCLI 1.8.7 的 adapter surface 导航 AO3 会报 `Navigation rejected.`（`opencli ao3 page` / `opencli web read` 均复现），而 `opencli browser <session> open/eval/close` 的 browser surface 正常。`OpencliFetcher` 每次生成唯一 `ao3r-*` session，open 成功后必须 close；open 失败不额外 close。适配器文件仍作为 `available()` 配置标记。
- **HTTP 通道必须用 `node:http2`，不要改回 `fetch`。** Node `fetch`/undici 走 HTTP/1.1，AO3/Cloudflare 对被风控 IP 可能挂起连接（表现为 30s 超时 `FETCH_FAILED`），而 HTTP/2 能在约 1s 返回 429 文本页，从而正确进入冷却。
- **单章作品 #chapters 结构不同。** 新版 AO3 单章页是 `#chapters > h3.landmark + div.userstuff`，没有 `id="chapter-N"`，`userstuff` 也没有 `module` class；解析回退必须接受纯 `userstuff`。
- **降级诊断看 stderr。** `auto` 模式 opencli 失败降级前会在 stderr 打印 `[ao3r] opencli channel failed (...)`；排查 429 时先看这条原因，不要盲目清 `state.json` 冷却。
- **不要改用 `opencli web read`。** 曾实测可取整页 Markdown，但带导航噪声且拿不到干净结构化字段；当前方案是 OpenCLI 浏览器桥接（browser 子命令 / 私有适配器）取原始 HTML + 本地解析。
- **Node ≥ 22。** 依赖原生 `fetch`、`AbortSignal.timeout`、`node:test`；没有 `npm install` 步骤。
- **WebUI 无鉴权且默认只绑 `127.0.0.1`。** 不要把 `--host`/`AO3R_HOST` 改成 `0.0.0.0` 暴露到公网；POST 接口依赖 JSON Content-Type 与同源 Origin 校验防 CSRF。

## 文档同步约定

| 代码变更 | 需更新的文档 |
|----------|-------------|
| `src/parser.js` / `adapters/ao3/page.js` | `docs/ARCHITECTURE.md` §解析规则与选择器；`CONCEPTS.md`（若新增术语） |
| `src/rate-limit.js` / `src/service.js` / `src/fetchers.js` | `docs/ARCHITECTURE.md` §数据流、§限频状态机、§错误映射；`README.md` 安全 FAQ |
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
- 不提交缓存正文（`~/.ao3reader` 在仓库外；`data/` 已忽略），不把真实作品正文固化进测试 fixture（只用合成示例）。
