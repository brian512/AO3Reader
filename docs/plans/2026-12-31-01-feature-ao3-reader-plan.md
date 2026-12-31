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
4. **抓取层**：opencli 私有适配器 `adapters/ao3/page.js` + `OpencliFetcher` + `HttpFetcher` + 错误分类。
5. **编排层**：缓存命中短路、锁内二次检查、auto 安全降级（重新排队等一个槽位）、outcome 记录。
6. **CLI**：`read/list/show/cat/status/serve/setup`，TTY 友好 + 非 TTY JSON 默认 + 稳定退出码。
7. **WebUI/API**：本地上环服务、静态页、JSON API、CSRF/CSP、安全 Markdown 渲染、书架/阅读器/限频状态。
8. **测试与实测**：`node:test` 单测/集成测试、`opencli validate ao3`、一次真实低频 HTTP 抓取、headless Chrome 截图核对 UI。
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
- [x] 测试：11 个测试文件共 32 项，全部通过（`node --test`，当前机器 Node v24.18.1）。
- [x] `npm run setup` 安装适配器到 `~/.opencli/clis/ao3/page.js`；`opencli validate ao3` → PASS（1 command，0 errors / 0 warnings）。
- [x] 真实低频验证：`AO3R_DATA_DIR=/tmp/ao3r-live node bin/ao3r.js read 62407186 --via http --format json` 成功（元数据 9 章 / 9965 words / 19384 字符正文），重复读取命中缓存不发请求；`status` 显示限频等待。
- [x] UI 验证：本地 serve + headless Chrome 截图核对书架/阅读器/表格/状态胶囊，随后清理临时目录与截图。
- [x] 文档规范：`AGENTS.md`、`README.md`、`ROADMAP.md`、`CONCEPTS.md`、`CLAUDE.md` 指针、`docs/ARCHITECTURE.md`、brainstorm/plan/solution。

## 验证命令与结果

| 检查 | 命令 | 结果 |
|------|------|------|
| 单元/集成测试 | `node --test` | 32 pass / 0 fail |
| 适配器校验 | `opencli validate ao3` | PASS |
| 适配器安装幂等 | `node scripts/install-adapter.js` 两次 | 第一次 changed，第二次 up to date |
| opencli 桥接不可用分类 | `createOpencliFetcher` 真实调用 | `OPENCLI_UNAVAILABLE` (exit 7)，消息 "OpenCLI browser bridge is not connected" |
| 真实 HTTP 抓取 | `ao3r read 62407186 --via http --format json` | 成功保存 `meta.json` + `content.md` |
| 缓存命中 | 再次 `ao3r read 62407186` | `fromCache:true`、`fetchedVia:"cache"`，无请求 |
| WebUI 渲染 | headless Chrome 截图 | 书架、阅读器、表格、限频状态正常 |

## 后续修复（2026-12-31，同日）

- 修复 opencli 适配器默认 COOKIE+domain 预导航导致额外请求首页触发 429（`navigateBefore:false` + `test/adapter.test.js`）。
- opencli 1.8.7 adapter surface 在 AO3 导航报 `Navigation rejected.`：`OpencliFetcher` 改用 `opencli browser <session> open/eval/close`（browser surface），真实抓取 85531666 成功并缓存；详见 `docs/solutions/integration-issues/opencli-browser-surface-navigation.md`。
- 直连 HTTP 通道从 Node `fetch`（HTTP/1.1，被风控 IP 挂起 30s 超时）改为 `node:http2`，约 1s 识别 429 并进入冷却；详见 `docs/solutions/integration-issues/ao3-http2-429-tarpit.md`。
- 解析器补充单章作品回退：`#chapters > div.userstuff`（无 `chapter-N` 与 `module`）；真实单章 85531666 解析成功；详见 `docs/solutions/parsing/single-chapter-work-body.md`。
- 降级时在服务端 stderr 打印 opencli 失败原因；测试增至 32 项并全部通过。

## 遗留

- 当前出口 IP 直连 AO3 被 Cloudflare 429 风控（提示 bot servers overloaded / VPN）；opencli 浏览器通道可用。建议用户保持低频或用浏览器通道；HTTP 冷却余量见 `ao3r status`。
- 其他 deferred 能力（P2-02 原始 HTML 缓存、P2-03 WebUI 删除、P2-04 章节级 notes）与 Open Questions 见 `ROADMAP.md`。
