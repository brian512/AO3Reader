---
title: 单章作品 #chapters 下正文是 div.userstuff（无 chapter-N、无 module）
date: 2026-12-31
category: parsing
module: src/parser.js
problem_type: parser-bug
symptoms:
  - 真实单章作品抓取后 PARSE_ERROR「AO3 page did not contain readable chapter content.」
  - HTML 中有 id="workskin" 与 id="chapters"，但 id="chapter-" 计数为 0、class="userstuff module" 计数为 0
  - 正文实际位于 #chapters > div.userstuff（普通 class="userstuff"）
tags:
  - parser
  - single-chapter
  - userstuff
  - ao3
---
# 单章作品 #chapters 下正文是 div.userstuff（无 chapter-N、无 module）

## Context

解析器按多章作品结构实现：`#chapters` 下找 `div.chapter[id^=chapter-]`，每章正文容器找同时带 `userstuff` 与 `module` 的节点。该结构对多章作品与旧式单章正常，但抓取真实单章作品（workId 85531666）时报 `PARSE_ERROR`。

## Problem / Symptoms

真实单章页面结构：

```html
<div id="workskin">
  <div class="preface group">
    <h2 class="title heading">…</h2>
    <h3 class="byline heading"><a rel="author">…</a></h3>
    <div class="summary module">…</div>
  </div>
  <div id="chapters" role="article">
    <h3 class="landmark heading" id="work">Work Text:</h3>
    <div class="userstuff"><p>…</p><p>…</p></div>
  </div>
</div>
```

- `id="chapter-1"` 节点数：0 → 进入单章回退分支
- 回退只找 `userstuff` + `module`，但单章正文是普通 `div.userstuff` → 找不到正文 → `PARSE_ERROR`

## What Didn't Work

- 只按 class `userstuff` 在整页找：页面其它区域（如评论/笔记）也可能有 `userstuff`；必须限定在 `#chapters`（`chaptersRoot`）内。

## Solution

`src/parser.js` 在 `chapterNodes.length === 0` 的 fallback 中：

1. 先在 `chaptersRoot` 内找 `userstuff` + `module`（兼容旧式/部分皮肤）；
2. 找不到再回退到 `chaptersRoot` 内第一个带 `userstuff` class 的节点（新版单章 `#chapters > div.userstuff`）。

多章路径仍按 `chapter-N` + `userstuff.module` 解析，不受影响。`test/parser.test.js` 的「single chapter fallback」改用真实单章结构（`#chapters > h3.landmark + div.userstuff`，无 `module`）并保留 `userstuff module` 用例。真实单章 HTML 校验通过：标题、作者、fandom、Rating/Warning、stats、5648 words、1/1、正文 7228 字符全部解析。

## Prevention

- 新增解析规则必须同时覆盖：多章 `div.chapter#chapter-N`、旧单章 `userstuff.module`、新单章 `#chapters > div.userstuff`。
- 测试 fixture 用合成文本，但结构要贴合真实 AO3 页面；抓取真实页面遇到的问题沉淀到 `docs/solutions/` 并补对应单测。
- 解析范围始终限定在 `#workskin` / `#chapters` 内，避免抓到评论或导航里的 `userstuff`。
