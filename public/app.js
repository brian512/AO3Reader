import { renderMarkdown } from './markdown.js';

const $ = (id) => document.getElementById(id);

const state = {
  works: [],
  selectedId: null,
  current: null,
  busy: false,
  rate: {
    minIntervalMs: 6000,
    coolingDown: false,
    cooldownCode: null,
    cooldownUntilMs: null,
    nextAllowedAtMs: null,
  },
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(path, options = {}) {
  const init = { ...options };
  if (init.body) {
    init.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) };
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    const error = new Error('无法连接本地服务，请确认 ao3r serve 仍在运行。');
    error.code = 'NETWORK_ERROR';
    throw error;
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || !data || data.ok === false) {
    const info = (data && data.error) || {};
    const error = new Error(info.message || `请求失败（HTTP ${response.status}）`);
    error.code = info.code || `HTTP_${response.status}`;
    error.retryAfterSeconds = info.retryAfterSeconds;
    error.retryAt = info.retryAt;
    throw error;
  }
  return data;
}

function formatAuthors(authors) {
  return Array.isArray(authors) && authors.length ? authors.join(', ') : 'Unknown';
}

function formatDateTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total >= 60) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${total} 秒`;
}

let toastTimer = null;
function toast(message) {
  const node = $('toast');
  node.textContent = message;
  node.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 2800);
}

function updateRateFromLimiter(limiter) {
  state.rate.minIntervalMs = limiter.minIntervalMs || 6000;
  state.rate.coolingDown = Boolean(limiter.coolingDown);
  state.rate.cooldownCode = limiter.cooldownCode || null;
  state.rate.cooldownUntilMs = limiter.cooldownUntil ? Date.parse(limiter.cooldownUntil) : null;
  state.rate.nextAllowedAtMs = limiter.nextAllowedAt ? Date.parse(limiter.nextAllowedAt) : null;
  renderRate();
}

function renderRate() {
  const pill = $('rate-pill');
  const now = Date.now();
  const rate = state.rate;
  pill.classList.remove('is-neutral', 'is-ok', 'is-wait', 'is-danger');

  if (rate.coolingDown && rate.cooldownUntilMs && rate.cooldownUntilMs > now) {
    const label = rate.cooldownCode === 'PLATFORM_BLOCKED' ? '访问受限' : '限流冷却';
    pill.classList.add('is-danger');
    pill.textContent = `${label} · ${formatDuration(rate.cooldownUntilMs - now)}后可抓取`;
    return;
  }
  if (rate.nextAllowedAtMs && rate.nextAllowedAtMs > now) {
    pill.classList.add('is-wait');
    pill.textContent = `限频等待 · ${formatDuration(rate.nextAllowedAtMs - now)}`;
    return;
  }
  pill.classList.add('is-ok');
  pill.textContent = `可抓取 · 间隔 ≥ ${Math.round(rate.minIntervalMs / 1000)} 秒`;
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    updateRateFromLimiter(data.limiter);
  } catch {
    // Status pill is advisory; keep the last known state.
  }
}

function clearError() {
  const box = $('fetch-error');
  box.hidden = true;
  box.replaceChildren();
}

function showError(error) {
  const box = $('fetch-error');
  box.replaceChildren();
  const code = el('strong', '', `[${error.code || 'ERROR'}]`);
  let text = ` ${error.message || '请求失败'}`;
  if (error.retryAfterSeconds != null) {
    text += `（约 ${error.retryAfterSeconds} 秒后可重试）`;
  }
  box.append(code, document.createTextNode(text));
  box.hidden = false;

  if (error.code === 'RATE_LIMITED' || error.code === 'PLATFORM_BLOCKED') {
    const retryMs = error.retryAt ? Date.parse(error.retryAt) : null;
    const until = retryMs || Date.now() + (error.retryAfterSeconds || 0) * 1000;
    if (until > Date.now()) {
      state.rate.coolingDown = true;
      state.rate.cooldownCode = error.code;
      state.rate.cooldownUntilMs = until;
      state.rate.nextAllowedAtMs = until;
      renderRate();
    }
  }
}

function renderLibrary() {
  $('library-count').textContent = String(state.works.length);
  const list = $('library-list');
  list.replaceChildren();
  $('library-empty').hidden = state.works.length > 0;

  for (const work of state.works) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `work-card${work.workId === state.selectedId ? ' is-active' : ''}`;
    button.dataset.id = work.workId;

    const bits = [];
    if (work.words != null) bits.push(`${Number(work.words).toLocaleString('zh-CN')} words`);
    if (work.chaptersText) bits.push(`${work.chaptersText} 章`);
    if (work.fetchedAt) bits.push(formatDate(work.fetchedAt));

    const meta = el('div', 'work-card-meta');
    for (const bit of bits) meta.append(el('span', '', bit));

    button.append(
      el('div', 'work-card-title', work.title || 'Untitled'),
      el('div', 'work-card-author', formatAuthors(work.authors)),
      meta,
    );
    button.addEventListener('click', () => {
      selectWork(work.workId);
    });
    li.append(button);
    list.append(li);
  }
}

function addChip(container, text, modifier) {
  if (!text) return;
  container.append(el('span', `chip${modifier ? ` ${modifier}` : ''}`, text));
}

function renderTagGroups(work) {
  const container = $('work-tags');
  container.replaceChildren();
  const groups = [
    ['Relationship', work.relationships],
    ['Character', work.characters],
    ['Additional Tags', work.tags],
  ];
  for (const [label, values] of groups) {
    if (!Array.isArray(values) || !values.length) continue;
    const group = el('div', 'tag-group');
    group.append(el('span', 'tag-label', label));
    for (const value of values) group.append(el('span', 'tag-pill', value));
    container.append(group);
  }
}

function renderReader() {
  const work = state.current;
  if (!work) return;
  $('reader-empty').hidden = true;
  $('reader-loading').hidden = true;
  $('reader-article').hidden = false;

  $('work-id').textContent = `Work #${work.workId}`;
  $('work-saved').textContent = `本地保存于 ${formatDateTime(work.fetchedAt)}`;
  $('work-title').textContent = work.title || 'Untitled';
  $('work-authors').textContent = formatAuthors(work.authors);

  const chips = $('work-chips');
  chips.replaceChildren();
  for (const fandom of work.fandoms || []) addChip(chips, fandom, 'is-fandom');
  addChip(chips, work.rating, '');
  for (const warning of work.warnings || []) addChip(chips, warning, 'is-warning');
  for (const category of work.categories || []) addChip(chips, category, '');

  const summary = $('work-summary');
  if (work.summary) {
    summary.replaceChildren(
      el('span', 'summary-label', 'Summary'),
      document.createTextNode(work.summary),
    );
    summary.hidden = false;
  } else {
    summary.hidden = true;
    summary.replaceChildren();
  }

  const notes = $('work-notes');
  if (work.notes) {
    notes.replaceChildren(
      el('span', 'notes-label', 'Author Notes'),
      document.createTextNode(work.notes),
    );
    notes.hidden = false;
  } else {
    notes.hidden = true;
    notes.replaceChildren();
  }

  renderTagGroups(work);
  $('work-content').innerHTML = renderMarkdown(work.content || '');

  const link = $('ao3-link');
  link.href = work.url || `https://archiveofourown.org/works/${work.workId}`;
  $('download-txt-btn').href = `/api/works/${encodeURIComponent(work.workId)}/export?format=txt`;

  const footer = $('work-footer');
  footer.replaceChildren();
  const pieces = [];
  if (work.published) pieces.push(`发布 ${work.published}`);
  if (work.updated) pieces.push(`更新 ${work.updated}`);
  if (work.language) pieces.push(work.language);
  if (work.words != null) pieces.push(`${Number(work.words).toLocaleString('zh-CN')} words`);
  pieces.push(`通道 ${work.fetchedVia || '未知'}${work.fallback ? '（备选）' : ''}`);
  pieces.push(`正文 ${Number(work.contentChars || (work.content || '').length).toLocaleString('zh-CN')} 字符`);
  for (const piece of pieces) footer.append(el('span', '', piece));
}

async function selectWork(workId, options = {}) {
  state.selectedId = workId;
  if (options.updateHash !== false) {
    history.replaceState(null, '', `#${workId}`);
  }
  renderLibrary();
  $('reader-loading').hidden = false;
  $('reader-empty').hidden = true;
  $('reader-article').hidden = true;
  try {
    const data = await api(`/api/works/${encodeURIComponent(workId)}`);
    state.current = data.work;
    renderReader();
  } catch (error) {
    $('reader-loading').hidden = true;
    if (state.current && state.current.workId === workId) {
      renderReader();
    } else {
      $('reader-empty').hidden = false;
    }
    showError(error);
  }
}

async function loadWorks() {
  const data = await api('/api/works');
  state.works = data.works || [];
  if (state.selectedId && !state.works.some((work) => work.workId === state.selectedId)) {
    state.selectedId = null;
    state.current = null;
  }
  renderLibrary();
}

function setBusy(busy, button, busyLabel) {
  state.busy = busy;
  if (!button) return;
  if (!button.dataset.label) button.dataset.label = button.textContent;
  button.disabled = busy;
  button.textContent = busy ? busyLabel : button.dataset.label;
}

function fullMarkdown(work) {
  const title = work.title || 'Untitled';
  return `# ${title}\n\n${work.content || ''}`;
}

async function copyCurrent() {
  if (!state.current) return;
  const text = fullMarkdown(state.current);
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制 Markdown');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'sr-only';
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    toast(ok ? '已复制 Markdown' : '复制失败，请手动选择正文');
  }
}

function downloadCurrent() {
  if (!state.current) return;
  const work = state.current;
  const safeName = String(work.title || `ao3-${work.workId}`)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || `ao3-${work.workId}`;
  const blob = new Blob([fullMarkdown(work)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${safeName}.md`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已下载 Markdown');
}

async function refreshCurrent() {
  if (!state.current || state.busy) return;
  const work = state.current;
  const button = $('refresh-btn');
  clearError();
  setBusy(true, button, '抓取中…');
  try {
    const data = await api('/api/works', {
      method: 'POST',
      body: JSON.stringify({ url: work.url || work.workId, refresh: true }),
    });
    state.current = data.work;
    state.selectedId = data.work.workId;
    renderReader();
    await loadWorks();
    renderReader();
    await loadStatus();
    toast(`已刷新并保存（通道：${data.fetchedVia}${data.fallback ? ' · 自动降级' : ''}）`);
  } catch (error) {
    showError(error);
    await loadStatus();
    showErrorAfterStatus(error);
  } finally {
    setBusy(false, button);
  }
}

function showErrorAfterStatus(error) {
  // loadStatus may have refreshed the pill; keep the detailed error visible.
  showError(error);
}

async function handleSubmit(event) {
  event.preventDefault();
  if (state.busy) return;
  const input = $('work-url');
  const url = input.value.trim();
  if (!url) return;
  const button = $('fetch-btn');
  clearError();
  setBusy(true, button, '抓取中…');
  try {
    const data = await api('/api/works', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    input.value = '';
    state.current = data.work;
    state.selectedId = data.work.workId;
    history.replaceState(null, '', `#${data.work.workId}`);
    await loadWorks();
    renderReader();
    await loadStatus();
    toast(
      data.fromCache
        ? '已从本地缓存打开'
        : `已保存（通道：${data.fetchedVia}${data.fallback ? ' · 自动降级到 HTTP' : ''}）`,
    );
  } catch (error) {
    showError(error);
    await loadStatus();
    showError(error);
  } finally {
    setBusy(false, button);
  }
}

function bindEvents() {
  $('fetch-form').addEventListener('submit', handleSubmit);
  $('copy-btn').addEventListener('click', copyCurrent);
  $('download-btn').addEventListener('click', downloadCurrent);
  $('refresh-btn').addEventListener('click', refreshCurrent);
  window.addEventListener('hashchange', () => {
    const id = location.hash.replace(/^#/, '');
    if (/^\d+$/.test(id) && id !== state.selectedId) selectWork(id, { updateHash: false });
  });
}

async function init() {
  bindEvents();
  await loadStatus();
  try {
    const data = await api('/api/works');
    state.works = data.works || [];
    renderLibrary();
    const hashId = location.hash.replace(/^#/, '');
    if (/^\d+$/.test(hashId) && state.works.some((work) => work.workId === hashId)) {
      await selectWork(hashId, { updateHash: false });
    } else if (state.works.length) {
      await selectWork(state.works[0].workId);
    }
  } catch (error) {
    showError(error);
  }
  setInterval(renderRate, 500);
  setInterval(loadStatus, 20000);
}

init();
