---
title: OpenCLI adapter surface 导航 AO3 被拒，改用 browser surface
date: 2026-12-31
category: integration-issues
module: src/fetchers.js, adapters/ao3/page.js
problem_type: integration-failure
symptoms:
  - opencli ao3 page / opencli web read 在 AO3 作品页立即失败 Navigation rejected.
  - opencli browser <session> open 同一 URL 成功并加载真实作品页
  - 降级 HTTP 后在风控 IP 上超时或 429
tags:
  - opencli
  - browser-surface
  - adapter-surface
  - navigation
---
# OpenCLI adapter surface 导航 AO3 被拒，改用 browser surface

## Context

AO3 直连 HTTP 在部分网络（VPN/风控 IP）上会被 Cloudflare 限流；但 OpenCLI 的真实 Chrome 浏览器会话仍能正常打开 AO3 作品页（实测标题与正文完整加载）。原设计用私有适配器 `opencli ao3 page` 作为主通道。

## Problem / Symptoms

- `opencli ao3 page '<work-url>' -f json` 约 0.5s 返回 `COMMAND_EXEC: Navigation to AO3 failed: Navigation rejected.`
- 内置 `opencli web read --url '<work-url>'` 同样返回 `Navigation rejected.`（排除我们适配器个案）
- 同一时刻 `opencli browser testnav open https://example.com` 成功；但 adapter surface 的 `opencli web read --url https://example.com` 成功 → 并非 adapter surface 全局坏掉，而是它在 AO3 上被拒
- `opencli browser <session> open '<work-url>'` 成功；`eval document.title` 返回真实作品标题 → browser surface 正常

## What Didn't Work

- 在适配器里加 `--window foreground`：仍 `Navigation rejected.`
- 检查 `navigateBefore`/URL 规范化：已 `navigateBefore: false`，URL 与 browser open 完全一致
- 升级 opencli/extension 未验证：当前环境 opencli 1.8.7 + extension 1.0.23；先以最小改动实现可用路径

## Solution

`src/fetchers.js` 的 `createOpencliFetcher` 不再调用 `opencli ao3 page`，改为驱动 browser surface 的公开子命令：

1. `opencli browser ao3r-<uuid8> open <canonicalUrl> --window background`
2. `opencli browser ao3r-<uuid8> eval "(() => { const root = document.documentElement; return { url: location.href, title: document.title, html: root ? root.outerHTML : '' }; })()"`
3. `finally` 中 `opencli browser ao3r-<uuid8> close`（若 open 失败则不 close，避免桥接不可用时再等一个连接超时）

`parseBrowserEvalResult(stdout)` 解析 eval 输出的 JSON 对象（容错前置提示行），返回 `{url,title,html}`；后续仍由 `src/parser.js` 统一解析。每次调用生成唯一 `ao3r-*` session，确保不会与用户手动 browser session 冲突。私有适配器 `adapters/ao3/page.js` 保留并继续由 `npm run setup` 安装（`available()` 的配置标记 + 手动 `opencli ao3 page` 可用），`test/adapter.test.js` 保留 `navigateBefore:false` 防回归。

验证：`node bin/ao3r.js read 85531666 --via opencli --format json` 成功（`fetchedVia: "opencli"`, `fallback: false`），并将作品保存到本地缓存。

## Prevention

- 任何抓取通道改动先分别用 `opencli browser open`（browser surface）与 `opencli web read`（adapter surface）定位是哪一层失败，不要盲改适配器选择器。
- `OpencliFetcher` 必须保证 session 清理（`opened` 后无论如何 close）；单测覆盖 open/eval 失败路径。
- OpenCLI 升级后（目标 2.x）重新评估是否可切回单命令 `opencli ao3 page`（见 ROADMAP Open Questions）；切回前保留静态防回归测试与 live 验证步骤。
