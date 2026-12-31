# AO3Reader

个人低频 AO3（Archive of Our Own）阅读存档工具：粘贴一个作品链接，把元数据与全部章节正文保存到本机，之后用 WebUI 或 CLI 直接阅读，不再重复请求 AO3。

## 功能介绍

- **单篇作品存档**：只支持 `archiveofourown.org/works/<id>` 公开作品，保存标题、作者、标签、摘要、统计与全部章节正文。
- **本地缓存优先**：内容保存在本机 `~/.ao3reader`；读过的作品直接命中缓存，不产生网络请求。
- **WebUI**：粘贴链接保存作品，在本地书架中阅读，支持下载完整 TXT / 复制或下载 Markdown、重新抓取、查看限频状态。
- **导出完整 TXT**：把标题、作者、标签、简介、作者注释与全部章节合并为一个纯文本 `.txt` 文件（CLI `export` 或 WebUI「下载 .txt」）。
- **CLI（适合 Agent 调用）**：提供 `read/list/show/cat/export/status/serve/setup`，非 TTY 默认输出 JSON 与稳定退出码。
- **Scrapling 抓取**：stealthy 浏览器模式（真实 Chrome + Cloudflare 挑战自动处理，约 18 秒/次）；失败时自动降级到 Scrapling HTTP 模式。
- **低频限流**：真实请求间隔至少 6 秒、跨进程单并发、429/403 冷却 15 分钟且不自动重试；缓存命中不占限频。
- **启动环境检查**：启动服务时自动检查 Node、Python、Scrapling、浏览器；缺少 Scrapling 时自动安装并复查，失败时给出修复建议。
- **跨平台**：支持 macOS / Windows / Linux。

## 如何使用

### 快速开始

环境要求：Node.js ≥ 22、Python ≥ 3.10、Google Chrome（或改用 bundled Chromium）。

```bash
# 启动 WebUI（默认 http://127.0.0.1:4173）
npm start

# 首次启动会自动检查环境并安装缺失的 Scrapling 到项目 .venv
# 也可以手动安装 / 检查
npm run setup
node bin/ao3r.js setup
```

### WebUI

1. 打开 `http://127.0.0.1:4173/`
2. 粘贴 AO3 作品链接或作品 ID，点击「保存到书架」
3. 在左侧书架选择作品阅读，可「下载 .txt」导出完整 TXT，或复制/下载 Markdown、重新抓取

### CLI

```bash
node bin/ao3r.js read <url|id>              # 抓取并保存；终端直接输出正文 Markdown
node bin/ao3r.js read <url|id> --format json  # 包含元数据与正文的 JSON（适合 Agent）
node bin/ao3r.js list                       # 查看本地书架
node bin/ao3r.js show <id>                  # 查看元数据
node bin/ao3r.js cat <id>                   # 输出正文 Markdown
node bin/ao3r.js export <id>                # 导出完整 TXT 文件（默认当前目录 <标题>.txt）
node bin/ao3r.js export <id> -o out.txt     # 指定 TXT 输出路径
node bin/ao3r.js status                     # 查看限频与通道状态
node bin/ao3r.js read <url> --via http      # 强制使用 Scrapling HTTP 模式
node bin/ao3r.js read <url> --refresh       # 忽略缓存重新抓取
```

### 数据位置

- 默认数据目录：`~/.ao3reader`（可用 `AO3R_DATA_DIR` 或 `--data-dir` 修改）
- 每篇作品保存为 `works/<作品ID>/meta.json` 与 `content.md`
- 缓存内容仅供本机个人阅读，不要提交到公开仓库
