/* ============================================================
 * core.js 单元测试（node --test tests/）
 * 只覆盖纯函数，不依赖浏览器环境。
 * ============================================================ */

const test = require('node:test');
const assert = require('node:assert');

const {
  isInternal,
  normalizeUrl,
  normalizeForDedupe,
  dedupeList,
  filterByKeyword,
  fmtTime,
  parseInput,
  planTabCleanup,
  shortUrl
} = require('../core.js');

test('isInternal 只放行 http/https', () => {
  assert.strictEqual(isInternal('https://example.com/a'), false);
  assert.strictEqual(isInternal('http://example.com'), false);
  assert.strictEqual(isInternal('HTTPS://EXAMPLE.COM'), false);
  for (const bad of ['chrome://newtab/', 'edge://settings', 'file:///C:/x.txt',
                     'about:blank', 'data:text/html,hi', 'javascript:void(0)',
                     'view-source:https://a.com', '', null, undefined, 'not a url']) {
    assert.strictEqual(isInternal(bad), true, `应判为内部地址: ${bad}`);
  }
});

test('normalizeUrl 给裸域名补协议', () => {
  assert.strictEqual(normalizeUrl('example.com/a'), 'https://example.com/a');
  assert.strictEqual(normalizeUrl('  http://a.com  '), 'http://a.com');
  assert.strictEqual(normalizeUrl(''), '');
  assert.strictEqual(normalizeUrl(null), '');
});

test('normalizeUrl 区分裸主机与真实协议', () => {
  // 带端口的主机名不是协议，要继续补 https://
  assert.strictEqual(normalizeUrl('localhost:3000'), 'https://localhost:3000');
  assert.strictEqual(normalizeUrl('127.0.0.1:8080/x'), 'https://127.0.0.1:8080/x');
  assert.strictEqual(normalizeUrl('example.com:8080/path'), 'https://example.com:8080/path');
  // 真实协议原样返回，不补 https://，以免绕过内部地址过滤
  assert.strictEqual(normalizeUrl('chrome://newtab/'), 'chrome://newtab/');
  assert.strictEqual(normalizeUrl('about:blank'), 'about:blank');
  assert.strictEqual(normalizeUrl('data:text/html,hi'), 'data:text/html,hi');
  assert.strictEqual(normalizeUrl('file:///C:/x.txt'), 'file:///C:/x.txt');
  assert.strictEqual(normalizeUrl('view-source:https://a.com'), 'view-source:https://a.com');
  // 关键回归：补协议之后，内部地址仍必须被判为不可打开
  assert.strictEqual(isInternal(normalizeUrl('chrome://x')), true);
  assert.strictEqual(isInternal(normalizeUrl('example.com')), false);
});

test('normalizeForDedupe 去掉 hash、www、默认端口与跟踪参数', () => {
  assert.strictEqual(normalizeForDedupe('https://www.a.com:443/p?utm_source=x#f'), 'https://a.com/p');
  assert.strictEqual(normalizeForDedupe('http://a.com:80/'), 'http://a.com');
  assert.strictEqual(normalizeForDedupe('https://a.com/p?gclid=1&fbclid=2&keep=3'), 'https://a.com/p?keep=3');
  assert.strictEqual(normalizeForDedupe('https://a.com/p?msclkid=9&spm=1&ref=2&from=3'), 'https://a.com/p');
  // 保留非跟踪参数
  assert.strictEqual(normalizeForDedupe('https://a.com/p?a=1&b=2'), 'https://a.com/p?a=1&b=2');
  // 非法输入原样返回，不抛异常
  assert.strictEqual(normalizeForDedupe('not a url'), 'not a url');
});

test('dedupeList 按规范化结果去重并保留首个', () => {
  const out = dedupeList([
    { url: 'https://www.a.com/p?utm_source=1', title: 'first' },
    { url: 'https://a.com/p', title: 'second' },
    { url: 'https://b.com' }
  ]);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0].title, 'first');
  assert.deepStrictEqual(out.map(i => i.url), ['https://www.a.com/p?utm_source=1', 'https://b.com']);
});

test('filterByKeyword 匹配 URL 与标题，空关键词不过滤', () => {
  const list = [
    { url: 'https://a.com/x', title: 'Alpha' },
    { url: 'https://b.com/y', title: 'Beta' }
  ];
  assert.strictEqual(filterByKeyword(list, '').length, 2);
  assert.strictEqual(filterByKeyword(list, '   ').length, 2);
  assert.deepStrictEqual(filterByKeyword(list, 'alpha').map(i => i.url), ['https://a.com/x']);
  assert.deepStrictEqual(filterByKeyword(list, 'B.COM').map(i => i.url), ['https://b.com/y']);
  assert.strictEqual(filterByKeyword(list, 'zzz').length, 0);

  // 列表可能来自 storage，脏数据不应该让筛选抛错
  const dirty = [{ url: 'https://a.com', title: 'A' }, null, {}, { title: 'no url' }];
  assert.deepStrictEqual(filterByKeyword(dirty, 'a.com').map(i => i && i.url), ['https://a.com']);
  assert.strictEqual(filterByKeyword(dirty, '').length, 4);
});

test('fmtTime 按自然日显示今天/昨天/N 天前', () => {
  const now = new Date();
  assert.ok(fmtTime(now.getTime()).startsWith('今天'));
  assert.strictEqual(fmtTime(0), '');

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 10).getTime();
  assert.ok(fmtTime(startOfToday).startsWith('今天'), '当天 0 点后不应显示为 N 天前');

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 9, 5).getTime();
  assert.ok(fmtTime(yesterday).startsWith('昨天'), fmtTime(yesterday));

  const threeDays = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3).getTime();
  assert.strictEqual(fmtTime(threeDays), '3 天前');

  const old = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30, 8, 0).getTime();
  assert.match(fmtTime(old), /^\d+\/\d+ \d{2}:\d{2}$/);
});

test('parseInput 解析 JSON 导出格式与纯数组', () => {
  const exported = JSON.stringify({
    exportTime: 'x', count: 1,
    urls: [{ title: 't', url: 'https://a.com' }]
  });
  assert.deepStrictEqual(parseInput(exported).map(i => i.url), ['https://a.com']);

  const array = JSON.stringify(['https://a.com', { title: 'b', url: 'b.com' }]);
  const out = parseInput(array);
  assert.deepStrictEqual(out.map(i => i.url), ['https://a.com', 'https://b.com']);
  assert.strictEqual(out[1].title, 'b');

  // JSON 里的内部地址被过滤
  assert.deepStrictEqual(parseInput(JSON.stringify(['chrome://x', 'https://ok.com'])).map(i => i.url),
    ['https://ok.com']);
});

test('parseInput 解析纯文本：逐行、同一行多个、裸域名、行尾标点', () => {
  assert.deepStrictEqual(parseInput('https://a.com/x\nb.com\n\njunk\nchrome://settings').map(i => i.url),
    ['https://a.com/x', 'https://b.com']);

  assert.deepStrictEqual(parseInput('见 https://a.com/x, 以及 https://b.com/y.').map(i => i.url),
    ['https://a.com/x', 'https://b.com/y']);

  assert.deepStrictEqual(parseInput('a https://x.com/1 https://y.com/2 chrome://zzz https://z.com/3').map(i => i.url),
    ['https://x.com/1', 'https://y.com/2', 'https://z.com/3']);

  assert.deepStrictEqual(parseInput(''), []);
  assert.deepStrictEqual(parseInput('   '), []);
});

test('parseInput 支持带端口的裸主机与行尾括号', () => {
  // 端口不能把裸主机挡在门外（截图里复制出来的常是 host:port）
  assert.deepStrictEqual(parseInput('example.com:8080/x').map(i => i.url),
    ['https://example.com:8080/x']);
  assert.deepStrictEqual(parseInput('localhost:3000').map(i => i.url),
    ['https://localhost:3000']);
  assert.deepStrictEqual(parseInput('127.0.0.1:8080').map(i => i.url),
    ['https://127.0.0.1:8080']);

  // 行尾括号（Markdown 链接常见）不应被吃进 URL
  assert.deepStrictEqual(parseInput('见 (https://a.com/x) 结尾').map(i => i.url),
    ['https://a.com/x']);

  // 单个英文单词不是域名，不能被当成 URL
  // 裸主机行尾标点同样要剔掉
  assert.deepStrictEqual(parseInput('example.com:8080/x,').map(i => i.url),
    ['https://example.com:8080/x']);
  assert.deepStrictEqual(parseInput('hello'), []);
  assert.deepStrictEqual(parseInput('一些中文备注'), []);
});

test('planTabCleanup 合并重复标签页，优先保留活动页', () => {
  const tabs = [
    { id: 1, url: 'https://a.com/x', active: true },
    { id: 2, url: 'https://www.a.com/x?utm_source=t' },
    { id: 3, url: 'https://b.com' },
    { id: 4, url: 'https://b.com' },
    { id: 5, url: 'chrome://newtab/' },
    { id: 6, url: 'https://c.com' }
  ];
  const plan = planTabCleanup(tabs, 1);
  assert.deepStrictEqual(plan.closeIds, [2, 4]);
  assert.strictEqual(plan.details.length, 2);
  assert.strictEqual(plan.pinnedSkipped, 0);
  assert.strictEqual(plan.details[0].url, 'https://a.com/x');
});

test('planTabCleanup 不关闭固定标签页', () => {
  const tabs = [
    { id: 1, url: 'https://a.com' },
    { id: 2, url: 'https://a.com', pinned: true }
  ];
  const plan = planTabCleanup(tabs, 99);
  assert.deepStrictEqual(plan.closeIds, []);
  assert.strictEqual(plan.pinnedSkipped, 1);
});

test('planTabCleanup 忽略内部页面、无 id 项与不同协议', () => {
  assert.deepStrictEqual(planTabCleanup(null, -1).closeIds, []);
  assert.deepStrictEqual(planTabCleanup([], -1).closeIds, []);
  assert.deepStrictEqual(
    planTabCleanup([{ id: 1, url: 'https://c.com' }, { id: 2, url: 'chrome://x' }], -1).closeIds, []);
  // 缺少 id 的条目跳过，不参与保留判断
  assert.deepStrictEqual(
    planTabCleanup([{ url: 'https://a.com' }, { id: 1, url: 'https://a.com' }, { id: 2, url: 'https://a.com' }], -1).closeIds,
    [2]);
  // http 与 https 不视为同一页面，避免误关
  assert.deepStrictEqual(
    planTabCleanup([{ id: 1, url: 'http://a.com' }, { id: 2, url: 'https://a.com' }], -1).closeIds, []);
});

test('shortUrl 超长截断', () => {
  assert.strictEqual(shortUrl('https://a.com'), 'https://a.com');
  const long = 'https://a.com/' + 'x'.repeat(100);
  const out = shortUrl(long, 20);
  assert.strictEqual(out.length, 20);
  assert.ok(out.endsWith('…'));
});
