---
title: Node fetch（HTTP/1.1）被 AO3 挂起超时，HTTP 通道改用 HTTP/2 识别 429
date: 2026-12-31
category: integration-issues
module: src/fetchers.js
problem_type: integration-failure
symptoms:
  - Direct AO3 fetch timed out after 30000 ms（FETCH_FAILED）
  - 同一 URL 用 curl 约 1 秒拿到 HTTP 429 text/plain「The bot servers are currently overloaded... VPN...」
  - state.json 记录 lastOutcome=error / lastErrorCode=FETCH_FAILED，未进入冷却
tags:
  - http2
  - cloudflare
  - rate-limit
  - timeout
---
# Node fetch（HTTP/1.1）被 AO3 挂起超时，HTTP 通道改用 HTTP/2 识别 429

## Context

用户首次抓取触发 429 后，修复 opencli 预导航问题再次尝试，opencli adapter surface 仍报 `Navigation rejected.`（见另一篇 solution），服务按设计等待 6s 后降级 HTTP。结果 HTTP 通道挂起 30 秒报 `[FETCH_FAILED] Direct AO3 fetch timed out after 30000 ms`，用户只看到超时，且没有进入 429 冷却。

## Problem / Symptoms

在同一时间点（出口 IP 已被 AO3/Cloudflare 风控）对比：

| 客户端 | 协议 | 结果 |
|--------|------|------|
| `curl`（默认） | HTTP/2 | 0.93s 返回 429，body 221 bytes，提示 bot servers overloaded / VPN |
| Node `fetch`（undici） | HTTP/1.1 | 20s 超时 / 30s 超时（`FETCH_FAILED`） |
| Node `node:http2` 最小请求 | HTTP/2 | 1.1s 收到 `:status 429`，body 221 bytes |
| Chrome（opencli browser） | 浏览器 HTTP/2 | 正常加载真实作品页 |

Node `fetch` 在 HTTP/1.1 上被挂起/不返回响应头，导致无法识别 429，冷却逻辑不触发，用户可能立即重试继续触发站方风控。

## What Didn't Work

- 单纯调大 `AO3R_HTTP_TIMEOUT_MS`：只会等更久，仍拿不到 429。
- 把超时直接当 429：会误伤普通网络故障，且不解决慢响应占用。
- 反复重试：违反限频原则，也治不了 IP 风控。

## Solution

`src/fetchers.js` 新增 `http2Request(url, {headers, timeoutMs, maxRedirects, maxBytes})`：

- 使用 `node:http2` 的 `http2.connect(origin)`，发送 `:method GET`、`:path`、小写请求头（`user-agent`/`accept`/`accept-language`）。
- 收集 `response`、`data`（超 `maxBytes` 32MB 中止）、`end`；超时 `ETIMEDOUT`；跟随 301/302/303/307/308 重定向最多 5 次；返回 `{status, headers, body, finalUrl}`。
- `createHttpFetcher` 默认使用 `http2Request`（测试可注入 `requestImpl`）；`headerValue` 兼容 `Headers.get`、Map、普通对象/数组；status 429/403/404/非 2xx 分别映射 `RATE_LIMITED`/`PLATFORM_BLOCKED`/`NOT_FOUND`/`UPSTREAM_ERROR`，并解析 `Retry-After`。
- 超时/网络异常仍映射 `FETCH_FAILED`（退出码 1），不误报 429；`service.js` 在 `RATE_LIMITED`/`PLATFORM_BLOCKED` 时写入冷却（默认 15 分钟）。

验证：真实 `node:http2` 请求 AO3 作品页 1.1s 拿到 429；单测覆盖 429+Retry-After、403、404、5xx、challenge/robot 页面、ETIMEDOUT、非 https 拒绝。

## Prevention

- HTTP 通道不要改回 `fetch`/undici；如新增通道，先用 curl 与 Node 对比同一 URL 的状态码/耗时，确认协议行为一致。
- 单测保持对 `ETIMEDOUT` → `FETCH_FAILED` 与 429 → `RATE_LIMITED` 的区分，避免把普通超时当限流或反之。
- 部署/使用环境有代理或 VPN 时，AO3 返回 429 文案会提示 VPN；此时等待冷却或切换网络，不要清 `state.json` 或并发重试。
