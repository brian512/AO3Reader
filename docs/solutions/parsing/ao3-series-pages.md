---
title: AO3 系列页解析、作品顺序、分页与逐请求限频同步
date: 2026-12-31
category: parsing
module: src/parser.js, src/service.js, src/url.js, src/cache.js
problem_type: parser-feature
symptoms:
  - 需要支持 /series/<id> 系列链接并聚合在书架、按顺序合并导出
  - 系列页有系列元数据、有序作品 blurb 列表，可能分页
  - 系列同步涉及多个作品请求，必须逐请求满足 ≥6 秒限频与冷却
tags:
  - ao3
  - series
  - pagination
  - ordering
  - rate-limiting
---
# AO3 系列页解析、作品顺序、分页与逐请求限频同步

## Context

用户追加需求：「连载/系列/分页等等情况需要补充完善，支持聚合在书架，导出时按顺序合并」。初版范围只有 `/works/<id>`。AO3 中：
- **连载**：单个多章节作品，仍是一个 `workId`，已有 `view_full_work=true` 一次取全部章节；
- **系列**：`/series/<id>` 下多个独立作品，有作者定义的顺序，可能分页。

用 Scrapling StealthyFetcher 抓取真实系列页（`https://archiveofourown.org/series/4824256?view_adult=true`）核对结构（已验证后删除临时样本）。

## 真实页面结构（2026-12-31 实测）

```html
<div id="main" class="series-show region" role="main">
  <h2 class="heading">系列标题</h2>
  <dl class="series meta group">
    <dt>Creator:</dt><dd><a rel="author" href="/users/...">作者</a></dd>
    <dt>Series Begun:</dt><dd>2025-04-11</dd>
    <dt>Series Updated:</dt><dd>2026-10-19</dd>
    <dt>Description:</dt><dd><blockquote class="userstuff"><p>…</p></blockquote></dd>
    <dt>Notes:</dt><dd><blockquote class="userstuff"><p>…</p></blockquote></dd>
    <dt class="stats">Stats:</dt>
    <dd class="stats"><dl class="stats">
      <dt class="words">Words:</dt><dd class="words">83,484</dd>
      <dt class="works">Works:</dt><dd class="works">7</dd>
      <dt>Complete:</dt><dd>No</dd>
      <dt class="bookmarks">Bookmarks:</dt><dd class="bookmarks">1</dd>
    </dl></dd>
  </dl>
  <h3 class="landmark heading">Listing Series</h3>
  <ul class="series work index group">
    <li id="work_64608040" class="work blurb group work-64608040 user-..." role="article">
      <div class="header module">
        <h4 class="heading"><a href="/works/64608040">作品标题</a> by <a rel="author">…</a></h4>
        <h5 class="fandoms heading"><a class="tag">…</a></h5>
      </div>
    </li>
    …
  </ul>
</div>
```

- 作品顺序就是 `ul.series.work.index.group > li[id^="work_"]` 的 DOM 顺序，不能按 workId 排序。
- 模板 `app/views/series/show.html.erb` 使用 `will_paginate @works`；小系列无分页，分页时按 `.pagination` 内 `a.next_page`/`rel=next`/Next 文本或 `?page=N` 识别。

## Solution

- **URL（`src/url.js`）**：`parseAo3Target` 同时接受 `/works/<id>` 与 `/series/<id>`（含 `series/<id>` 简写），返回 `{type:'work'|'series', ...}`；`parseWorkRef`/`parseSeriesRef` 做类型收窄；拒绝搜索/标签/书签/下载等。Python 桥接白名单同步扩展 `/series/\d+`。
- **解析（`src/parser.js` `parseSeriesHtml`）**：
  - 标题 `#main h2.heading`，回退 `<title>`；元数据 `dl.series.meta.group` 的 dt/dd（Creator(s)/Begun/Updated/Description/Notes/Stats 嵌套 dl.stats）。
  - 作品：`ul.series.work.index.group` 的 `li[id^="work_"]`，取 `h4.heading a[href^="/works/"]` 标题、`a[rel~=author]` 作者、`h5.fandoms .tag` 原作，去重保持 DOM 顺序。
  - 分页：`findSeriesNextPageUrl` 只在 `.pagination`/`.pager` 内或带 `next` 信号（`rel=next`/class `next_page`/文本 Next/›）的锚点找下一页；否则找同 `/series/<id>` 路径下 `?page=N` 大于当前页的最小页；解析为绝对 URL，限制同系列路径。
  - 失败页复用 `detectUnavailablePage`；无元数据/无作品抛 `PARSE_ERROR`。
- **缓存（`src/cache.js`）**：新增 `series/<seriesId>/meta.json`（`workIds` 有序、`works` 摘要、`pageCount`、`fetchedAt`/`fetchedVia`/`fallback`）；作品仍单独存 `works/<workId>/`。
- **同步（`src/service.js` `ensureSeriesByRef`）**：
  - 逐页抓系列页：每页 `limiter.withLock(() => fetchThroughChannels(...))`，与单篇一样经过 6s 槽位、冷却、通道降级；最多 `MAX_SERIES_PAGES = 50` 页并去重。
  - 按 `workIds` 顺序逐篇调用 `ensureWorkByRef`：已缓存且非 `refresh` 直接跳过；缺失/刷新逐篇走完整限频流程（无并发）。每页、每篇都是独立请求，全部至少间隔 6s。
  - 全部作品成功后写系列 meta；中途失败保留已缓存作品、不写/不更新系列记录，重试跳过已缓存作品继续。
  - `ensureTarget` 根据 `parseAo3Target` 分流 work/series。
- **聚合与导出**：
  - WebUI `/api/works` 返回 `works + series`；属于已缓存系列的 works 只在系列分组下显示（系列卡片 + 按顺序的子作品按钮）；`/api/series/:id` 返回有序完整作品，WebUI 渲染系列聚合阅读页。
  - `exportSeries` 严格按 `workIds` 顺序合并 `workToTxt`（`【第 i / N 篇】` 分隔）；CLI `export <series-url>`、WebUI `/api/series/:id/export?format=txt|md`。
- **验证**：真实系列页（series 4824256，7 篇）解析出标题/作者/日期/简介/统计与 7 个作品有序列表；合成 fixture `test/fixtures/series.html` 覆盖两页分页、元数据与顺序；服务测试断言请求顺序（系列第 1 页 → 第 2 页 → work111 → work222 → work333）与 `sleeps=[6000,6000,6000,6000]`；55 项测试全部通过。

## Prevention

- 系列解析测试固定断言 `workIds` 顺序与分页 `nextPageUrl`；不要用排序代替 DOM 顺序。
- 新增系列同步逻辑不得绕过 `waitForSlot` 或并发抓作品；不要用一次锁包住多请求（会破坏 6s 间隔/锁内再检查语义）。
- 分页跟进限制同系列路径与最大页数，避免跟随无关链接。
- 更新 WebUI/CLI 导出时保持 `series.workIds` 作为唯一顺序来源；单篇导出与系列导出互不影响。
