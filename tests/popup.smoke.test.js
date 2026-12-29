/* ============================================================
 * popup.js 冒烟测试
 * 用最小 DOM / chrome API 桩把真实的 core.js + popup.js 跑起来，
 * 验证提取、清理重复标签页、跳过已打开、撤销、筛选这几条链路。
 * 不覆盖浏览器渲染细节，只覆盖交互逻辑与数据流转。
 * ============================================================ */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const DIR = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(DIR, 'popup.html'), 'utf8');

function makeEl(tag = 'div') {
  let text = '';
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    handlers: {},
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    title: '',
    className: '',
    href: '',
    // 真实 DOM 追加 DocumentFragment 会把它的子节点摊平到父节点
    appendChild(child) {
      if (child && child.__isFragment) {
        this.children.push(...child.children);
        child.children.length = 0;
        return child;
      }
      this.children.push(child);
      return child;
    },
    append(...nodes) { this.children.push(...nodes); },
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
    async click() { for (const fn of this.handlers.click || []) await fn({ preventDefault() {} }); },
    async dispatch(type, ev = {}) { for (const fn of this.handlers[type] || []) await fn(ev); }
  };
  // 真实 DOM 里给 textContent 赋值会清空子节点，桩必须照做
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(v) { text = String(v); this.children.length = 0; }
  });
  return el;
}

function buildContext({
  tabs = [],
  history = [],
  confirmAnswer = true,
  historyGranted = true,        // chrome.permissions.contains 的结果
  historyRequestResult = true,  // chrome.permissions.request 的结果
  // 模拟 storage 里已有的会话数据与偏好，用于验证恢复顺序
  savedUrls = [],
  savedInput = '',
  prefs = {}
} = {}) {
  const ids = [...HTML.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
  const elements = new Map(ids.map(id => [id, makeEl('div')]));

  const state = {
    removedTabIds: [],
    batchPayloads: [],
    historyQueries: [],
    confirmMessages: [],
    storeWrite: {},
    prefsWrite: {}
  };

  state.historyGranted = historyGranted;
  state.historyRequestResult = historyRequestResult;
  state.permissionRequests = [];
  state.savedUrls = savedUrls;
  state.savedInput = savedInput;
  state.prefs = prefs;

  const document = {
    visibilityState: 'visible',
    getElementById: id => elements.get(id),
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => { const f = makeEl('fragment'); f.__isFragment = true; return f; },
    addEventListener() {}
  };

  const chrome = {
    storage: {
      session: {
        get: async () => ({ savedUrls: state.savedUrls, savedInput: state.savedInput }),
        set: async obj => { Object.assign(state.storeWrite, obj); }
      },
      local: {
        get: async defaults => Object.assign({}, defaults, state.prefs),
        set: async obj => { Object.assign(state.prefsWrite, obj); }
      }
    },
    tabs: {
      query: async () => state.tabs,
      create: async () => ({}),
      remove: async list => { state.removedTabIds.push(...[].concat(list)); }
    },
    history: {
      search: async q => { state.historyQueries.push(q); return state.history; }
    },
    permissions: {
      contains: async req => {
        state.permissionQueries = state.permissionQueries || [];
        state.permissionQueries.push(req);
        return state.historyGranted;
      },
      request: async req => {
        state.permissionRequests.push(req);
        if (state.historyRequestResult) state.historyGranted = true;
        return state.historyRequestResult;
      }
    },
    runtime: {
      lastError: null,
      sendMessage: (msg, cb) => {
        if (msg.type === 'BATCH_OPEN') {
          state.batchPayloads.push(msg.payload);
          cb({ ok: true, total: msg.payload.urls.length });
        } else if (msg.type === 'PROGRESS_QUERY') {
          cb({ ok: true, running: false, done: 0, total: 0, failed: 0, interrupted: false });
        } else {
          cb({ ok: true });
        }
      }
    }
  };

  const context = vm.createContext({
    document,
    chrome,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    confirm: msg => { state.confirmMessages.push(msg); return confirmAnswer; },
    alert: () => {},
    console,
    URL,
    Blob: class {},
    TextDecoder,
    requestAnimationFrame: fn => fn(),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,      // 不让进度轮询真的跑起来
    clearInterval: () => {},
    queueMicrotask
  });

  context.__state = state;
  context.__elements = elements;

  vm.runInContext(fs.readFileSync(path.join(DIR, 'core.js'), 'utf8'), context, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(DIR, 'popup.js'), 'utf8'), context, { filename: 'popup.js' });

  const read = expr => vm.runInContext(expr, context);
  const wait = ms => new Promise(r => setTimeout(r, ms));

  return { context, read, wait, state, elements, ech: (expr) => vm.runInContext(expr, context) };
}

async function boot(opts) {
  const ctx = buildContext(opts);
  await ctx.wait(20);                 // 等 init() 完成
  return ctx;
}

test('提取标签页写入列表并激活撤销', async () => {
  const ctx = await boot();
  ctx.state.tabs = [
    { id: 1, url: 'https://a.com/x', title: 'A', active: true },
    { id: 2, url: 'https://a.com/x', title: 'A dup' },
    { id: 3, url: 'chrome://newtab/', title: 'New tab' }
  ];
  await ctx.elements.get('extract').click();

  assert.strictEqual(ctx.read('allUrls.length'), 2, '内部页面应被过滤');
  assert.strictEqual(ctx.read('undoSnap !== null'), true, '提取后应可撤销');
  assert.strictEqual(ctx.elements.get('undo').disabled, false);
  assert.strictEqual(ctx.elements.get('url-list').children.length, 2, '列表应渲染出 2 条');
});

test('撤销把列表还原到提取之前', async () => {
  const ctx = await boot();
  ctx.state.tabs = [{ id: 1, url: 'https://a.com', title: 'A' }];
  await ctx.elements.get('extract').click();
  assert.strictEqual(ctx.read('allUrls.length'), 1);

  ctx.state.tabs = [{ id: 1, url: 'https://a.com', title: 'A' }, { id: 2, url: 'https://b.com', title: 'B' }];
  await ctx.elements.get('extract').click();
  assert.strictEqual(ctx.read('allUrls.length'), 2);

  await ctx.elements.get('undo').click();
  assert.strictEqual(ctx.read('allUrls.length'), 1, '撤销后应回到上一次的 1 条');
  assert.strictEqual(ctx.read('undoSnap === null'), true, '一级撤销用掉后应清空');
  assert.strictEqual(ctx.elements.get('undo').disabled, true);
});

test('清理重复标签页只关闭多余项并保留活动页', async () => {
  const ctx = await boot();
  ctx.state.tabs = [
    { id: 10, url: 'https://a.com/x', active: true },
    { id: 11, url: 'https://www.a.com/x?utm_source=t' },
    { id: 12, url: 'https://b.com' },
    { id: 13, url: 'https://b.com', pinned: true },
    { id: 14, url: 'chrome://newtab/' }
  ];
  await ctx.elements.get('cleanup').click();

  assert.strictEqual(ctx.state.confirmMessages.length, 1, '应先弹确认');
  assert.deepStrictEqual(ctx.state.removedTabIds, [11], '应关闭 a.com 的重复项，固定页不动');
  assert.match(ctx.elements.get('status').textContent, /已关闭 1 个重复标签页/);
});

test('清理时无重复则不调用 remove', async () => {
  const ctx = await boot();
  ctx.state.tabs = [
    { id: 1, url: 'https://a.com' },
    { id: 2, url: 'https://b.com' }
  ];
  await ctx.elements.get('cleanup').click();
  assert.deepStrictEqual(ctx.state.removedTabIds, []);
  assert.match(ctx.elements.get('status').textContent, /没有可清理的重复标签页/);
});

test('批量打开默认跳过已经打开的 URL', async () => {
  const ctx = await boot();
  ctx.elements.get('open-source').value = 'input';
  ctx.elements.get('skipOpen').checked = true;
  ctx.elements.get('input-area').value = 'https://open.com/a\nhttps://new.com/b\nopen.com/a?utm_source=x';
  ctx.state.tabs = [{ id: 1, url: 'https://open.com/a' }];

  await ctx.elements.get('open').click();

  assert.strictEqual(ctx.state.batchPayloads.length, 1);
  assert.deepStrictEqual([...ctx.state.batchPayloads[0].urls], ['https://new.com/b'],
    '已打开的、以及去重后重复的都不应提交');
  assert.match(ctx.elements.get('status').textContent, /跳过 2 个已打开/);
});

test('全部已打开时不下发任务', async () => {
  const ctx = await boot();
  ctx.elements.get('input-area').value = 'https://open.com/a';
  ctx.state.tabs = [{ id: 1, url: 'https://open.com/a' }];
  await ctx.elements.get('open').click();
  assert.strictEqual(ctx.state.batchPayloads.length, 0);
  assert.match(ctx.elements.get('status').textContent, /都已经在标签页里打开着/);
});

test('清空输入框：确认后清空并写回会话', async () => {
  const ctx = await boot({ confirmAnswer: true });
  ctx.elements.get('input-area').value = 'https://a.com\nhttps://b.com';
  await ctx.elements.get('clear-input').click();
  assert.strictEqual(ctx.state.confirmMessages.length, 1, '非空应先弹确认');
  assert.strictEqual(ctx.elements.get('input-area').value, '');
  assert.match(ctx.elements.get('status').textContent, /已清空输入框/);
  assert.strictEqual(ctx.state.storeWrite.savedInput, '');
});

test('清空输入框：取消时保留原内容', async () => {
  const ctx = await boot({ confirmAnswer: false });
  ctx.elements.get('input-area').value = 'https://a.com';
  await ctx.elements.get('clear-input').click();
  assert.strictEqual(ctx.elements.get('input-area').value, 'https://a.com');
  assert.match(ctx.elements.get('status').textContent, /已取消清空/);
});

test('清空输入框：本来就是空的直接提示', async () => {
  const ctx = await boot({ confirmAnswer: true });
  await ctx.elements.get('clear-input').click();
  assert.strictEqual(ctx.state.confirmMessages.length, 0, '空内容不应弹确认');
  assert.match(ctx.elements.get('status').textContent, /输入框已经是空的/);
});

test('关闭跳过已打开后原样下发', async () => {
  const ctx = await boot();
  ctx.elements.get('skipOpen').checked = false;
  ctx.elements.get('input-area').value = 'https://open.com/a';
  ctx.state.tabs = [{ id: 1, url: 'https://open.com/a' }];
  await ctx.elements.get('open').click();
  assert.deepStrictEqual([...ctx.state.batchPayloads[0].urls], ['https://open.com/a']);
});

test('筛选走缓存且不改变原始数据', async () => {
  const ctx = await boot();
  ctx.state.tabs = [
    { id: 1, url: 'https://a.com/x', title: 'Alpha' },
    { id: 2, url: 'https://b.com/y', title: 'Beta' }
  ];
  await ctx.elements.get('extract').click();

  ctx.elements.get('dedupe').checked = true;
  await ctx.elements.get('dedupe').dispatch('change');
  const versionAfterFirstDedupe = ctx.read('dedupeCache.version');
  assert.strictEqual(versionAfterFirstDedupe, ctx.read('dataVersion'));

  // 同一版本再取一次应命中缓存，不重新计算
  const cached = ctx.read('getDeduped()');
  assert.strictEqual(ctx.read('getDeduped()'), cached, '同版本应返回同一个缓存数组');

  ctx.elements.get('filter').value = 'beta';
  await ctx.elements.get('filter').dispatch('input');
  await ctx.wait(220);               // 等筛选防抖

  assert.strictEqual(ctx.elements.get('url-list').children.length, 1, '筛选后只显示 1 条');
  assert.strictEqual(ctx.read('allUrls.length'), 2, '筛选不应改动原始数据');

  // 数据变化后缓存必须失效
  ctx.state.tabs = [{ id: 1, url: 'https://c.com', title: 'Gamma' }];
  await ctx.elements.get('extract').click();
  assert.notStrictEqual(ctx.read('dedupeCache.version'), versionAfterFirstDedupe);
});

test('历史合并去重并可通过撤销回退', async () => {
  const ctx = await boot();
  ctx.state.tabs = [{ id: 1, url: 'https://a.com', title: 'A' }];
  await ctx.elements.get('extract').click();

  ctx.state.history = [
    { url: 'https://a.com', title: 'A again', visitCount: 3, lastVisitTime: Date.now() },
    { url: 'https://b.com', title: 'B', visitCount: 1, lastVisitTime: Date.now() }
  ];
  ctx.elements.get('hist-merge').checked = true;
  await ctx.elements.get('hist-btn').click();

  assert.strictEqual(ctx.read('allUrls.length'), 2, '历史里重复的 a.com 应被排除');
  await ctx.elements.get('undo').click();
  assert.strictEqual(ctx.read('allUrls.length'), 1, '撤销应回到合并之前');
});

test('已授权时不再申请历史权限，直接读取', async () => {
  const ctx = await boot({ historyGranted: true });
  ctx.state.history = [{ url: 'https://h.com', title: 'H', visitCount: 1, lastVisitTime: Date.now() }];
  await ctx.elements.get('hist-btn').click();
  assert.strictEqual(ctx.state.permissionRequests.length, 0, '已授权就不该再弹授权框');
  assert.strictEqual(ctx.state.historyQueries.length, 1);
  assert.strictEqual(ctx.read('allUrls.length'), 1);
});

test('未授权时先申请，授权后继续读取历史', async () => {
  const ctx = await boot({ historyGranted: false, historyRequestResult: true });
  ctx.state.history = [{ url: 'https://h.com', title: 'H', visitCount: 1, lastVisitTime: Date.now() }];
  await ctx.elements.get('hist-btn').click();
  assert.strictEqual(ctx.state.permissionRequests.length, 1, '应先发起授权申请');
  assert.deepStrictEqual([...ctx.state.permissionRequests[0].permissions], ['history']);
  assert.strictEqual(ctx.state.historyQueries.length, 1, '授权后应继续读取');
  assert.strictEqual(ctx.read('allUrls.length'), 1);
});

test('拒绝历史权限时不读取历史也不改列表', async () => {
  const ctx = await boot({ historyGranted: false, historyRequestResult: false });
  ctx.state.history = [{ url: 'https://h.com', title: 'H', visitCount: 1, lastVisitTime: Date.now() }];
  await ctx.elements.get('hist-btn').click();
  assert.strictEqual(ctx.state.permissionRequests.length, 1);
  assert.strictEqual(ctx.state.historyQueries.length, 0, '未授权不应调用 chrome.history.search');
  assert.strictEqual(ctx.read('allUrls.length'), 0);
  assert.match(ctx.elements.get('status').textContent, /未授予浏览记录权限/);
});

test('恢复会话时先应用去重偏好再渲染', async () => {
  const ctx = await boot({
    savedUrls: [
      { title: 'A', url: 'https://a.com/x' },
      { title: 'A dup', url: 'https://www.a.com/x?utm_source=t' },
      { title: 'B', url: 'https://b.com' }
    ],
    prefs: { dedupe: true }
  });
  assert.strictEqual(ctx.read('allUrls.length'), 3, '原始数据应保留 3 条');
  assert.strictEqual(ctx.elements.get('dedupe').checked, true, '去重偏好应已恢复');
  assert.strictEqual(ctx.elements.get('url-list').children.length, 2,
    '列表必须按去重后的结果渲染，而不是先渲染再去重');
  assert.match(ctx.elements.get('count-hint').textContent, /去重后 2/);
});
