---
date: 2026-12-31
topic: ao3-reader-requirements
canonical: true
audience: ai-agent + maintainer
---
# AO3Reader 需求 origin（2026-12-31）

## 背景与目标

用户希望：仅个人使用、接受超低频访问限制，把 AO3 作品正文缓存到本地，并能通过 WebUI 人机交互、通过 CLI 给 agent 调用；同时要求做好限频，并按团队 Vibe Coding 项目文档规范补齐文档。

需求源自上一轮评估会话（Orca session `b0dcaecc-f682-49f3-a965-1bd5e7503432`，2026-12-31）的结论：评估「基于 Agent-Reach 扩展 AO3」「单独写工具」「使用 opencli 制作工具」三条路径，结论是**缓存层必须自己写，抓取通道选 opencli，Agent-Reach 最不划算**。

## 已核对约束（2026-12-31，来自上一轮评估）

- AO3 `robots.txt`：对 `*` 禁止 `/works?`、`/works/search?`、`/tags/search?`、`/bookmarks/search?`、`/people/search?`、`/autocomplete/`、`/downloads/`、`/external_works/`；对 `GPTBot`、`ChatGPT-User`、`CCBot` 直接 `Disallow: /`。作品页 `/works/<id>` 未被禁。
- AO3 ToS FAQ：禁止为「获取商业生成式 AI 素材」或「做托管/付费墙 AO3 内容的应用」而抓取；站方保留用 robots.txt 限制、要求停止、封禁特定程序的权利。
- 站方限流：otwarchive 配置为每 IP 300 次 / 300 秒；2025-10 起增加 Cloudflare 反批量抓取，社区实测约 5.5–6 秒一次才跑得住；连续请求几次即可能 429「systems think you may be a robot」。
- 没有官方 API；公开作品页 HTML 可解析；restricted 作品游客不可见；成人内容可用 `?view_adult=true` 跳过确认页（社区普遍做法）。
- `opencli web read --url ... --stdout true` 实测可拿到整页 Markdown（约 19 秒，带导航噪声）；opencli 的 `OPENCLI_CACHE_DIR` 只存抓包/浏览器状态，不是内容缓存。
- opencli 走真实 Chrome 指纹（浏览器桥接），反爬稳定性优于裸 HTTP；裸 HTTP 需诚实 UA + ≥6 秒间隔 + 429 直接退避不重试。

## 方案对比与决策

| 方案 | 结论 | 原因 |
|------|------|------|
| 扩展 Agent-Reach 渠道 | 否决 | 无内容缓存层；渠道硬编码注册、本机 uv tool 安装需 fork + 源码安装且会被 update 覆盖；纯 HTTP 易 429；把 AO3 抓取塞进公开分发的 AI 抓取工具正是站方点名封禁的类型 |
| 单独写工具（纯 HTTP） | 仅作备选通道 | 起步简单、可控、可缓存；但纯 HTTP 反爬稳定性差，需要严格自律限速 |
| opencli 适配器 | 采用为主抓取通道 | 复用真实 Chrome 会话与扩展；仓库自带私有适配器 `ao3 page` 返回原始 HTML，本地解析得到干净结构化字段（比 `web read` 整页 Markdown 更精确） |
| 内容缓存层 | 自写 | 三种方案都没有现成内容缓存；缓存命中后不再请求，天然满足超低频 |

最终决策：
1. 自写本地缓存（`meta.json` + `content.md`），缓存命中不发请求。
2. 主通道：opencli 浏览器桥接取原始 HTML；备选：直连 HTTP（诚实 UA、≥6 秒、429 退避不重试）。
3. 不做 Agent-Reach 扩展，不提交上游，不公开分发抓取程序。
4. 限频做成硬约束：最小 6 秒（不可调低）、单并发跨进程锁、429/403 冷却 15 分钟且不自动重试、opencli 降级也重新排队等待完整槽位。
5. 同时提供 WebUI（供人交互）与 CLI（供 agent 调用，JSON 默认 + typed error + 稳定退出码）。
6. 按 Vibe Coding 文档规范建立四份根文档 + `docs/`（ARCHITECTURE、brainstorms、plans、solutions）。

实施后修订（2026-12-31）：
- 初版抓取曾评估并采用 OpenCLI 浏览器桥接（`opencli browser`）与 Node HTTP/2 直连，解决了 adapter surface `Navigation rejected.` 与 HTTP/1.1 挂起超时问题；解析器补充单章作品 `#chapters > div.userstuff` 回退。
- **再次按用户要求改为 Scrapling 实现抓取**：移除 OpenCLI 适配器与 Node HTTP/2 通道，改为 Python 桥接 `scripts/scrapling_fetch.py` 调用 Scrapling 0.5.4（项目 `.venv`）。主通道 `stealthy` = `StealthyFetcher.fetch`（真实 Chrome + `solve_cloudflare=True`，解决 AO3 的 Cloudflare 托管挑战 "Shields are up!" 403 / `cf_chl_opt`）；备选 `http` = `Fetcher.get`（curl_cffi TLS 伪装，挑战下返回 403）。Scrapling 自带 `retries` 在桥接中固定为 1，限频仍由 AO3Reader RateLimiter 唯一控制。详见 `docs/solutions/integration-issues/scrapling-ao3-fetch.md` 与 `docs/ARCHITECTURE.md`。
- **服务启动环境检查 + 自动安装 + macOS/Windows 兼容**：`ao3r serve` 启动前检查 Node/Python/Scrapling/浏览器，缺 Scrapling 时自动运行跨平台 Node 安装器 `scripts/setup-scrapling.js`（Windows `.venv\Scripts\python.exe` / `py -3`，macOS/Linux `.venv/bin/python` / `python3`），失败或缺浏览器时打印修复建议（`AO3R_AUTO_INSTALL=0` 可关闭自动安装）；WebUI 仍启动，缓存可读。
- **支持连载/系列/分页与书架聚合**（用户追加需求）：范围从仅 `/works/<id>` 扩展到同时支持 `/series/<id>`。系列页支持分页（`.pagination`/`next` 或 `?page=N`）；按系列 DOM 顺序取全部作品，逐请求过 6 秒限频槽位（无并发）同步；WebUI 书架将系列聚合成系列分组与聚合阅读页；导出时按系列顺序合并为一个完整 TXT/MD。仍不做站内搜索、标签列表、书签、下载接口或登录；单作品多章节连载通过 `view_full_work=true` 一次取全部章节。

## 范围边界（非目标）

- 只接受 `/works/<id>` 单篇作品链接（含 `/chapters/<cid>` 归一到同一作品；`?view_full_work=true&view_adult=true` 抓全文）与 `/series/<id>` 系列链接（含系列页自身分页）。
- 不做站内搜索、标签/作品列表翻页（系列页除外）、批量/队列抓取、`/downloads/`、EPUB 导出、订阅轮询。
- 不替用户登录、不保存账号、不绕过 restricted；restricted 返回 `LOGIN_REQUIRED`。
- 不公开分发缓存内容或抓取程序；缓存默认在 `~/.ao3reader`，不出仓库。

## 风险与开放问题

- AO3 页面结构改版 → 解析器选择器需要更新（`src/parser.js`，合成 fixture 可快速回归）。
- Scrapling 升级可能改变 `StealthyFetcher`/`Fetcher` 参数或 Cloudflare 求解行为 → `scripts/scrapling_fetch.py` 隔离所有 Scrapling 调用，`ao3r setup` 做运行时检查；升级后需重跑 `node --test` 与一次低频实机验证。
- 站方保留封禁权 → 用户自担风险；缓存别外传，保持低频；Scrapling 伪装仅用于减少误判，限频/冷却/关闭重试仍是硬约束。
- Scrapling 默认使用临时空白浏览器 profile（不复用用户 Chrome 登录态）→ 不会看到 restricted 作品；持久 profile 复用 Cloudflare clearance 作为 ROADMAP P2-05 评估。
- AO3 的 Cloudflare 托管挑战会返回 403（"Shields are up!"）→ 默认 `solve_cloudflare=true` 求解约 18 秒；`http` 通道无法通过挑战。
- 原始 HTML 是否缓存（便于离线重解析）→ ROADMAP P2-02 deferred。
