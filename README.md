# AO3Reader

个人自用的低频 AO3（Archive of Our Own）阅读存档工具：粘贴一个 `/works/<id>` 作品链接，把元数据与全部章节正文保存到本机，之后从 CLI 或本地 WebUI 直接阅读，不再重复请求 AO3。

> 面向个人低频阅读。只读单篇公开作品，不做搜索、列表翻页、批量抓取、下载接口或登录管理。完整边界见[安全 FAQ](#安全-faq)。

## 技术栈

| 层级 | 技术 |
|------|------|
| 运行时 | Node.js ≥ 22（ESM，零 npm 依赖）；Python ≥ 3.10 + [Scrapling](https://github.com/D4Vinci/Scrapling) 0.5.x（项目 `.venv`，`npm run setup` 安装） |
| 抓取通道 A（stealthy） | Scrapling `StealthyFetcher.fetch`：隐藏/真实 Chrome 浏览器 + 反检测，默认 `solve_cloudflare=true` 处理 AO3 的 Cloudflare 托管挑战（"Shields are up!" 403） |
| 抓取通道 B（http） | Scrapling `Fetcher.get`：curl_cffi 浏览器 TLS/请求头伪装，无浏览器；`auto` 模式仅在 stealthy 失败后降级 |
| 正文解析 | 自研轻量 HTML DOM + AO3 选择器 + HTML→Markdown（`src/parser.js`） |
| 存储 | 本地文件缓存（默认 `~/.ao3reader/works/<workId>/{meta.json,content.md}`） |
| 限频 | 跨进程文件锁 + 持久化请求时钟 + 429/403 冷却期（`src/rate-limit.js`）；Scrapling 自带重试在桥接脚本中硬关闭（`retries=1`） |
| WebUI | 原生 HTML/CSS/ES Module（`public/`），本地 `127.0.0.1` 服务 + JSON API |
| CLI | `ao3r`（`bin/ao3r.js` → `src/cli.js`），JSON 错误契约 + 稳定退出码 |

## 使用场景

| 角色 | 做什么 | 需要什么 |
|------|--------|----------|
| 个人读者（WebUI） | 在浏览器里粘贴链接保存作品、在书架里回看、复制/下载 Markdown | 运行 `npm start`，打开 `http://127.0.0.1:4173` |
| AI Agent（CLI） | 抓取/读取作品正文交给下游任务，先查缓存再决定是否请求 | `node bin/ao3r.js read <url> --format json`（或加入 PATH 后 `ao3r`） |
| 工具维护者 | 调整 Scrapling 桥接/参数、AO3 解析规则、限频、WebUI/CLI | 阅读 [`AGENTS.md`](./AGENTS.md) 与 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) |

## 快速开始

```bash
# 运行环境：Node.js >= 22；无需 npm install（零 npm 依赖）
npm test                 # 43 个单元/集成测试

npm run setup            # 跨平台 Node 安装脚本：在项目 .venv 中安装 Scrapling[fetchers]
node bin/ao3r.js setup   # 检查 Scrapling 运行时（Python / Scrapling / Chrome）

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

- 默认 `AO3R_FETCH_MODE=auto`：优先 Scrapling **stealthy**（真实 Chrome，headless，`solve_cloudflare=true`）；若 stealthy 抛 `SCRAPLING_FAILED`，会重新排队等待一个完整 6 秒槽位后再尝试 **http** 通道。`--via stealthy` / `--via http` 可强制单通道。
- 默认使用本机已安装的 Google Chrome（`AO3R_SCRAPLING_REAL_CHROME=1`，macOS 默认 `/Applications/Google Chrome.app`，Windows 自动探测 `Program Files` / `LOCALAPPDATA`）。若没有 Chrome，可运行 Scrapling CLI 的 `install` 下载 bundled Chromium，并设置 `AO3R_SCRAPLING_REAL_CHROME=0`（macOS/Linux 路径 `.venv/bin/scrapling`，Windows 路径 `.venv\Scripts\scrapling.exe`）。
- **服务启动环境检查**：`ao3r serve` / `npm start` 启动时会检查 Node（>=22）、Python（>=3.10）、桥接脚本、Scrapling 与浏览器（Chrome / bundled Chromium）。若缺少可自动安装的依赖（如项目 `.venv` 中未安装 Scrapling），会先提示缺失项，再自动运行 `npm run setup`（`scripts/setup-scrapling.js`）并复查；安装成功后继续启动。设置 `AO3R_AUTO_INSTALL=0` 可关闭自动安装、只打印修复建议。若最终仍有依赖未就绪，服务仍会启动（可阅读本地缓存），同时打印修复指引。
- **跨平台**：安装器是 Node 脚本（不依赖 `/bin/sh`），自动区分 macOS/Linux 的 `.venv/bin/python` 与 Windows 的 `.venv\Scripts\python.exe`；Windows 下创建虚拟环境会依次尝试 `python`、`py -3`、`python3`；Python 侧同样按平台探测 Chrome 路径。
- AO3 当前对部分网络返回 Cloudflare 托管挑战（403 页面 "Shields are up!"，含 `cf_chl_opt`）；stealthy + `solve_cloudflare=true` 实测可自动通过（约 18 秒/次），纯 `http` 通道在挑战下会 403。
- 缓存目录默认 `~/.ao3reader`，可用 `AO3R_DATA_DIR` 或 `--data-dir` 覆盖。`.venv/` 与缓存内容都留在本机，不要提交到公开仓库。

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
  Gate --> Stealthy[Scrapling StealthyFetcher<br/>真实 Chrome + solve_cloudflare]
  Stealthy -->|SCRAPLING_FAILED 且 auto| Http[Scrapling Fetcher<br/>TLS impersonation]
  Stealthy --> Parser[src/parser.js]
  Http --> Parser
  Parser --> Cache
  Cache --> Service
```

- Node 通过子进程调用 `scripts/scrapling_fetch.py <stealthy|http> <url>`，Python 侧打印单个 JSON 结果；Scrapling 日志走 stderr。详细数据流、状态机、API/配置表与解析规则见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。
- 进度真源见 [`ROADMAP.md`](./ROADMAP.md)，域词汇见 [`CONCEPTS.md`](./CONCEPTS.md)，需求 origin 见 [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md)。

## 仓库结构

| 目录 / 文件 | 说明 |
|-------------|------|
| `bin/ao3r.js` | CLI 可执行入口 |
| `src/cli.js` | 命令解析、输出格式、退出码映射；`serve` 启动前触发环境检查 |
| `src/service.js` | 缓存 → 锁 → 限频 → 抓取 → 解析 → 落盘编排 |
| `src/rate-limit.js` | 跨进程文件锁、最小间隔、冷却期状态 |
| `src/fetchers.js` | Scrapling 桥接通道（stealthy / http）封装、HTML 阻断页识别、错误分类、`inspectEnvironment` / `checkScrapling` |
| `src/environment.js` | 服务启动环境检查、缺失依赖提示与自动安装（`scripts/setup-scrapling.js`）编排 |
| `scripts/scrapling_fetch.py` | Scrapling 子进程桥接：`StealthyFetcher` / `Fetcher`（`retries=1`）、JSON 输出、`--check` 环境探测 |
| `scripts/setup-scrapling.js` | `npm run setup`：跨平台创建 `.venv` 并安装 `scrapling[fetchers]`（Windows 兼容） |
| `src/parser.js` | AO3 作品页 HTML 解析与 HTML→Markdown |
| `src/cache.js` | `works/<id>/meta.json` + `content.md` 原子读写 |
| `src/server.js` | 本地 WebUI 静态服务 + JSON API + CSRF 防护 |
| `src/config.js` / `src/errors.js` / `src/url.js` | 配置、typed error、作品链接范围校验 |
| `public/` | WebUI 页面、样式、安全 Markdown 渲染器 |
| `test/` | `node:test` 单测/集成测试与合成 fixture（不含真实作品正文） |
| `docs/` | 架构、需求 origin、实施计划、问题沉淀 |
| `AGENTS.md` / `README.md` / `ROADMAP.md` / `CONCEPTS.md` | 根目录四份必备文档 |

## 安全 FAQ

**1. 为什么只接受 `/works/<id>` 链接？**
AO3 的 `robots.txt` 禁止搜索、标签搜索、下载等路径；ToS 也明确限制为商业生成式 AI 取素材或做托管/付费墙应用而抓取。本工具把范围压到最小：只读单篇公开作品，不做搜索、列表翻页、批量、`/downloads/`。见 `src/url.js` 与 `scripts/scrapling_fetch.py` 的双重白名单校验（仅 `archiveofourown.org` / `www.archiveofourown.org` 的 `/works/`）。

**2. 限频是怎么保证的？**
- 最小请求间隔硬下限 6000 ms（`AO3R_MIN_INTERVAL_MS` 只能调大，写成 < 6000 会报配置错误）。
- 单并发：`~/.ao3reader/fetch.lock` 文件锁跨进程串行，锁持有到抓取结束；崩溃残留锁按 PID/时间判定清理。
- 持久化时钟：`state.json` 记录 `lastAttemptAtMs`，重启 CLI/WebUI 也不会绕过间隔；每次尝试在发请求前先落盘占位。
- Scrapling 自带重试在 Python 桥接里显式关闭（`retries=1`，`retry_delay=0`），避免一次限频槽位偷偷发出多次请求。
- 429/403：进入冷却期（默认 15 分钟；429 带 `Retry-After` 时取更长者），后续请求直接快速失败，**不自动重试**。
- 缓存命中完全不经过限频器，不产生网络请求。
- 默认 `auto` 模式 stealthy 抛 `SCRAPLING_FAILED` 降级到 http 前，会重新排队等待一个完整间隔，宁可慢也不连发两次请求。

**3. 数据存在哪？会上传吗？**
正文与元数据只写入本机 `~/.ao3reader`（或 `AO3R_DATA_DIR`）。Scrapling 的 Python 依赖装在项目 `.venv/`（已 gitignore）。没有遥测、没有第三方字体/脚本/CDN。WebUI 默认只监听 `127.0.0.1`，无鉴权，**不要改绑定到公网地址**。缓存是受版权保护的作者作品，不要提交仓库、不要公开分发。

**4. 登录 / restricted 作品怎么办？**
工具不提供登录、不保存账号、不绕过 restricted 限制。Scrapling 每次使用临时空白浏览器 profile（不使用你的 Chrome 登录态），公开作品可读；restricted 作品会返回 `LOGIN_REQUIRED`（退出码 6）。`solve_cloudflare` 只用于通过 Cloudflare 托管挑战（"Shields are up!"），不处理 AO3 账号登录。

**5. 遇到 429 / 403 怎么办？**
等冷却期结束（`ao3r status` 可查看 `cooldownUntil`）。不要删除 `state.json` 绕过冷却，也不要并发启动多个进程抓新作品。若频繁触发，调大 `AO3R_MIN_INTERVAL_MS` 与 `AO3R_COOLDOWN_MS`。若 AO3 返回「The bot servers are currently overloaded / using a VPN」，通常是出口 IP 被站方风控；若返回 Cloudflare 托管挑战（"Shields are up!"），开启 `AO3R_SCRAPLING_SOLVE_CLOUDFLARE=1`（默认已开）并重试；若浏览器通道也失败，可切换网络/关闭代理或等待后再试。

**6. Scrapling 不可用怎么办？**
直接启动 `npm start` / `ao3r serve` 时，服务会先做环境检查并在缺少 Scrapling 时自动运行 `npm run setup`，然后复查；也可手动运行 `npm run setup`（`scripts/setup-scrapling.js`，跨平台）再执行 `node bin/ao3r.js setup` 检查。`ao3r setup` 成功会打印 `scraplingVersion`、解释器路径与浏览器状态；失败返回 `SCRAPLING_UNAVAILABLE`（退出码 7）。若 stealthy 缺少浏览器：安装 Chrome，或运行 Scrapling CLI 的 `install` 下载 bundled Chromium 后设 `AO3R_SCRAPLING_REAL_CHROME=0`（macOS/Linux `.venv/bin/scrapling install`；Windows `.venv\Scripts\scrapling.exe install`）。`--via auto` 在 stealthy 失败（`SCRAPLING_FAILED`）时等待一个完整限频槽位后降级 http；`SCRAPLING_UNAVAILABLE` 不降级（两个通道都依赖 Scrapling）。

**7. WebUI 有哪些本地安全防护？**
只监听回环地址；POST API 要求 `Content-Type: application/json` 且校验 `Origin` 同源；静态文件禁止路径穿越；设置 CSP、`X-Frame-Options: DENY`、`nosniff`；正文由 `public/markdown.js` 先 HTML 转义再生成固定标签，链接只允许 `http(s)://`，不会执行 AO3 页面脚本。

**8. 会违反 AO3 ToS 吗？**
个人低频、缓存自己读过的东西、不外传、不商业化，属于用户自担风险的灰色边缘；AO3 明确保留封禁程序的权利。Scrapling 的浏览器/TLS 伪装用于避免误判，但工具仍强制 6 秒限频、单并发、429/403 冷却且关闭自动重试；不提供批量/搜索/下载/商业化用途，也不应提交到公开分发的爬取工具仓库。若需要批量存档或追更，请使用 AO3 官方订阅/RSS 或 Calibre + FanFicFare。

## 配置项（环境变量）

| 变量 | 默认 | 说明 |
|------|------|------|
| `AO3R_DATA_DIR` | `~/.ao3reader` | 缓存与限频状态目录 |
| `AO3R_FETCH_MODE` | `auto` | `auto` / `stealthy` / `http` |
| `AO3R_MIN_INTERVAL_MS` | `6000` | 最小请求间隔，硬下限 6000 |
| `AO3R_COOLDOWN_MS` | `900000` | 429/403 冷却期（15 分钟） |
| `AO3R_SCRAPLING_PYTHON` | 自动：项目 `.venv/bin/python`（macOS/Linux）或 `.venv\Scripts\python.exe`（Windows），否则 `python3`/`python` | Scrapling 桥接 Python 解释器；也可显式指定路径 |
| `AO3R_AUTO_INSTALL` | `1` | 设为 `0` 时服务启动检查发现问题只提示、不自动安装 |
| `AO3R_SCRAPLING_SCRIPT` | `scripts/scrapling_fetch.py` | 桥接脚本路径 |
| `AO3R_SCRAPLING_TIMEOUT_MS` | `60000` | 单次抓取超时（毫秒，5000–300000） |
| `AO3R_SCRAPLING_HEADLESS` | `1` | StealthyFetcher 是否无头 |
| `AO3R_SCRAPLING_REAL_CHROME` | `1` | 使用系统 Chrome（否则使用 bundled Chromium） |
| `AO3R_SCRAPLING_DISABLE_RESOURCES` | `1` | 浏览器抓取时屏蔽图片/字体/CSS 等资源，减少页面子请求 |
| `AO3R_SCRAPLING_SOLVE_CLOUDFLARE` | `1` | 自动解决 Cloudflare 托管挑战（AO3 "Shields are up!" 页） |
| `AO3R_SCRAPLING_IMPERSONATE` | `chrome` | http 模式使用的 TLS 指纹 |
| `AO3R_SCRAPLING_PROXY` | 空 | 可选代理（HTTP/HTTPS） |
| `AO3R_SCRAPLING_USERAGENT` | 空 | 可选覆盖 User-Agent（不留空时用 Scrapling 生成的浏览器 UA） |
| `AO3R_HOST` / `AO3R_PORT` | `127.0.0.1` / `4173` | WebUI 绑定地址与端口 |
