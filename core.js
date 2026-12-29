/* ============================================================
 * URL 提取器 Pro — core.js
 * 纯函数层：不依赖 DOM 与 chrome API，可在 Node 下直接单元测试。
 * 浏览器中作为普通脚本先于 popup.js 加载，共享同一个全局作用域。
 * ============================================================ */

/* 去重时忽略的跟踪参数 */
const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'gclid', 'fbclid', 'msclkid', 'spm', 'from', 'ref'
];

// 只放行 http/https；chrome://、edge://、file://、data:、about: 等一律视为不可打开
function isInternal(url) {
  if (!url || typeof url !== 'string') return true;
  try {
    const { protocol } = new URL(url);
    return protocol !== 'http:' && protocol !== 'https:';
  } catch {
    return true;
  }
}

// 无斜杠的内置协议（about:、data: 等）
const BARE_SCHEMES = /^(about|data|javascript|mailto|blob|tel|view-source|chrome|edge|chrome-extension|chrome-untrusted|file):/i;

// 纯文本里的裸主机行：example.com、sub.example.co.uk、example.com:8080/x、localhost:3000
// 要求有 TLD 或 localhost，避免把随便一个英文单词当成域名；端口可省略
// 要求有 TLD、合法 IPv4 或 localhost，避免把随便一个英文单词当成域名；端口可省略
const BARE_HOST = /^(?:localhost|(?:[\w-]+\.)+[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:\/\S*)?$/i;

// 行尾常见标点：Markdown 括号、句号、逗号等，误入 URL 时要剔掉
const TRAILING_PUNCT = /[.,;:!?)\]}]+$/;

// 裸域名自动补协议。
// 只把「scheme://」形式和已知内置协议视为已带协议，
// 避免把 example.com:8080、localhost:3000 这类裸主机误判成协议，
// 也避免给 chrome:// 之类的内部地址补上 https:// 而绕过过滤。
function normalizeUrl(url) {
  url = (url || '').trim();
  if (!url) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || BARE_SCHEMES.test(url)) return url;
  return 'https://' + url;
}

// 规范化 URL 用于去重：去 hash、统一 www、去默认端口、去跟踪参数
function normalizeForDedupe(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if ((u.protocol === 'https:' && u.port === '443') ||
        (u.protocol === 'http:'  && u.port === '80')) u.port = '';
    if (u.hostname.startsWith('www.')) u.hostname = u.hostname.slice(4);
    TRACKING_PARAMS.forEach(k => u.searchParams.delete(k));
    return u.toString().replace(/\?$/, '').replace(/\/$/, '');
  } catch { return url; }
}

function dedupeList(items) {
  const seen = new Set();
  return items.filter(i => {
    const key = normalizeForDedupe(i.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 关键词筛选：匹配标题或 URL
function filterByKeyword(list, keyword) {
  const kw = (keyword || '').trim().toLowerCase();
  if (!kw) return list;
  // 列表可能来自 storage，单条脏数据（缺 url / 非字符串）不应该让整次渲染抛错
  return list.filter(i => {
    const url = String((i && i.url) || '').toLowerCase();
    const title = String((i && i.title) || '').toLowerCase();
    return url.includes(kw) || title.includes(kw);
  });
}

/* 相对时间：今天 14:30 / 昨天 09:05 / 3 天前 / 9/18 09:12 */
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const hm = d.toTimeString().slice(0, 5);

  // 按自然日比较，避免 23:50 的记录在 0 点时显示成 0 天前
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const thatStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((todayStart - thatStart) / 86400000);

  if (diffDays <= 0) return `今天 ${hm}`;
  if (diffDays === 1) return `昨天 ${hm}`;
  if (diffDays < 7) return `${diffDays} 天前`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// 解析输入：兼容本插件导出的 JSON、纯 URL 数组、以及纯文本
function parseInput(text) {
  text = (text || '').trim();
  if (!text) return [];

  // 1) 尝试 JSON：支持本插件导出格式，也支持纯数组 ["url1","url2"]
  try {
    const data = JSON.parse(text);
    const arr = Array.isArray(data) ? data : data.urls;
    if (Array.isArray(arr)) {
      return arr
        .map(i => typeof i === 'string' ? { url: i } : i)
        .filter(i => i && i.url && !isInternal(normalizeUrl(i.url)))
        .map(i => ({ title: i.title || '', url: normalizeUrl(i.url) }));
    }
  } catch { /* 非 JSON，按纯文本处理 */ }

  // 2) 按行解析：识别行内 URL，或裸域名自动补协议
  const result = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const m = s.match(/https?:\/\/[^\s'"<>]+/gi);
    if (m) {
      // 同一行可能有多个 URL，逐个取出，避免只保留第一个
      for (const hit of m) {
        const url = hit.replace(TRAILING_PUNCT, '');
        if (!isInternal(url)) result.push({ title: '', url });
      }
      continue;
    }
    // 裸主机同样剔掉行尾标点，保持与上面 URL 分支一致
    const bare = s.replace(TRAILING_PUNCT, '');
    if (BARE_HOST.test(bare)) {
      const url = 'https://' + bare;
      if (!isInternal(url)) result.push({ title: '', url });
    }
  }
  return result;
}

/**
 * 规划重复标签页清理。
 * 规则：
 *  - 只考虑 http/https 标签页，内部页面与空白页跳过
 *  - 规范化后 URL 相同的标签页视为重复
 *  - 每组优先保留当前活动标签页，否则保留第一个
 *  - 固定（pinned）标签页不会被关闭
 * @param {Array} tabs chrome.tabs.query 的结果
 * @param {number} activeTabId 优先保留的标签页 id
 * @returns {{closeIds:number[], details:Array<{url:string,closed:number}>, pinnedSkipped:number}}
 */
function planTabCleanup(tabs, activeTabId) {
  const groups = new Map();
  for (const t of tabs || []) {
    if (!t || typeof t.id !== 'number') continue;
    if (isInternal(t.url)) continue;
    const key = normalizeForDedupe(t.url);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const closeIds = [];
  const details = [];
  let pinnedSkipped = 0;

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keeper = group.find(t => t.id === activeTabId) || group[0];
    const extras = group.filter(t => t.id !== keeper.id);
    const closable = extras.filter(t => !t.pinned);
    pinnedSkipped += extras.length - closable.length;
    if (!closable.length) continue;
    closeIds.push(...closable.map(t => t.id));
    details.push({ url: keeper.url, closed: closable.length });
  }

  return { closeIds, details, pinnedSkipped };
}

// 提示文案里用的短 URL
function shortUrl(url, max = 64) {
  const s = String(url || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/* Node 下导出供单元测试使用；浏览器里 module 未定义，这段会被跳过 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TRACKING_PARAMS,
    isInternal,
    normalizeUrl,
    normalizeForDedupe,
    dedupeList,
    filterByKeyword,
    fmtTime,
    parseInput,
    planTabCleanup,
    shortUrl
  };
}
