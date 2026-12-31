---
title: OpenCLI 浏览器桥接不可用时的安全降级
date: 2026-12-31
category: integration-issues
module: src/fetchers.js, src/service.js, src/rate-limit.js
problem_type: integration-failure
symptoms:
  - opencli ao3 page 报 Browser Bridge extension not connected / daemon error
  - 若立即改走 HTTP 直连，可能在数秒内对 AO3 连发两次请求
  - 若把桥接失败误判为 AO3 429，会错误触发 15 分钟冷却锁死工具
tags:
  - opencli
  - browser-bridge
  - rate-limiting
  - fallback
  - error-classification
---
# OpenCLI 浏览器桥接不可用时的安全降级

## Context

AO3Reader 优先使用 opencli 浏览器桥接抓取（反爬稳定性更好），备选直连 HTTP。开发/验证时本机 `opencli doctor` 显示 daemon 运行但 Chrome 扩展未连接：

- `opencli doctor` → `[MISSING] Extension: not connected` / `[FAIL] Connectivity`
- 真实调用 `opencli ao3 page <url> -f json` → 子进程非零退出，stderr 含 `Browser Bridge` / `not connected`

## Problem / Symptoms

需要同时满足三件事：

1. opencli 不可用时工具仍能用（降级到 HTTP），不能直接失败。
2. 不能因为降级而对 AO3 连发请求：opencli 尝试即便没到达 AO3，也必须按一次请求槽位处理，HTTP 重试前重新等待完整的最小间隔。
3. 桥接失败不能被误判成 AO3 限流/封禁（否则进入冷却期，工具 15 分钟不可用）。

## What Didn't Work

- **把任意 opencli 失败都当作 AO3 429**：错误锁死工具；桥接错误和 AO3 响应是两类问题。
- **在 catch 里直接 fallback 到 HTTP**：跳过限频槽位，可能在几秒内产生两次网络尝试，违背「≥6 秒、单并发」的自律约束。
- **在 `detectHtmlBlock` 里见到 challenge 关键词就判 `PLATFORM_BLOCKED`**：正常 AO3 作品正文可能恰好包含这些短语；必须仅在页面不是 `#workskin` 作品页时才判定。
- **在 `textOf` 里取文档 `<title>`**：`textOf` 跳过 `skip` 标签（含 `<title>`），回退标题需要 `rawTextOf`。
- **opencli 适配器省略 `navigateBefore: false`**：OpenCLI 对 `Strategy.COOKIE` + `domain` 会自动先预导航到 `https://archiveofourown.org`，每次抓取先多发一次 AO3 首页请求（不经限频器计数），再走 `func` 的作品页请求；连上后续 HTTP 降级很容易触发 429。现象：首次在 WebUI 抓取即 429，`state.json` 显示 `lastVia: "http"`（说明 opencli 阶段先失败/被风控，随后 HTTP 也 429）。修复：适配器声明 `navigateBefore: false`，只由 `func` 内 `page.goto(targetUrl)` 发起唯一一次导航；并在 `fetchers.js` 补充 `Retry later` / `Just a moment...` / `Enable JavaScript and cookies` 分类、在 `service.js` 降级前向 stderr 打印 opencli 失败原因便于排查。

## Solution

**错误分类（`src/fetchers.js` `classifyOpencliError`）**：

- `ENOENT` / stderr 含 `not connected|browser bridge|extension|daemon|no browser|browser session|failed to connect|connect timeout|timed out|econnrefused` → `OPENCLI_UNAVAILABLE`（退出码 7）。
- 含 `too many requests|rate limit|429|robot` → `RATE_LIMITED`（3）。
- 含 `forbidden|403|cloudflare|challenge|access denied` → `PLATFORM_BLOCKED`（4）。
- 超时或其他 → `OPENCLI_FAILED`（1）。

**编排层（`src/service.js`）**：

- `FALLBACKABLE = new Set(['OPENCLI_UNAVAILABLE', 'OPENCLI_FAILED'])`。
- `auto` 模式且还有后续通道时，才允许从 opencli 降级；降级循环回到 `await limiter.waitForSlot({via: nextChannel})`，**重新等待一个完整 `minIntervalMs`**（unit test 断言 `sleeps = [6000]`）。
- `RATE_LIMITED` / `PLATFORM_BLOCKED` 调用 `recordOutcome({outcome:'rate_limited'|'blocked'})` 写冷却并立即抛出，绝不降级重试；`LOGIN_REQUIRED` / `NOT_FOUND` / `PARSE_ERROR` 也不降级。
- opencli 适配器未安装时（`available()` 检查 `~/.opencli/clis/ao3/page.js` 不存在）`auto` 直接走 HTTP，不浪费槽位。

**限频状态（`src/rate-limit.js`）**：

- `waitForSlot` 在发请求前写 `lastAttemptAtMs`；即便 opencli 在到达 AO3 前失败，下一次 HTTP 也必须等够间隔。
- `recordOutcome` 冷却时间取 `max(旧 cooldownUntilMs, now + max(cooldownMs, retryAfterMs))`，较短的二次错误不会缩短已有冷却。

**页面级误判防护（`src/fetchers.js` `detectHtmlBlock`）**：若 HTML 含 `id="workskin"` 则跳过英文短语的 block 检测，避免作品正文中的 "Too Many Requests" / "Just a moment..." 被误判；无 workskin 时才判定。

**验证**：

- 单测：`test/service.test.js`（auto 降级等待 6000ms、冷却不降级、解析错误不降级）、`test/fetchers.test.js`（桥接/429/403 分类、正常作品页不误判）。
- 真实环境：`createOpencliFetcher` 真实调用分类为 `OPENCLI_UNAVAILABLE`（exit 7），随后可用 `--via http` 或 auto 降级正常抓取（HTTP 通道已做一次真实抓取验证）。

## Prevention

- 任何新增抓取通道或错误类型都要先定义「是否可降级」，并保证降级前重新经过 `waitForSlot`。
- 私有 opencli 适配器自己 `page.goto` 时必须显式 `navigateBefore: false`，并保留 `test/adapter.test.js` 的静态断言；每次真实抓取只能有 1 次作品页导航（浏览器加载页面静态资源除外）。
- 错误分类改动必须补 `test/fetchers.test.js` 的对应断言；不要把未知错误默认当作限流。
- 想强制直连时使用 `--via http` / `AO3R_FETCH_MODE=http`，不要为了省 6 秒绕过限频状态。
- OpenCLI 升级或浏览器桥接状态变化后做一次 `--via opencli` 实机复验（见 `ROADMAP.md` Open Questions）。
- 后续实测发现 adapter surface 在 AO3 上报 `Navigation rejected.` 且 HTTP/1.1 会被挂起，见 `opencli-browser-surface-navigation.md` 与 `ao3-http2-429-tarpit.md`。
