---
date: 2026-12-31
branch: main
canonical: true
audience: ai-agent
---
# AO3Reader — ROADMAP

## 阅读说明（给 AI）

- **本文件是唯一进度真源。** 开工前先读本文 + [`AGENTS.md`](./AGENTS.md) + [`CONCEPTS.md`](./CONCEPTS.md)。
- **状态词：** done · in_progress · blocked · todo · deferred
- 详细实现导航见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)；需求 origin 见 [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md)。

## 已交付（done）

| 能力 | 状态 | 关键位置 / 说明 |
|------|------|----------------|
| 单篇作品范围校验（仅 `/works/<id>`，拒绝搜索/列表/下载/其他域名） | done | `src/url.js`、`scripts/scrapling_fetch.py` 双重校验 |
| 本地内容缓存（`meta.json` + `content.md`，原子写，命中不发请求） | done | `src/cache.js`、`~/.ao3reader/works/<id>/` |
| 跨进程限频器（文件锁、≥6s 持久化间隔、429/403 冷却、无自动重试） | done | `src/rate-limit.js`、`test/rate-limit.test.js` |
| 抓取编排与 auto 安全降级（stealthy → 重新排队 → http） | done | `src/service.js`、`test/service.test.js` |
| Scrapling 抓取集成（Python 桥接 + stealthy/http 两模式） | done | `src/fetchers.js`、`scripts/scrapling_fetch.py`、`scripts/setup-scrapling.js`；Scrapling 0.5.4 安装在 `.venv`；`retries=1` 硬关闭；stealthy + `solve_cloudflare=true` 已实机抓取作品 85531666 成功（约 18.6s，`fetchedVia: stealthy`） |
| 启动环境检查与自动安装（Node/Python/Scrapling/浏览器）+ macOS/Windows 兼容 | done | `src/environment.js`、`scripts/setup-scrapling.js`、`scripts/scrapling_fetch.py` 平台探测；`server` 启动前检查、缺失自动安装并复查、失败给指引仍启动 WebUI；`AO3R_AUTO_INSTALL=0` 可关闭自动安装 |
| AO3 解析器（元数据、全部章节、HTML→Markdown、错误页识别、单章 `userstuff` 回退） | done | `src/parser.js`、`test/parser.test.js`；已用真实页面（临时）校验多章与单章结构 |
| CLI `ao3r`（read/list/show/cat/status/serve/setup，JSON 契约 + 退出码） | done | `bin/ao3r.js`、`src/cli.js`、`test/cli.test.js`；`setup` 检查 Scrapling 运行时 |
| 本地 WebUI（书架、阅读器、系列/分篇折叠展开、一键回顶部、缓存/刷新、复制/下载 Markdown、下载完整 TXT、限频状态） | done | `src/server.js`、`public/`、`test/server.test.js`；已 headless 截图与交互核对 |
| 完整 TXT 导出（WebUI 下载 .txt + CLI `export`，元数据头/简介/注释/全章节，Windows 安全文件名） | done | `src/exporter.js`、`src/cli.js`、`src/server.js`、`test/exporter.test.js` |
| 连载/系列/分页与书架聚合（`/series/<id>` 分页解析、按顺序逐篇限频同步、`series/<id>/meta.json`、WebUI 系列分组+聚合阅读、CLI/WebUI 按顺序合并导出 TXT/MD） | done | `src/url.js`、`src/parser.js` `parseSeriesHtml`、`src/cache.js`、`src/service.js` `ensureSeries`/`ensureTarget`、`src/exporter.js` `exportSeries`、`public/`、`test/fixtures/series.html` |
| 测试套件（57 项，`node --test`） | done | `test/*.test.js`、`test/fixtures/work.html` / `series.html`（合成） |
| 文档规范（四份根文档 + ARCHITECTURE + brainstorm/plan/solution） | done | `AGENTS.md`、`README.md`、`ROADMAP.md`、`CONCEPTS.md`、`docs/` |

## 当前状态

本地可用：Node CLI/WebUI + Python Scrapling 0.5.4（`.venv`）通过 57 项自动化测试；支持 WebUI「下载 .txt」与 CLI `export` 导出完整 TXT；支持 `/series/<id>` 系列分页解析与按顺序逐篇限频同步、书架聚合与系列合并导出；Scrapling `StealthyFetcher` + `solve_cloudflare=true` 已实机抓取作品 85531666 并解析成功（`--via stealthy`，未降级）。AO3 当前对出口 IP 返回 Cloudflare 托管挑战（403 "Shields are up!" / `cf_chl_opt`）；stealthy 通道可自动求解通过，Scrapling `http` 通道在挑战下返回 403 并进入冷却。OpenCLI 集成已移除。服务启动前自动做环境检查（Node/Python/Scrapling/Chrome），缺少 Scrapling 时自动运行跨平台安装器（macOS/Windows/Linux 兼容）。

## 待办

### P2-02 缓存原始 HTML 以便离线重解析（deferred）

- 目标：可选保存 `source.html`（受开关控制）以应对 AO3 改版后的离线重解析；注意隐私/体积与不提交仓库。
- 关键文件：`src/cache.js`、`src/service.js`、`docs/ARCHITECTURE.md`
- 说明：当前仅保存 `meta.json` + `content.md`；解析器修改后无法重解析旧缓存。

### P2-03 WebUI 删除本地作品 / 清空书架（deferred）

- 目标：提供显式确认的本地缓存删除入口（不影响限频状态）。
- 关键文件：`src/server.js`、`public/app.js`、`src/cache.js`

### P2-04 解析器章节级注释/摘要展示（deferred）

- 目标：在保留现有正文口径的前提下，考虑展示或存储章节级 notes/summary；当前只保存作品级 summary/notes 与 work endnotes。
- 关键文件：`src/parser.js`、`public/app.js`

### P2-05 Scrapling 持久化会话 / Cloudflare clearance 复用（todo）

- 目标：评估用 `StealthySession` + 持久 `user_data_dir`（如 `~/.ao3reader/scrapling-profile`）复用 Cloudflare clearance cookies，降低每次 ~18s 的挑战求解耗时；需评估额外 profile 文件、并发锁与隐私影响，并保持 `retries=1`。
- 关键文件：`scripts/scrapling_fetch.py`、`src/config.js`、`docs/ARCHITECTURE.md`

### 不做（范围边界，deferred）

- 搜索、标签列表翻页、批量/队列、`/downloads/`、登录/账号管理、绕过 restricted、公开分发缓存或抓取程序：明确不做。范围调整需先更新 `docs/brainstorms/2026-12-31-ao3-reader-requirements.md` 并评审合规风险。

## Open Questions

1. Scrapling 使用临时空白浏览器 profile，不复用用户 Chrome 登录态；是否需要支持显式只读的持久 profile（见 P2-05）？
2. 是否需要保留原始 HTML（P2-02）以及保留策略/清理命令？
3. 限频参数（最小间隔、冷却期）是否需要在 WebUI 暴露只读展示或设置？目前只通过 env 配置。
4. 是否需要把 CLI 通过 `npm link` 暴露为全局 `ao3r` 命令并在 README 默认使用？目前文档使用 `node bin/ao3r.js`。
5. `http` 通道（Scrapling Fetcher）在 Cloudflare 挑战下不可用，仅作为 stealthy 失败时的备选；是否保留或简化为单 stealthy 通道？

## 文档索引

| 用途 | 路径 |
|------|------|
| Agent 说明 | [`AGENTS.md`](./AGENTS.md) |
| 人类产品说明 | [`README.md`](./README.md) |
| 域词汇表 | [`CONCEPTS.md`](./CONCEPTS.md) |
| 架构导航 | [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) |
| 需求 origin | [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md) |
| 实施计划 | [`docs/plans/2026-12-31-01-feature-ao3-reader-plan.md`](./docs/plans/2026-12-31-01-feature-ao3-reader-plan.md) |
| 问题沉淀：Scrapling 抓取集成与 Cloudflare 挑战 | [`docs/solutions/integration-issues/scrapling-ao3-fetch.md`](./docs/solutions/integration-issues/scrapling-ao3-fetch.md) |
| 问题沉淀：单章作品正文解析 | [`docs/solutions/parsing/single-chapter-work-body.md`](./docs/solutions/parsing/single-chapter-work-body.md) |
| 问题沉淀：AO3 系列页与分页 | [`docs/solutions/parsing/ao3-series-pages.md`](./docs/solutions/parsing/ao3-series-pages.md) |
