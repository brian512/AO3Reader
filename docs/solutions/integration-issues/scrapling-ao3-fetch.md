---
title: Scrapling 抓取集成：Cloudflare 托管挑战、retries=1 与 Python 桥接
date: 2026-12-31
category: integration-issues
module: scripts/scrapling_fetch.py, src/fetchers.js, src/service.js
problem_type: integration-feature
symptoms:
  - AO3 对部分网络返回 HTTP 403 页面「Shields are up!」，HTML 含 window._cf_chl_opt（Cloudflare managed challenge）
  - Scrapling Fetcher（http 模式）与未开 solve_cloudflare 的 StealthyFetcher 都返回 403，无法拿到正文
  - Scrapling 默认 retries=3，会绕过 AO3Reader 的「一个槽位一次请求」限频语义
  - Scrapling 日志输出到 stderr，Python 错误若不结构化会与日志混淆
tags:
  - scrapling
  - cloudflare
  - solve-cloudflare
  - python-bridge
  - rate-limiting
---
# Scrapling 抓取集成：Cloudflare 托管挑战、retries=1 与 Python 桥接

## Context

用户要求改为使用 [Scrapling](https://github.com/D4Vinci/Scrapling) 实现抓取，替换此前的 OpenCLI 浏览器桥接与 Node HTTP/2 通道。保留范围边界（仅 `/works/<id>` 单篇公开作品）、本地缓存、限频器与 CLI/WebUI/文档规范。

Scrapling 0.5.4 安装在项目 `.venv`（`pip install "scrapling[fetchers]"`），Python 3.11。Node 通过子进程调用 `scripts/scrapling_fetch.py`。

## Problem / Symptoms

1. **AO3 返回 Cloudflare 托管挑战而非普通 429**：在当前网络实测：
   - `Fetcher.get(...)`（curl_cffi TLS 伪装）→ `status=403`，body 标题 `Shields are up! | Archive of Our Own`，文本「We apologize for the interruption, please prove that you are not a robot: Enable JavaScript and cookies to continue」，HTML 含 `window._cf_chl_opt`（`cType: 'managed'`）。
   - `StealthyFetcher.fetch(..., solve_cloudflare=False)` 同样 403（headless 与 headful 均复现）。
   - 仅把 `solve_cloudflare=True` 打开后，StealthyFetcher 在约 18.6 秒后拿到正常作品页并成功解析。
2. **Scrapling 默认重试会破坏限频契约**：`Fetcher` 与 `StealthyFetcher` 的 `retries` 默认 3、`retry_delay` 默认 1 秒；如果不显式关闭，一个限频槽位内可能发出 3 次请求。
3. **桥接协议噪音**：Scrapling 的 `INFO: Fetched (403) ...` 日志走 stderr，Python 异常与 stdout JSON 需要清晰分离；浏览器缺失（`Executable doesn't exist ... patchright install`）与模块缺失（`ModuleNotFoundError`）需要区分是否可降级。

## What Didn't Work

- 只设置 `AO3R_SCRAPLING_SOLVE_CLOUDFLARE=0` 或使用 http 模式：始终 403 challenge。
- 只调 headless/visible、real_chrome：不解决托管挑战；关键是 `solve_cloudflare=True`。
- 让 Python 抛异常退出：日志/堆栈难以被 Node 稳定映射为 typed error；改为 Python 捕获并输出结构化 `{ok:false,error:{kind,message}}`。

## Solution

**Python 桥接 `scripts/scrapling_fetch.py`**：

- 用法：`python scripts/scrapling_fetch.py <stealthy|http> <canonicalUrl>`；`--check` 检查运行时。URL 校验只允许 `https://archiveofourown.org` / `www.archiveofourown.org` 的 `/works/`。
- `stealthy`：`StealthyFetcher.fetch(url, headless=env(默认1), real_chrome=env(默认1), timeout=ms, retries=1, retry_delay=0, disable_resources=env(默认1), solve_cloudflare=env(默认1), 可选 proxy/extra_headers)`。
- `http`：`Fetcher.get(url, timeout=秒, retries=1, retry_delay=0, impersonate='chrome', stealthy_headers=True, 可选 proxy/headers)`。
- 成功输出 stdout 单行 JSON：`{ok:true,status,url,html,headers:{retry-after?,content-type?,location?},elapsedMs}`；失败：`{ok:false,error:{kind,message}}`，`kind=unavailable|argument|browser_unavailable|timeout|fetch_error`。Scrapling 日志保留在 stderr，不影响 stdout。
- 环境变量由 Node 的 `buildBridgeEnv` 注入：`AO3R_SCRAPLING_TIMEOUT_MS`、`HEADLESS`、`REAL_CHROME`、`DISABLE_RESOURCES`、`SOLVE_CLOUDFLARE`、`IMPERSONATE`、`PROXY`、`USERAGENT`、`PYTHONIOENCODING=utf-8`。

**Node 侧 `src/fetchers.js`**：

- `createScraplingFetcher(config,{mode})`：检查桥接脚本与解释器存在后 spawn；`timeout = scraplingTimeoutMs + 15000`；解析 JSON（`parseBridgeOutput` 容错前置日志行）；映射：
  - `kind=unavailable` 或 spawn ENOENT → `SCRAPLING_UNAVAILABLE`(7)，退出码 7；
  - `kind=argument` → `INVALID_ARGUMENT`(2)；
  - `kind=browser_unavailable/timeout/fetch_error` → `SCRAPLING_FAILED`(1)（消息含 429/robot → `RATE_LIMITED`；含 403/challenge → `PLATFORM_BLOCKED`）；
  - `status=429` → `RATE_LIMITED`(3) + `Retry-After` 解析；`403` → `PLATFORM_BLOCKED`(4)；`404` → `NOT_FOUND`(5)；非 2xx → `UPSTREAM_ERROR`；
  - HTML 非作品页且含 challenge/robot 文案 → `PLATFORM_BLOCKED`/`RATE_LIMITED`。
- `checkScrapling(config)` 执行 `--check` 供 `ao3r setup` 使用。

**Service `src/service.js`**：

- 通道列表：`stealthy`、`http`；`auto` 先 stealthy，仅当错误码 `SCRAPLING_FAILED` 时重新 `limiter.waitForSlot` 等待一个完整 6s 槽位后尝试 http。
- `SCRAPLING_UNAVAILABLE`（依赖缺失，两通道都不可用）、`RATE_LIMITED`、`PLATFORM_BLOCKED`、解析错误都不降级重试；429/403 写入冷却。

**配置 `src/config.js`**：`AO3R_FETCH_MODE=auto|stealthy|http`；`AO3R_SCRAPLING_PYTHON` 默认 `null`（自动解析：macOS/Linux `.venv/bin/python`、Windows `.venv\Scripts\python.exe`，否则 `python3`/`python`；`resolveScraplingPython(config)`）；`AO3R_SCRAPLING_TIMEOUT_MS` 默认 60000；`SOLVE_CLOUDFLARE/HEADLESS/REAL_CHROME/DISABLE_RESOURCES` 默认 true；`AO3R_SCRAPLING_PROXY`/`USERAGENT`/`IMPERSONATE` 可选；`AO3R_AUTO_INSTALL` 默认 `1`；移除 OpenCLI/AO3R_CONTACT/HTTP_TIMEOUT 配置。

**启动环境检查与跨平台安装（补充）**：

- `ao3r serve` 启动前调用 `ensureServeEnvironment`（`src/environment.js`）→ `inspectEnvironment`（`src/fetchers.js`）检查 Node >= 22、Python >= 3.10、桥接脚本、Scrapling、浏览器（`--check` 扩展输出 `browser` 与 `issues`）。
- 缺 Scrapling（`scrapling_missing`，`autoInstallable: true`）时默认自动执行 `node scripts/setup-scrapling.js`（`src/environment.js` 用 `process.execPath` 跨平台启动），完成后重新检查；`AO3R_AUTO_INSTALL=0` 可关闭。安装失败或仍缺浏览器时逐项打印修复建议，WebUI 仍启动（缓存可读）。
- `scripts/setup-scrapling.js` 替代原 `.sh`：macOS/Linux `.venv/bin/python`，Windows `.venv\Scripts\python.exe`；Windows 创建 venv 依次尝试 `python`、`py -3`、`python3`；不依赖 `/bin/sh`。Python `detect_browser()` 按平台探测 Chrome（macOS app、Linux PATH、Windows `Program Files`/`Program Files (x86)`/`LOCALAPPDATA` 的 `chrome.exe`）；guidance 中的 `scrapling install` 路径也按平台显示（`scrapling` / `scrapling.exe`）。

## Prevention

- `test/fetchers.test.js` 静态断言桥接脚本中恰好存在两处 `"retries": 1`（stealthy 与 http），改脚本时不得移除；Scrapling 升级后重新检查默认重试参数。
- 新增 Scrapling 参数必须经 `buildBridgeEnv` → Python `env_bool/env_int` 显式传递，保持默认值与 `config.test.js` 一致。
- `SCRAPLING_UNAVAILABLE` 与 `SCRAPLING_FAILED` 的语义不要合并：前者依赖缺失不降级，后者可等一个槽位后降级 http；`ao3r setup` 用于快速排查依赖和 Python 解释器路径。
- 保持「一个槽位最多一次真实网络尝试」：桥接 `retries=1`；stealthy 失败降级前重新 `waitForSlot`；不得删除 `state.json` 冷却绕过。
- 真实 Cloudflare 挑战行为随网络/IP 变化：默认保持 `solve_cloudflare=true`；若未来改用 persistent `StealthySession` 复用 clearance cookie，仍须保证 profile 本地私有不提交且关闭重试（ROADMAP P2-05）。
- 已知验证记录：`AO3R_SCRAPLING_SOLVE_CLOUDFLARE=1 AO3R_DATA_DIR=/tmp/... node bin/ao3r.js read 85531666 --via stealthy --format json` 成功（约 18.6s，`fetchedVia: stealthy`，未降级）；默认配置已设置 solve=true。
