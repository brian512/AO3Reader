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
| 单篇作品范围校验（仅 `/works/<id>`，拒绝搜索/列表/下载/其他域名） | done | `src/url.js`、`adapters/ao3/page.js` |
| 本地内容缓存（`meta.json` + `content.md`，原子写，命中不发请求） | done | `src/cache.js`、`~/.ao3reader/works/<id>/` |
| 跨进程限频器（文件锁、≥6s 持久化间隔、429/403 冷却、无自动重试） | done | `src/rate-limit.js`、`test/rate-limit.test.js` |
| 抓取编排与 auto 安全降级（opencli → 重新排队 → HTTP） | done | `src/service.js`、`test/service.test.js` |
| 两个抓取通道：opencli 浏览器通道（browser surface `open/eval/close`）+ HTTP/2 直连备选 | done | `src/fetchers.js`、`adapters/ao3/page.js`；`opencli validate ao3` PASS；opencli 通道已实机抓取作品 85531666 成功（`fetchedVia: opencli`）；HTTP/2 已验证可快速识别 429 |
| AO3 解析器（元数据、全部章节、HTML→Markdown、错误页识别、单章 `userstuff` 回退） | done | `src/parser.js`、`test/parser.test.js`；已用真实页面（临时）校验多章与单章结构 |
| CLI `ao3r`（read/list/show/cat/status/serve/setup，JSON 契约 + 退出码） | done | `bin/ao3r.js`、`src/cli.js`、`test/cli.test.js` |
| 本地 WebUI（书架、阅读器、缓存/刷新、复制/下载 Markdown、限频状态） | done | `src/server.js`、`public/`、`test/server.test.js`；已 headless 截图核对 |
| 测试套件（32 项，`node --test`） | done | `test/*.test.js`、`test/fixtures/work.html`（合成） |
| 文档规范（四份根文档 + ARCHITECTURE + brainstorm/plan/solution） | done | `AGENTS.md`、`README.md`、`ROADMAP.md`、`CONCEPTS.md`、`docs/` |

## 当前状态

本地可用：CLI 与 WebUI 通过 32 项自动化测试；opencli 浏览器通道已实机抓取作品 85531666 并保存（`--via opencli`，未降级）；HTTP 通道已改为 HTTP/2 并能正确识别 429 进入冷却。注意当前出口 IP 直连 AO3 会被 Cloudflare 返回 429（提示 bot servers overloaded / VPN），此时 opencli 浏览器通道仍可正常读取；两者都受限时遵循冷却等待或切换网络。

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

### 不做（范围边界，deferred）

- 搜索、标签列表翻页、批量/队列、`/downloads/`、登录/账号管理、绕过 restricted、公开分发缓存或抓取程序：明确不做。范围调整需先更新 `docs/brainstorms/2026-12-31-ao3-reader-requirements.md` 并评审合规风险。

## Open Questions

1. opencli 浏览器通道复用用户已登录的 Chrome 会话时，是否要在 `--via opencli` 下硬性拒绝 restricted 作品（目前由 AO3 页面内容自然决定：能看到就解析，看不到返回 `LOGIN_REQUIRED`）？
2. 是否需要保留原始 HTML（P2-02）以及保留策略/清理命令？
3. 限频参数（最小间隔、冷却期）是否需要在 WebUI 暴露只读展示或设置？目前只通过 env 配置。
4. 是否需要把 CLI 通过 `npm link` 暴露为全局 `ao3r` 命令并在 README 默认使用？目前文档使用 `node bin/ao3r.js`。
5. OpenCLI 升级到 2.x 后 adapter surface 是否可在 AO3 正常导航？若修复，评估从 `opencli browser` 三次子命令切回单命令 `opencli ao3 page`（当前 1.8.7 实测 adapter surface 报 `Navigation rejected.`）。

## 文档索引

| 用途 | 路径 |
|------|------|
| Agent 说明 | [`AGENTS.md`](./AGENTS.md) |
| 人类产品说明 | [`README.md`](./README.md) |
| 域词汇表 | [`CONCEPTS.md`](./CONCEPTS.md) |
| 架构导航 | [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) |
| 需求 origin | [`docs/brainstorms/2026-12-31-ao3-reader-requirements.md`](./docs/brainstorms/2026-12-31-ao3-reader-requirements.md) |
| 实施计划 | [`docs/plans/2026-12-31-01-feature-ao3-reader-plan.md`](./docs/plans/2026-12-31-01-feature-ao3-reader-plan.md) |
| 问题沉淀：opencli 桥接不可用降级 | [`docs/solutions/integration-issues/opencli-browser-bridge-fallback.md`](./docs/solutions/integration-issues/opencli-browser-bridge-fallback.md) |
| 问题沉淀：adapter surface 导航被拒 | [`docs/solutions/integration-issues/opencli-browser-surface-navigation.md`](./docs/solutions/integration-issues/opencli-browser-surface-navigation.md) |
| 问题沉淀：HTTP/1.1 挂起与 HTTP/2 429 | [`docs/solutions/integration-issues/ao3-http2-429-tarpit.md`](./docs/solutions/integration-issues/ao3-http2-429-tarpit.md) |
| 问题沉淀：单章作品正文解析 | [`docs/solutions/parsing/single-chapter-work-body.md`](./docs/solutions/parsing/single-chapter-work-body.md) |
