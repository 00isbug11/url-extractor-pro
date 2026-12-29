/* ============================================================
 * Service Worker：接管批量打开任务
 * - popup 关闭后任务继续执行，进度通过图标徽标展示
 * - 任务状态写入 storage.session，SW 被回收后可恢复并识别中断
 * - 失败单独计数，不会把失败当成已完成
 * ============================================================ */

const STATE_KEY = 'batchState';
const MAX_BATCH = 1000;      // 单次任务硬上限（防御性保护）
const SAVE_THROTTLE = 300;   // 状态落盘节流（毫秒）

const IDLE_STATE = {
  running: false,
  stopFlag: false,
  done: 0,        // 已处理（成功 + 失败）
  total: 0,
  failed: 0,
  interrupted: false,
  newWindow: false,
  startedAt: 0
};

let state = { ...IDLE_STATE };
let saveTimer = null;

/* ==================== 状态恢复 ====================
 * SW 每次启动都会重新执行本文件。若恢复出的状态仍标记 running，
 * 说明上一个任务循环已经随被回收的 SW 一起消失，标记为中断。
 */
const ready = (async () => {
  try {
    const { [STATE_KEY]: saved } = await chrome.storage.session.get(STATE_KEY);
    if (saved && typeof saved === 'object') {
      state = { ...IDLE_STATE, ...saved, stopFlag: false };
      if (state.running) {
        state.running = false;
        state.interrupted = true;
      }
    }
  } catch (e) {
    console.warn('[batch] 状态恢复失败：', e);
  }

  if (state.interrupted) {
    paintFinalBadge();
    setTimeout(() => {
      if (!state.running) chrome.action.setBadgeText({ text: '' });
    }, 3000);
  } else if (!state.running) {
    chrome.action.setBadgeText({ text: '' });
  }
})();

/* ==================== 消息入口 ==================== */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg)
    .then(sendResponse)
    .catch(e => sendResponse({ ok: false, msg: String((e && e.message) || e) }));
  return true; // 保持通道打开，走异步 sendResponse
});

async function handleMessage(msg) {
  await ready;

  switch (msg && msg.type) {
    case 'BATCH_OPEN': {
      const payload = (msg && msg.payload) || {};
      const urls = payload.urls;
      const delay = Math.max(0, parseInt(payload.delay, 10) || 0);
      const newWindow = !!payload.newWindow;

      if (state.running) return { ok: false, msg: '已有任务在执行' };
      if (!Array.isArray(urls) || !urls.length) return { ok: false, msg: '没有可打开的 URL' };
      if (urls.length > MAX_BATCH) {
        return { ok: false, msg: `单次最多打开 ${MAX_BATCH} 个 URL（本次 ${urls.length} 个）` };
      }

      startBatch({ urls, delay, newWindow }).catch(e =>
        console.error('[batch] 任务异常：', e)
      );
      return { ok: true, total: urls.length };
    }

    case 'BATCH_STOP':
      state.stopFlag = true;
      saveStateSoon();
      return { ok: true, running: state.running };

    case 'PROGRESS_QUERY':
      return {
        ok: true,
        running: state.running,
        done: state.done,
        total: state.total,
        failed: state.failed,
        interrupted: state.interrupted
      };

    case 'ACK_INTERRUPTED':
      state.interrupted = false;
      await saveState();
      return { ok: true };

    default:
      return { ok: false, msg: '未知指令' };
  }
}

/* ==================== 批量打开 ==================== */

async function startBatch({ urls, delay = 0, newWindow = false }) {
  state = {
    ...IDLE_STATE,
    running: true,
    total: urls.length,
    newWindow,
    startedAt: Date.now()
  };
  await saveState();
  updateBadge();

  let windowId = null;
  let pending = urls;

  if (newWindow) {
    // 新窗口模式：先建窗口，再按间隔把剩余标签页加进去（同样支持停止和失败统计）
    try {
      const win = await chrome.windows.create({ url: urls[0], focused: true });
      windowId = win && win.id != null ? win.id : null;
      state.done = 1;
      pending = urls.slice(1);
      updateBadge();
      saveStateSoon();
    } catch (e) {
      console.warn('[batch open] 新建窗口失败：', e && e.message);
      state.done = urls.length;
      state.failed = urls.length;
      await finishBatch();
      return;
    }
  }

  for (const url of pending) {
    if (state.stopFlag) break;

    try {
      const opts = { url, active: false };
      if (windowId != null) opts.windowId = windowId;
      await chrome.tabs.create(opts);
    } catch (e) {
      state.failed++;
      console.warn('[batch open] 打开失败：', url, e && e.message);
    }

    state.done++;
    updateBadge();
    saveStateSoon();
    if (delay > 0) await sleep(delay);
  }

  await finishBatch();
}

async function finishBatch() {
  state.running = false;
  state.stopFlag = false;

  clearTimeout(saveTimer);
  saveTimer = null;
  await saveState();

  paintFinalBadge();

  // 徽标保留 3 秒；期间若又开始了新任务则不再清空
  const stamp = state.done;
  setTimeout(() => {
    if (state.running || state.done !== stamp) return;
    chrome.action.setBadgeText({ text: '' });
    chrome.action.setTitle({ title: 'URL 提取器 Pro' });
  }, 3000);
}

/* ==================== 徽标 / 状态落盘 ==================== */

function updateBadge() {
  if (!state.running) return;
  const { done, total, failed } = state;
  chrome.action.setBadgeText({ text: total ? `${done}/${total}` : '' });
  chrome.action.setBadgeBackgroundColor({ color: failed ? '#ea4335' : '#1a73e8' });
  chrome.action.setTitle({
    title: `URL 提取器 Pro — 进行中 ${done}/${total}${failed ? `，失败 ${failed}` : ''}`
  });
}

function paintFinalBadge() {
  const { done, total, failed } = state;
  if (!total) {
    chrome.action.setBadgeText({ text: '' });
    return;
  }
  chrome.action.setBadgeText({ text: `${done}/${total}` });
  chrome.action.setBadgeBackgroundColor({ color: failed ? '#ea4335' : '#34a853' });
  chrome.action.setTitle({
    title: `URL 提取器 Pro — 结束 ${done}/${total}${failed ? `，失败 ${failed}` : ''}`
  });
}

function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveState();
  }, SAVE_THROTTLE);
}

async function saveState() {
  try {
    await chrome.storage.session.set({ [STATE_KEY]: state });
  } catch (e) {
    console.warn('[batch] 状态保存失败：', e);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));