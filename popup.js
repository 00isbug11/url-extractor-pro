/* ============================================================
 * URL 提取器 Pro — popup.js
 * 功能：标签页/历史提取（当前窗口/所有窗口）、筛选、去重、撤销、
 *      导出、重复标签页清理、批量打开（交给后台 Service Worker）
 * 纯函数与规范化逻辑在 core.js，本文件只负责 DOM、状态与 chrome API。
 * ============================================================ */

const $ = id => document.getElementById(id);

const PERSIST_DEBOUNCE = 400;                 // 会话缓存写入防抖（毫秒）
const SAVE_URL_LIMIT = 5000;                  // 会话缓存最多保存多少条 URL
const SAVE_INPUT_LIMIT = 200000;              // 会话缓存最多保存多少字符
const IMPORT_SIZE_LIMIT = 10 * 1024 * 1024;   // 导入文件大小上限 10MB
const BATCH_CONFIRM_THRESHOLD = 200;          // 超过该数量时先让用户确认

let allUrls = [];          // 原始数据源（标签页 + 历史合并）
let dataVersion = 0;       // 每次列表内容变化自增，用于去重缓存失效
let dedupeCache = { version: -1, result: null };
let undoSnap = null;       // 单级撤销快照 { urls, label }
let progressTimer = null;  // 后台任务进度轮询定时器
let renderToken = 0;       // 渲染分片令牌：新渲染开始后旧分片立即失效

/* ==================== 初始化 ==================== */

// init 是异步的，失败时把原因显式暴露到状态栏，不要默默停在“就绪”
init().catch(e => {
  console.error('[init] 初始化失败：', e);
  setStatus('初始化失败：' + ((e && e.message) || e), true);
});

async function init() {
  // 恢复上次会话数据（storage.session 关闭浏览器自动清空）
  const { savedUrls = [], savedInput = '' } =
    await chrome.storage.session.get(['savedUrls', 'savedInput']);
  const hasSaved = Array.isArray(savedUrls) && savedUrls.length > 0;
  if (hasSaved) allUrls = savedUrls;
  if (savedInput) $('input-area').value = savedInput;

  // 恢复用户偏好（storage.local 长期保存）
  const prefs = await chrome.storage.local.get({
    delay: '300',
    newWindow: false,
    dedupe: false,
    scope: 'current',   // 默认只提取当前窗口
    source: 'input',    // 批量打开默认读取输入框
    skipOpen: true      // 默认跳过已经在标签页里打开的 URL
  });
  $('delay').value = prefs.delay;
  $('newWindow').checked = prefs.newWindow;
  $('dedupe').checked = prefs.dedupe;
  $('scope').value = prefs.scope;
  $('open-source').value = prefs.source;
  $('skipOpen').checked = prefs.skipOpen;

  // 先把偏好（尤其是去重开关）恢复好再首次渲染，否则恢复出来的列表会和计数对不上
  if (hasSaved) renderList();
  updateUndoUI();
  updateCountHint();

  // 后台任务状态：运行中则恢复进度 UI；被中断则提示一次
  const prog = await sendMsg({ type: 'PROGRESS_QUERY' });
  if (prog && prog.interrupted) {
    const tail = prog.failed ? `，失败 ${prog.failed}` : '';
    setStatus(`⚠️ 上次批量打开未完成（${prog.done}/${prog.total}${tail}），可重新发起`, true);
    sendMsg({ type: 'ACK_INTERRUPTED' });
  }
  if (prog && prog.running) startProgressUI(prog);
}

/* ==================== 状态持久化 ==================== */

let persistTimer = null;
let persistInFlight = null;
let persistAgain = false;

// 防抖：输入框每次按键都写 storage 会拖慢 popup，也会快速消耗写入配额
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushPersist();
  }, PERSIST_DEBOUNCE);
}

async function flushPersist() {
  clearTimeout(persistTimer);
  persistTimer = null;

  // 已有写入在进行：标记一次补写，避免并发写同一份数据
  if (persistInFlight) {
    persistAgain = true;
    return persistInFlight;
  }

  const payload = {
    savedUrls: allUrls.slice(0, SAVE_URL_LIMIT),
    savedInput: $('input-area').value.slice(0, SAVE_INPUT_LIMIT)
  };

  persistInFlight = (async () => {
    try {
      await chrome.storage.session.set(payload);
    } catch (e) {
      console.warn('[persist] 会话缓存写入失败：', e);
      // 超配额时降级：只保留最近 500 条，尽量保住列表
      try {
        await chrome.storage.session.set({
          savedUrls: payload.savedUrls.slice(0, 500),
          savedInput: ''
        });
      } catch (e2) {
        console.warn('[persist] 降级写入同样失败：', e2);
      }
    } finally {
      persistInFlight = null;
      if (persistAgain) {
        persistAgain = false;
        void flushPersist();
      }
    }
  })();

  return persistInFlight;
}

// 弹窗被关闭 / 切走时尽量把待写数据落盘
function flushOnHide() {
  if (document.visibilityState === 'hidden') void flushPersist();
}
document.addEventListener('visibilitychange', flushOnHide);
window.addEventListener('pagehide', () => void flushPersist());

async function savePrefs() {
  try {
    await chrome.storage.local.set({
      delay: $('delay').value,
      newWindow: $('newWindow').checked,
      dedupe: $('dedupe').checked,
      scope: $('scope').value,
      source: $('open-source').value,
      skipOpen: $('skipOpen').checked
    });
  } catch (e) {
    console.warn('[prefs] 偏好保存失败：', e);
  }
}
['delay', 'newWindow', 'dedupe', 'scope', 'open-source', 'skipOpen'].forEach(id =>
  $(id).addEventListener('change', savePrefs)
);

/* ==================== 列表状态与撤销 ==================== */

// 整体替换列表。撤销只保留一级，数组永远整体替换、不就地修改，
// 因此可以直接缓存旧引用。
function setAllUrls(next, label) {
  undoSnap = { urls: allUrls, label };
  allUrls = next;
  dataVersion++;
  updateUndoUI();
}

function updateUndoUI() {
  const btn = $('undo');
  btn.disabled = !undoSnap;
  btn.title = undoSnap ? `撤销：${undoSnap.label}` : '没有可撤销的操作';
}

$('undo').addEventListener('click', () => {
  if (!undoSnap) return setStatus('没有可撤销的操作', true);
  const label = undoSnap.label;
  allUrls = undoSnap.urls;
  undoSnap = null;
  dataVersion++;
  updateUndoUI();
  renderList();
  void flushPersist();
  setStatus(`已撤销：${label}`);
});

// 去重结果按 dataVersion 缓存，避免每次按键都重新解析整份列表
function getDeduped() {
  if (!$('dedupe').checked) return allUrls;
  if (dedupeCache.version !== dataVersion) {
    dedupeCache = { version: dataVersion, result: dedupeList(allUrls) };
  }
  return dedupeCache.result;
}

// 当前展示列表 = 去重（可选）+ 关键词筛选（可选）
function getDisplayList() {
  return filterByKeyword(getDeduped(), $('filter').value);
}

/* ==================== 提取标签页（按范围） ==================== */

$('extract').addEventListener('click', async () => {
  setStatus('提取中…');
  try {
    const scope = $('scope').value;
    // currentWindow: true = 只提取点击插件图标所在的那个窗口
    const tabs = await chrome.tabs.query(
      scope === 'current' ? { currentWindow: true } : {}
    );
    const next = tabs
      .map(t => ({ title: t.title || '', url: t.url || '' }))
      .filter(i => !isInternal(i.url));
    const where = scope === 'current' ? '当前窗口' : '所有窗口';
    setAllUrls(next, `提取${where}标签页`);
    renderList();
    setStatus(`✅ 已提取${where} ${next.length} 个有效 URL`);
  } catch (e) {
    setStatus('提取失败：' + e.message, true);
  }
  void flushPersist();
});

/* ==================== 清理重复标签页 ==================== */

$('cleanup').addEventListener('click', async () => {
  setStatus('正在扫描标签页…');
  try {
    const tabs = await chrome.tabs.query({});
    const active = tabs.find(t => t.active);
    const plan = planTabCleanup(tabs, active ? active.id : -1);

    if (!plan.closeIds.length) {
      const tail = plan.pinnedSkipped ? `（有 ${plan.pinnedSkipped} 个固定标签页被跳过）` : '';
      return setStatus(`没有可清理的重复标签页${tail}`);
    }

    const preview = plan.details.slice(0, 5).map(d => `  ${d.closed} 个  ${shortUrl(d.url)}`);
    if (plan.details.length > 5) preview.push(`  …另有 ${plan.details.length - 5} 组`);
    if (plan.pinnedSkipped) preview.push(`（已跳过 ${plan.pinnedSkipped} 个固定标签页）`);

    const ok = confirm(
      `扫描 ${tabs.length} 个标签页，发现 ${plan.details.length} 组重复。\n` +
      `将关闭 ${plan.closeIds.length} 个标签页，每组保留 1 个：\n\n` +
      preview.join('\n')
    );
    if (!ok) return setStatus('已取消清理');

    await chrome.tabs.remove(plan.closeIds);
    setStatus(`✅ 已关闭 ${plan.closeIds.length} 个重复标签页（涉及 ${plan.details.length} 组）`);
  } catch (e) {
    setStatus('清理失败：' + e.message, true);
  }
});

/* ==================== 列表渲染（分片，避免大量 URL 卡顿） ==================== */

function renderList() {
  // 每次渲染自增令牌；旧分片的回调发现令牌变了就直接退出
  const token = ++renderToken;

  const deduped = getDeduped();
  const list = filterByKeyword(deduped, $('filter').value);
  updateCountHint(list.length, deduped.length);

  const box = $('url-list');
  box.textContent = '';
  if (!list.length) {
    box.textContent = allUrls.length ? '无匹配数据' : '无数据';
    return;
  }

  // 每次渲染 60 条，用 rAF 让出主线程
  const CHUNK = 60;
  let idx = 0;
  (function nextChunk() {
    if (token !== renderToken) return;            // 旧渲染已作废
    const frag = document.createDocumentFragment();
    const end = Math.min(idx + CHUNK, list.length);
    for (; idx < end; idx++) frag.appendChild(makeItem(list[idx]));
    if (token !== renderToken) return;            // 构建期间又触发了新渲染
    box.appendChild(frag);
    if (idx < list.length) requestAnimationFrame(nextChunk);
  })();
}

function makeItem(item) {
  const div = document.createElement('div');
  div.className = 'url-item';

  const t = document.createElement('strong');
  t.append(document.createTextNode(item.title || '(无标题)'));
  if (item.visitCount) {
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `　·　${item.visitCount} 次访问 · ${fmtTime(item.lastVisitTime)}`;
    t.appendChild(meta);
  }

  const a = document.createElement('a');
  a.href = item.url;
  a.textContent = item.url;
  a.addEventListener('click', e => {
    e.preventDefault();
    chrome.tabs.create({ url: item.url, active: false })   // 后台标签页打开
      .catch(err => setStatus('打开失败：' + err.message, true));
  });

  div.append(t, a);
  return div;
}

function updateCountHint(shown, dedupedCount) {
  const total = dedupedCount != null ? dedupedCount : getDeduped().length;
  const s = shown != null ? shown : total;
  $('count-hint').textContent = allUrls.length
    ? `共 ${allUrls.length} 条${s !== total ? `，匹配 ${s} 条` : ''}${$('dedupe').checked && total !== allUrls.length ? `，去重后 ${total}` : ''}`
    : '';
}

// 关键词实时筛选（防抖 150ms）
let filterTimer;
$('filter').addEventListener('input', () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(renderList, 150);
});
$('dedupe').addEventListener('change', renderList);

/* ==================== 复制 / 导出 ==================== */
/* 均作用于当前展示列表：筛选、去重后导出 */

$('copy').addEventListener('click', async () => {
  const list = getDisplayList();
  if (!list.length) return setStatus('无数据', true);
  try {
    await navigator.clipboard.writeText(list.map(i => i.url).join('\n'));
    setStatus(`已复制 ${list.length} 个 URL`);
  } catch (e) {
    setStatus('复制失败：' + e.message, true);
  }
});

function download(content, filename, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('txt').addEventListener('click', () => {
  const list = getDisplayList();
  if (!list.length) return setStatus('无数据', true);
  download(
    list.map(i => `${i.title}\n${i.url}\n`).join('\n'),
    'urls.txt', 'text/plain;charset=utf-8'
  );
  setStatus('已导出 TXT');
});

$('json').addEventListener('click', () => {
  const list = getDisplayList();
  if (!list.length) return setStatus('无数据', true);
  download(JSON.stringify({
    exportTime: new Date().toLocaleString('zh-CN'),
    count: list.length,
    urls: list
  }, null, 2), 'urls.json', 'application/json;charset=utf-8');
  setStatus('已导出 JSON');
});

/* ==================== 导入文件 ==================== */

$('importBtn').addEventListener('click', () => $('file-input').click());

// UTF-8 优先；不是合法 UTF-8（常见于 Windows 下 GBK 导出的 txt）时回退 GBK
function decodeText(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      return new TextDecoder('utf-8').decode(buffer);
    }
  }
}

$('file-input').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';  // 允许重复导入同一文件
  if (!file) return;

  if (file.size > IMPORT_SIZE_LIMIT) {
    return setStatus(`文件过大（${(file.size / 1048576).toFixed(1)}MB），请拆分后再导入`, true);
  }

  const reader = new FileReader();
  reader.onerror = () => setStatus('读取文件失败', true);
  reader.onload = () => {
    $('input-area').value = decodeText(reader.result).slice(0, SAVE_INPUT_LIMIT);
    handleInput('文件导入成功');
    void flushPersist();
  };
  reader.readAsArrayBuffer(file);
});

/* ==================== 输入解析 ==================== */

function handleInput(prefix) {
  const items = parseInput($('input-area').value);
  setStatus(`${prefix ? prefix + '，' : ''}识别到 ${items.length} 个 URL`);
  return items;
}

// 大段粘贴时 parseInput 是 O(行数)，逐次按键都跑一遍会明显拖慢弹窗，做一次短防抖。
// 实际读取输入框的地方（批量打开、导入）都会重新解析，不依赖这里的预解析结果。
let inputParseTimer;
$('input-area').addEventListener('input', () => {
  persist();
  clearTimeout(inputParseTimer);
  inputParseTimer = setTimeout(() => handleInput(''), 200);
});

/* ==================== 历史记录提取 ==================== */

function startOfToday() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
}

// history 是可选的运行时权限：安装时不收，首次点“提取历史记录”时才申请。
// 必须在用户手势里发起，否则 Chrome 会直接拒绝。
async function ensureHistoryPermission() {
  try {
    if (await chrome.permissions.contains({ permissions: ['history'] })) return true;
  } catch { /* contains 不可用就继续走申请 */ }

  let ok = false;
  try {
    ok = await chrome.permissions.request({ permissions: ['history'] });
  } catch (e) {
    setStatus('申请浏览记录权限失败：' + e.message, true);
    return false;
  }

  if (!ok) {
    setStatus('未授予浏览记录权限，无法提取历史记录。可在扩展管理页重新开启后再试。', true);
    return false;
  }
  return true;
}

$('hist-btn').addEventListener('click', async () => {
  if (!(await ensureHistoryPermission())) return;
  const keyword = $('hist-keyword').value.trim();
  const range = $('hist-range').value;
  const limit = parseInt($('hist-limit').value, 10);

  setStatus('正在读取历史记录…');
  try {
    // 陷阱：不传 startTime 时 API 默认只查最近 24 小时，
    // 所以今天要显式用当天 0 点，全部要显式传 0
    let startTime;
    if (range === 'today') startTime = startOfToday();
    else if (range === '0') startTime = 0;
    else startTime = Date.now() - parseInt(range, 10) * 86400000;

    const raw = await chrome.history.search({ text: keyword, maxResults: limit, startTime });
    const items = raw
      .map(h => ({
        title: h.title || '',
        url: h.url || '',
        visitCount: h.visitCount || 1,
        lastVisitTime: h.lastVisitTime || 0
      }))
      .filter(i => !isInternal(i.url))
      .sort((a, b) => b.lastVisitTime - a.lastVisitTime);

    if ($('hist-merge').checked && allUrls.length) {
      // 合并模式：排除与现有列表重复的条目
      const seen = new Set(allUrls.map(i => normalizeForDedupe(i.url)));
      const fresh = items.filter(i => !seen.has(normalizeForDedupe(i.url)));
      setAllUrls(allUrls.concat(fresh), '提取历史记录（合并）');
      setStatus(`✅ 历史命中 ${items.length} 条，新增 ${fresh.length} 条（其余与现有列表重复）`);
    } else {
      setAllUrls(items, '提取历史记录');
      setStatus(`✅ 已提取 ${items.length} 条历史记录`);
    }
    renderList();
    void flushPersist();
  } catch (e) {
    setStatus('历史提取失败：' + e.message, true);
  }
});

/* ==================== 批量打开（委托 background，弹窗可关闭） ==================== */

// 打开来源：输入框 / 当前列表（筛选 + 去重后的结果）
function resolveOpenTargets() {
  if ($('open-source').value === 'list') {
    return getDisplayList().map(i => ({ title: i.title || '', url: i.url }));
  }
  const items = parseInput($('input-area').value);
  return $('dedupe').checked ? dedupeList(items) : items;
}

// 当前所有已打开标签页的规范化 URL 集合
async function openedKeys() {
  try {
    const tabs = await chrome.tabs.query({});
    const keys = new Set();
    for (const t of tabs) {
      if (t.url && !isInternal(t.url)) keys.add(normalizeForDedupe(t.url));
    }
    return keys;
  } catch {
    return new Set();
  }
}

$('fill-input').addEventListener('click', () => {
  const list = getDisplayList();
  if (!list.length) return setStatus('当前列表为空', true);
  $('input-area').value = list.map(i => i.url).join('\n');
  $('open-source').value = 'input';
  savePrefs();
  void flushPersist();
  setStatus(`已把当前列表 ${list.length} 条填入输入框`);
});

// 清空输入框：内容非空时先确认，避免误删粘贴好的大段链接
$('clear-input').addEventListener('click', () => {
  const raw = $('input-area').value;
  if (!raw.trim()) {
    $('input-area').value = '';
    void flushPersist();
    return setStatus('输入框已经是空的');
  }
  if (!confirm('确定清空输入框里的内容？')) return setStatus('已取消清空');
  $('input-area').value = '';
  void flushPersist();
  setStatus('已清空输入框');
});

$('open').addEventListener('click', async () => {
  let items = resolveOpenTargets();
  if (!items.length) {
    return setStatus(
      $('open-source').value === 'list'
        ? '当前列表为空（可先提取 URL 或去掉筛选条件）'
        : '没有可打开的 URL，请粘贴或导入',
      true
    );
  }

  // 跳过已经在标签页里打开的 URL
  let skipped = 0;
  if ($('skipOpen').checked) {
    const open = await openedKeys();
    if (open.size) {
      const before = items.length;
      items = items.filter(i => !open.has(normalizeForDedupe(i.url)));
      skipped = before - items.length;
    }
    if (!items.length) {
      return setStatus(`这 ${skipped} 个 URL 都已经在标签页里打开着，无需重复打开`);
    }
  }

  // 数量保护：一次打开太多标签页会明显吃内存
  if (items.length > BATCH_CONFIRM_THRESHOLD &&
      !confirm(`即将打开 ${items.length} 个标签页，可能占用较多内存，确定继续？`)) {
    return setStatus('已取消');
  }

  const res = await sendMsg({
    type: 'BATCH_OPEN',
    payload: {
      urls: items.map(i => i.url),
      delay: parseInt($('delay').value, 10),
      newWindow: $('newWindow').checked
    }
  }, 10000);

  if (!res || !res.ok) return setStatus((res && res.msg) || '启动失败', true);

  const skipTail = skipped ? `，已跳过 ${skipped} 个已打开` : '';
  setStatus(`🚀 已在后台启动 ${items.length} 个任务${skipTail}，可关闭此窗口，图标会显示进度`);
  startProgressUI({ done: 0, total: items.length, failed: 0, skipped });
});

$('stop').addEventListener('click', async () => {
  const res = await sendMsg({ type: 'BATCH_STOP' });
  setStatus(res && res.ok ? '已发送停止指令，正在收尾' : '停止指令发送失败', !res || !res.ok);
  stopProgressUI();
});

function startProgressUI(prog) {
  $('stop').hidden = false;
  $('open').disabled = true;
  clearInterval(progressTimer);

  // 跳过数量在这里保留，否则会被进度文案立即覆盖，用户看不到反馈
  const note = prog && prog.skipped ? `，已跳过 ${prog.skipped} 个已打开` : '';
  const render = p => setStatus(
    `后台执行中：${p.done}/${p.total}${p.failed ? `，失败 ${p.failed}` : ''}${note}`
  );

  if (prog) render(prog);

  progressTimer = setInterval(async () => {
    const p = await sendMsg({ type: 'PROGRESS_QUERY' });
    if (!p) return;
    render(p);
    if (!p.running) {
      stopProgressUI();
      if (p.failed) {
        setStatus(`⚠️ 任务结束（${p.done}/${p.total}，失败 ${p.failed}）`, true);
      } else {
        setStatus(`✅ 任务完成（${p.done}/${p.total}）`);
      }
    }
  }, 500);
}

function stopProgressUI() {
  clearInterval(progressTimer);
  progressTimer = null;
  $('stop').hidden = true;
  $('open').disabled = false;
}

/* ==================== 通用工具 ==================== */

function sendMsg(payload, timeoutMs = 5000) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);

    try {
      chrome.runtime.sendMessage(payload, r => {
        if (chrome.runtime.lastError) done(null);
        else done(r);
      });
    } catch {
      done(null);
    }
  });
}

function setStatus(msg, isErr = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
