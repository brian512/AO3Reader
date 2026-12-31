# AO3Reader

个人自用的低频 AO3（Archive of Our Own）阅读存档工具：粘贴一个 `/works/<id>` 作品链接，把元数据与全部章节正文保存到本机，之后从 CLI 或本地 WebUI 直接阅读，不再重复请求 AO3。

> 面向个人低频阅读。只读单篇公开作品，不做搜索、列表翻页、批量抓取、下载接口或登录管理。完整边界见[安全 FAQ](#安全-faq)。

## 技术栈

| 层级 | 技术 |
|------|------|
| 运行时 | Node.js ≥ 22（ESM，零 npm 依赖；原生 `fetch`、`node:test`、`node:http`） |
| 抓取通道 A | OpenCLI 浏览器桥接：驱动 `opencli browser <session> open/eval/close` 复用真实 Chrome 会话取原始 HTML（`npm run setup` 安装的私有适配器 `ao3 page` 作为通道配置标记，也可手动调用） |
| 抓取通道 B | HTTP/2 直连（Node `node:http2`，诚实 User-Agent；能快速识别 AO3/Cloudflare 429，OpenCLI 不可用时的保守降级） |
| 正文解析 | 自研轻量 HTML DOM + AO3 选择器 + HTML→Markdown（`src/parser.js`） |
| 存储 | 本地文件缓存（默认 `~/.ao3reader/works/<workId>/{meta.json,content.md}`） |
| 限频 | 跨进程文件锁 + 持久化请求时钟 + 429/403 冷却期（`src/rate-limit.js`） |
| WebUI | 原生 HTML/CSS/ES Module（`public/`），本地 `127.0.0.1` 服务 + JSON API |
| CLI | `ao3r`（`bin/ao3r.js` → `src/cli.js`），JSON 错误契约 + 稳定退出码 |

## 使用场景

| 角色 | 做什么 | 需要什么 |
|------|--------|----------|
| 个人读者（WebUI） | 在浏览器里粘贴链接保存作品、在书架里回看、复制/下载 Markdown | 运行 `npm start`，打开 `http://127.0.0.1:4173` |
| AI Agent（CLI） | 抓取/读取作品正文交给下游任务，先查缓存再决定是否请求 | `node bin/ao3r.js read <url> --json`（或加入 PATH 后 `ao3r`） |
| 工具维护者 | 调整 AO3 解析规则、限频参数、WebUI/CLI | 阅读 [`AGENTS.md`](./AGENTS.md) 与 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) |

## 快速开始

```bash
# 运行环境：Node.js >= 22；无需 npm install（零依赖）
npm test                 # 32 个单元/集成测试

npm run setup            # 把私有 opencli 适配器安装到 ~/.opencli/clis/ao3/page.js
opencli validate ao3     # 预期：PASS

# 建议设置联系方式写入诚实 User-Agent（可选但推荐）
export AO3R_CONTACT="your-name-or-email"

# 启动 WebUI（默认 http://127.0.0.1:4173）
npm start

# CLI（在另一终端）
node bin/ao3r.js read 62407186                 # 抓取并缓存，TTY 下直接打印正文 Markdown
node bin/ao3r.js read <url> --format json      # 给 agent：含元数据与正文的 JSON
node bin/ao3r.js list
node bin/ao3r.js show <id>
node bin/ao3r.js cat <id>
node bin/ao3r.js status
```

- opencli 浏览器桥接未连接（Chrome 扩展未连接）时，默认 `auto` 会先消耗一个 6 秒限频槽位再自动降级到直连 HTTP；想直接走 HTTP 可加 `--via http` 或设置 `AO3R_FETCH_MODE=http`。
- 缓存目录默认 `~/.ao3reader`，可用 `AO3R_DATA_DIR` 或 `--data-dir` 覆盖。内容留在本机，不要提交到公开仓库。

## 系统架构

```mermaid
flowchart LR
  Human[人类读者] --> WebUI[WebUI public/]
  Agent[AI Agent] --> CLI[ao3r CLI]
  WebUI -->|/api/works| Server[src/server.js]
  Server --> Service[src/service.js]
  CLI --> Service
  Service -->|命中且非 refresh| Cache[(本地缓存 works/id/)]
  Service -->|未命中 / refresh| Gate[RateLimiter 文件锁 + 限频槽位]
  Gate --> Opencli[opencli 通道: browser 桥接<br/>open/eval/close]
  Opencli -->|不可用/失败 且 auto| Http[HTTP 通道: 诚实 UA 直连]
  Opencli --> Parser[src/parser.js]
  Http --> Parser
  Parser --> Cache
  Cache --> Service
```

- 详细数据流、状态机、API/配置表与解析规则见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。
- 进度真源见 [`ROADMAP.md`](./ROADMAP.md)，域词汇见 [`CONCEPTS.md`](./CONCEPTS.md)，需求 origin 见 [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md)。

## 仓库结构

| 目录 / 文件 | 说明 |
|-------------|------|
| `bin/ao3r.js` | CLI 可执行入口 |
| `src/cli.js` | 命令解析、输出格式、退出码映射 |
| `src/service.js` | 缓存 → 锁 → 限频 → 抓取 → 解析 → 落盘编排 |
| `src/rate-limit.js` | 跨进程文件锁、最小间隔、冷却期状态 |
| `src/fetchers.js` | opencli 浏览器通道（`opencli browser` open/eval/close）与 HTTP/2 直连两个抓取通道 |
| `src/parser.js` | AO3 作品页 HTML 解析与 HTML→Markdown |
| `src/cache.js` | `works/<id>/meta.json` + `content.md` 原子读写 |
| `src/server.js` | 本地 WebUI 静态服务 + JSON API + CSRF 防护 |
| `src/config.js` / `src/errors.js` / `src/url.js` | 配置、typed error、作品链接范围校验 |
| `adapters/ao3/page.js` | OpenCLI 私有适配器源码（`npm run setup` 安装到 `~/.opencli/clis/ao3/page.js`，作为 opencli 通道配置标记与手动命令；当前自动抓取走 `opencli browser` 子命令） |
| `public/` | WebUI 页面、样式、安全 Markdown 渲染器 |
| `test/` | `node:test` 单测/集成测试与合成 fixture（不含真实作品正文） |
| `docs/` | 架构、需求 origin、实施计划、问题沉淀 |
| `AGENTS.md` / `README.md` / `ROADMAP.md` / `CONCEPTS.md` | 根目录四份必备文档 |

## 安全 FAQ

**1. 为什么只接受 `/works/<id>` 链接？**
AO3 的 `robots.txt` 禁止搜索、标签搜索、下载等路径；ToS 也明确限制为商业生成式 AI 取素材或做托管/付费墙应用而抓取。本工具把范围压到最小：只读单篇公开作品，不做搜索、列表翻页、批量、`/downloads/`。见 `src/url.js` 与 `adapters/ao3/page.js` 的白名单校验。

**2. 限频是怎么保证的？**
- 最小请求间隔硬下限 6000 ms（`AO3R_MIN_INTERVAL_MS` 只能调大，写成 < 6000 会报配置错误）。
- 单并发：`~/.ao3reader/fetch.lock` 文件锁跨进程串行，锁持有到抓取结束；崩溃残留锁按 PID/时间判定清理。
- 持久化时钟：`state.json` 记录 `lastAttemptAtMs`，重启 CLI/WebUI 也不会绕过间隔；每次尝试在发请求前先落盘占位。
- 429/403：进入冷却期（默认 15 分钟；429 带 `Retry-After` 时取更长者），后续请求直接快速失败，**不自动重试**。
- 缓存命中完全不经过限频器，不产生网络请求。
- 默认 `auto` 模式从 opencli 降级到 HTTP 时，会重新排队等待一个完整间隔，宁可慢也不连发两次请求。

**3. 数据存在哪？会上传吗？**
正文与元数据只写入本机 `~/.ao3reader`（或 `AO3R_DATA_DIR`）。没有遥测、没有第三方字体/脚本/CDN。WebUI 默认只监听 `127.0.0.1`，无鉴权，**不要改绑定到公网地址**。缓存是受版权保护的作者作品，不要提交仓库、不要公开分发。

**4. 登录 / restricted 作品怎么办？**
工具不提供登录、不保存账号、不绕过 restricted 限制。公开作品可读；restricted 作品会返回 `LOGIN_REQUIRED`（退出码 6）。提示：opencli 通道复用你本机浏览器已有会话，若你在该 Chrome 中已登录 AO3，可能能看到你本人账号可见的内容；这属于你本人浏览器会话的附带结果，工具不主动登录也不建议用于读取 restricted 作品。

**5. 遇到 429 / 403 怎么办？**
等冷却期结束（`ao3r status` 可查看 `cooldownUntil`）。不要删除 `state.json` 绕过冷却，也不要并发启动多个进程抓新作品。若频繁触发，调大 `AO3R_MIN_INTERVAL_MS` 与 `AO3R_COOLDOWN_MS`。若 AO3 返回「The bot servers are currently overloaded / using a VPN」，通常是出口 IP 被站方风控：HTTP 通道会快速识别 429 并进入冷却；opencli 浏览器通道使用真实 Chrome 会话可能仍能正常读取，若浏览器也返回 429 同样进入冷却，可切换网络/关闭代理或等待后再试。

**6. opencli 不可用还能用吗？**
可以。`--via auto` 在 opencli 通道未配置（`npm run setup` 未执行、适配器标记不存在）时直接走 HTTP；已配置但浏览器桥接不可用/失败时，消耗下一个限频槽位后降级 HTTP。`--via http` 可强制直连，`--via opencli` 可强制只走浏览器通道（失败即返回 `OPENCLI_UNAVAILABLE`，退出码 7）。当前抓取通过 `opencli browser <session> open/eval/close` 驱动浏览器，因为 OpenCLI 1.8.7 的 adapter surface 在 AO3 上导航会被拒（`Navigation rejected.`）；私有适配器 `ao3 page` 仍由 `npm run setup` 安装并可通过 `opencli validate ao3` 校验，可用于手动取单篇 HTML。

**7. WebUI 有哪些本地安全防护？**
只监听回环地址；POST API 要求 `Content-Type: application/json` 且校验 `Origin` 同源；静态文件禁止路径穿越；设置 CSP、`X-Frame-Options: DENY`、`nosniff`；正文由 `public/markdown.js` 先 HTML 转义再生成固定标签，链接只允许 `http(s)://`，不会执行 AO3 页面脚本。

**8. 会违反 AO3 ToS 吗？**
个人低频、缓存自己读过的东西、不外传、不商业化，属于用户自担风险的灰色边缘；AO3 明确保留封禁程序的权利。工具不提供批量/搜索/下载/商业化用途，也不应提交到公开分发的爬取工具仓库。若需要批量存档或追更，请使用 AO3 官方订阅/RSS 或 Calibre + FanFicFare。

## 配置项（环境变量）

| 变量 | 默认 | 说明 |
|------|------|------|
| `AO3R_DATA_DIR` | `~/.ao3reader` | 缓存与限频状态目录 |
| `AO3R_FETCH_MODE` | `auto` | `auto` / `opencli` / `http` |
| `AO3R_MIN_INTERVAL_MS` | `6000` | 最小请求间隔，硬下限 6000 |
| `AO3R_COOLDOWN_MS` | `900000` | 429/403 冷却期（15 分钟） |
| `AO3R_CONTACT` | 空 | 写入 User-Agent 的联系方式，便于站方识别个人低频访问 |
| `AO3R_HTTP_TIMEOUT_MS` | `30000` | 直连 HTTP 超时 |
| `AO3R_OPENCLI_BIN` | `opencli` | opencli 可执行文件 |
| `AO3R_OPENCLI_ADAPTER_PATH` | `~/.opencli/clis/ao3/page.js` | 私有适配器安装路径 |
| `AO3R_OPENCLI_CONNECT_TIMEOUT_SEC` | `8` | 传给 opencli 的浏览器连接超时 |
| `AO3R_OPENCLI_TIMEOUT_MS` | `120000` | 单次 opencli 调用超时 |
| `AO3R_HOST` / `AO3R_PORT` | `127.0.0.1` / `4173` | WebUI 绑定地址与端口 |
