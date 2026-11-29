'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { start } = require('../server.js');

const DAY = 86400000;

test('注册、每日新卡、调度、撤销、多用户隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anki-'));
  let now = Date.UTC(2026, 10, 29, 10, 0, 0);
  const app = await start({ port: 0, dbPath: path.join(dir, 'app.db'), clock: () => now });
  const base = `http://127.0.0.1:${app.port}`;
  const client = () => {
    let cookie = '';
    return async (p, body) => {
      const res = await fetch(base + p, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', 'X-TZ-Offset': '-60', cookie },
        body: body && JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json() };
    };
  };
  try {
    const a = client();
    assert.strictEqual((await a('/api/overview')).status, 401);
    assert.strictEqual((await a('/api/register', { username: 'a', password: '123456' })).status, 400);
    assert.strictEqual((await a('/api/register', { username: 'alice', password: '123456' })).status, 200);
    assert.strictEqual((await client()('/api/register', { username: 'Alice', password: '123456' })).status, 409);
    assert.strictEqual((await client()('/api/login', { username: 'alice', password: 'wrong!!' })).status, 401);

    let o = (await a('/api/overview')).data;
    assert.strictEqual(o.total, 5592);
    assert.deepStrictEqual(o.skills.map((s) => [s.new, s.learn, s.review]), [[15, 0, 0], [15, 0, 0], [15, 0, 0], [15, 0, 0]]);

    // 第一张新卡：评“良好”进入学习（10 分钟），撤销后回到新卡
    let r = (await a('/api/next?skill=0')).data;
    const first = r.card.note;
    assert.strictEqual(r.card.kind, 'new');
    assert.strictEqual(r.card.intervals[1], '1分钟');
    assert.strictEqual(r.card.intervals[3], '10分钟');
    r = (await a('/api/answer', { note: first, skill: 0, rating: 3 })).data;
    assert.deepStrictEqual([r.counts.new, r.counts.learn], [14, 1]);
    assert.notStrictEqual(r.card.note, first);
    r = (await a('/api/undo', { skill: 0 })).data;
    assert.strictEqual(r.card.note, first);
    assert.deepStrictEqual([r.card.kind, r.counts.new, r.counts.learn], ['new', 15, 0]);

    // 把今天 15 张新卡全部评“简单” → 直接毕业，今天完成
    const seen = new Set();
    for (let i = 0; i < 15; i++) {
      r = (await a('/api/next?skill=0')).data;
      assert.strictEqual(r.card.kind, 'new');
      seen.add(r.card.note);
      r = (await a('/api/answer', { note: r.card.note, skill: 0, rating: 4 })).data;
    }
    assert.strictEqual(seen.size, 15);
    assert.strictEqual(r.card, null);
    assert.deepStrictEqual([r.counts.new, r.counts.learn, r.counts.review, r.counts.seen], [0, 0, 0, 15]);

    // 学习中的卡：评“重来”后当天还会再出现
    r = (await a('/api/next?skill=1')).data;
    const again = r.card.note;
    r = (await a('/api/answer', { note: again, skill: 1, rating: 1 })).data;
    assert.strictEqual(r.counts.learn, 1);

    // 其他牌组和其他用户互不影响
    o = (await a('/api/overview')).data;
    assert.deepStrictEqual(o.skills.map((s) => s.new), [0, 14, 15, 15]);
    assert.strictEqual(o.streak, 1);
    assert.strictEqual(o.history[o.today], 16);
    const b = client();
    await b('/api/register', { username: 'bob', password: 'abcdef' });
    assert.deepStrictEqual((await b('/api/overview')).data.skills.map((s) => s.new), [15, 15, 15, 15]);
    assert.strictEqual((await b('/api/next?skill=0')).data.card.note, first);

    // 第二天：又有 15 张新卡；30 天后：之前的卡到期复习，且先于新卡出现
    now += DAY;
    r = (await a('/api/next?skill=0')).data;
    assert.deepStrictEqual([r.counts.new, r.counts.review, r.card.kind], [15, 0, 'new']);
    assert.ok(!seen.has(r.card.note));
    now += 30 * DAY;
    r = (await a('/api/next?skill=0')).data;
    assert.strictEqual(r.counts.review, 15);
    assert.strictEqual(r.card.kind, 'review');
    assert.ok(seen.has(r.card.note));
    r = (await a('/api/answer', { note: r.card.note, skill: 0, rating: 3 })).data;
    assert.strictEqual(r.counts.review, 14);
    assert.strictEqual((await a('/api/overview')).data.streak, 1);

    // 网络超时后重发同一次答题（相同 req）不会重复计分
    r = (await a('/api/next?skill=2')).data;
    const dup = { note: r.card.note, skill: 2, rating: 3, req: 'same-request-1' };
    const once = (await a('/api/answer', dup)).data;
    const twice = (await a('/api/answer', dup)).data;
    assert.deepStrictEqual(twice, once);
    assert.strictEqual(once.counts.seen, 1);

    // 新卡顺序：默认四个牌组相同；随机时各牌组不同且每次打开一致；跟随阅读时只出阅读学过的词
    const c = client();
    await c('/api/register', { username: 'carol', password: 'abcdef' });
    const firstOf = async (s) => (await c('/api/next?skill=' + s)).data.card.note;
    assert.deepStrictEqual([await firstOf(0), await firstOf(1), await firstOf(3)], [first, first, first]);
    o = (await c('/api/settings', { newOrder: 'shuffle' })).data;
    assert.deepStrictEqual([o.user.newOrder, o.user.newPerDay], ['shuffle', 15]);
    const picks = [await firstOf(0), await firstOf(1), await firstOf(2), await firstOf(3)];
    assert.strictEqual(new Set(picks).size, 4);
    assert.strictEqual(await firstOf(1), picks[1]);
    o = (await c('/api/settings', { newOrder: 'follow' })).data;
    assert.deepStrictEqual(o.skills.map((s) => s.new), [15, 0, 0, 0]);
    assert.strictEqual((await c('/api/next?skill=1')).data.card, null);
    await c('/api/answer', { note: first, skill: 0, rating: 4 });
    r = (await c('/api/next?skill=1')).data;
    assert.deepStrictEqual([r.card.note, r.counts.new], [first, 1]);
    assert.strictEqual((await c('/api/settings', { newOrder: 'bogus' })).status, 400);

    // 单词浏览页的已学标记：carol 只在阅读（第 1 位）学过第一个词
    assert.deepStrictEqual((await c('/api/progress')).data.seen, [[first, 1]]);

    // 设置 & 退出
    o = (await a('/api/settings', { newPerDay: 20 })).data;
    assert.strictEqual(o.skills[3].new, 20);
    assert.strictEqual((await a('/api/answer', { note: 123, skill: 0, rating: 3 })).status, 400);
    await a('/api/logout', {});
    assert.strictEqual((await a('/api/overview')).status, 401);

    const notes = await fetch(base + '/data/notes.json');
    assert.strictEqual((await notes.json()).notes.length, 5592);
    // media/ 不在仓库里（太大），CI 上没有就跳过音频的 Range 检查
    if (fs.existsSync(path.join(__dirname, '..', 'media', 'it_58c31dc352945eff.mp3'))) {
      const range = await fetch(base + '/media/it_58c31dc352945eff.mp3', { headers: { Range: 'bytes=0-99' } });
      assert.strictEqual(range.status, 206);
      assert.strictEqual((await range.arrayBuffer()).byteLength, 100);
    }
    assert.strictEqual((await fetch(base + '/..%2fserver.js')).status, 403);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
