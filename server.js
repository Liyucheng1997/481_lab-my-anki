'use strict';
/**
 * 网页版 Anki：账号 + 每人独立的学习进度 + FSRS 调度（与桌面版 Anki 的默认设置一致：
 * 学习步长 1分/10分、重学 10分、期望记忆率 90%、每个牌组每天 15 张新卡、凌晨 4 点换日）。
 *
 * 卡片 = (单词 note, 技能 skill)。skill: 0 阅读 / 1 口语 / 2 写作 / 3 听力。
 * 没学过的卡片不占数据库行；第一次作答时才写入 cards 表。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { fsrs, generatorParameters, createEmptyCard, State } = require('ts-fsrs');

const ROOT = __dirname;
const DAY = 86400000;
const ROLLOVER = 4 * 3600000; // 凌晨 4 点算新的一天，同 Anki
const SKILLS = 4;
const SESSION_MAX_AGE = 365 * 24 * 3600;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function start({ port = 4520, host = '127.0.0.1', dbPath = path.join(ROOT, 'data', 'app.db'), clock = Date.now } = {}) {
  // ---------- 单词数据 ----------
  const notesRaw = fs.readFileSync(path.join(ROOT, 'data', 'notes.json'));
  const notesGz = zlib.gzipSync(notesRaw, { level: 9 });
  const notesTag = '"' + crypto.createHash('sha1').update(notesRaw).digest('hex').slice(0, 16) + '"';
  const noteOrder = JSON.parse(notesRaw).notes.map((n) => n.id);
  const noteSet = new Set(noteOrder);

  // ---------- 数据库 ----------
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pass_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER NOT NULL,
      new_per_day INTEGER NOT NULL DEFAULT 15
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cards (
      user_id INTEGER NOT NULL, note_id INTEGER NOT NULL, skill INTEGER NOT NULL,
      due INTEGER NOT NULL, stability REAL NOT NULL, difficulty REAL NOT NULL,
      elapsed_days INTEGER NOT NULL, scheduled_days INTEGER NOT NULL,
      reps INTEGER NOT NULL, lapses INTEGER NOT NULL, learning_steps INTEGER NOT NULL,
      state INTEGER NOT NULL, last_review INTEGER,
      PRIMARY KEY (user_id, skill, note_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS cards_due ON cards (user_id, skill, state, due);
    CREATE TABLE IF NOT EXISTS revlog (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, note_id INTEGER NOT NULL,
      skill INTEGER NOT NULL, rating INTEGER NOT NULL, ts INTEGER NOT NULL,
      day INTEGER NOT NULL, prev TEXT
    );
    CREATE INDEX IF NOT EXISTS revlog_user_day ON revlog (user_id, day, skill);
  `);
  // 答题请求的唯一编号：客户端因为网络超时重发同一次答题时，用它识别出来，不重复计分
  if (!db.prepare('PRAGMA table_info(revlog)').all().some((c) => c.name === 'req')) {
    db.exec('ALTER TABLE revlog ADD COLUMN req TEXT');
  }
  // 新卡顺序：same 四个牌组顺序相同 / shuffle 每个牌组各自随机 / follow 阅读学过的词才进入其他牌组
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'new_order')) {
    db.exec("ALTER TABLE users ADD COLUMN new_order TEXT NOT NULL DEFAULT 'same'");
  }
  const q = {
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    addUser: db.prepare('INSERT INTO users (username, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)'),
    setNewPerDay: db.prepare('UPDATE users SET new_per_day = ? WHERE id = ?'),
    setNewOrder: db.prepare('UPDATE users SET new_order = ? WHERE id = ?'),
    // “跟随阅读”模式下，某个牌组还能学的新词 = 阅读里学过、这个牌组还没学过的词
    countFollow: db.prepare(`SELECT COUNT(*) n FROM cards a WHERE a.user_id = ?1 AND a.skill = 0 AND NOT EXISTS
      (SELECT 1 FROM cards b WHERE b.user_id = ?1 AND b.skill = ?2 AND b.note_id = a.note_id)`),
    addSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)'),
    session: db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?'),
    delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    card: db.prepare('SELECT * FROM cards WHERE user_id = ? AND skill = ? AND note_id = ?'),
    delCard: db.prepare('DELETE FROM cards WHERE user_id = ? AND skill = ? AND note_id = ?'),
    putCard: db.prepare(`INSERT OR REPLACE INTO cards (user_id, skill, note_id, due, stability, difficulty,
      elapsed_days, scheduled_days, reps, lapses, learning_steps, state, last_review)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    seen: db.prepare('SELECT note_id FROM cards WHERE user_id = ? AND skill = ?'),
    allSeen: db.prepare('SELECT note_id, skill FROM cards WHERE user_id = ?'),
    learnDue: db.prepare(`SELECT * FROM cards WHERE user_id = ? AND skill = ? AND state IN (1, 3) AND due < ?
      ORDER BY due LIMIT 1`),
    reviewDue: db.prepare(`SELECT * FROM cards WHERE user_id = ? AND skill = ? AND state = 2 AND due < ?
      ORDER BY due LIMIT 1`),
    countLearn: db.prepare('SELECT COUNT(*) n FROM cards WHERE user_id = ? AND skill = ? AND state IN (1, 3) AND due < ?'),
    countReview: db.prepare('SELECT COUNT(*) n FROM cards WHERE user_id = ? AND skill = ? AND state = 2 AND due < ?'),
    countSeen: db.prepare('SELECT COUNT(*) n FROM cards WHERE user_id = ? AND skill = ?'),
    newToday: db.prepare('SELECT COUNT(*) n FROM revlog WHERE user_id = ? AND day = ? AND skill = ? AND prev IS NULL'),
    addLog: db.prepare('INSERT INTO revlog (user_id, note_id, skill, rating, ts, day, prev, req) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    lastLog: db.prepare('SELECT * FROM revlog WHERE user_id = ? AND skill = ? ORDER BY id DESC LIMIT 1'),
    delLog: db.prepare('DELETE FROM revlog WHERE id = ?'),
    days: db.prepare('SELECT day, COUNT(*) n FROM revlog WHERE user_id = ? AND day >= ? GROUP BY day'),
    allDays: db.prepare('SELECT DISTINCT day FROM revlog WHERE user_id = ? ORDER BY day DESC'),
  };

  const scheduler = fsrs(generatorParameters({ request_retention: 0.9, enable_fuzz: true }));

  // ---------- 日期 ----------
  // tz = JS 的 getTimezoneOffset()（UTC - 本地，单位分钟），由客户端每次请求带上
  const dayOf = (ts, tz) => Math.floor((ts - tz * 60000 - ROLLOVER) / DAY);
  const dayEnd = (day, tz) => (day + 1) * DAY + ROLLOVER + tz * 60000;

  // ---------- 调度 ----------
  const toFsrs = (row, now) => (row ? {
    due: new Date(row.due), stability: row.stability, difficulty: row.difficulty,
    elapsed_days: row.elapsed_days, scheduled_days: row.scheduled_days, reps: row.reps,
    lapses: row.lapses, learning_steps: row.learning_steps, state: row.state,
    last_review: row.last_review ? new Date(row.last_review) : undefined,
  } : createEmptyCard(new Date(now)));

  function intervalLabel(ms) {
    const min = ms / 60000;
    if (min < 1) return '<1分钟';
    if (min < 60) return Math.round(min) + '分钟';
    if (min < 1440) return Math.round(min / 60) + '小时';
    const d = min / 1440;
    if (d < 30) return Math.round(d) + '天';
    if (d < 365) return (d / 30).toFixed(1).replace(/\.0$/, '') + '个月';
    return (d / 365).toFixed(1).replace(/\.0$/, '') + '年';
  }

  function describe(noteId, skill, row, now) {
    const preview = scheduler.repeat(toFsrs(row, now), new Date(now));
    const intervals = {};
    for (const r of [1, 2, 3, 4]) intervals[r] = intervalLabel(preview[r].card.due.getTime() - now);
    const kind = !row ? 'new' : row.state === State.Review ? 'review' : 'learn';
    return { note: noteId, skill, kind, intervals };
  }

  // 每个用户、每个牌组一份固定的随机顺序（由用户 ID 和牌组决定，每次打开都一样）
  const shuffled = new Map();
  function shuffledOrder(userId, skill) {
    const key = userId * SKILLS + skill;
    let order = shuffled.get(key);
    if (!order) {
      let seed = (key * 2654435761 + 12345) >>> 0;
      const rand = () => { // mulberry32
        seed = (seed + 0x6D2B79F5) >>> 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      order = noteOrder.slice();
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      if (shuffled.size > 2000) shuffled.clear();
      shuffled.set(key, order);
    }
    return order;
  }

  const follows = (user, skill) => user.new_order === 'follow' && skill > 0;

  /** 下一张新卡的单词；没有可学的新词时返回 undefined */
  function nextNewNote(user, skill) {
    const seen = new Set(q.seen.all(user.id, skill).map((r) => r.note_id));
    if (follows(user, skill)) {
      const read = new Set(q.seen.all(user.id, 0).map((r) => r.note_id));
      return noteOrder.find((n) => read.has(n) && !seen.has(n));
    }
    const order = user.new_order === 'shuffle' ? shuffledOrder(user.id, skill) : noteOrder;
    return order.find((n) => !seen.has(n));
  }

  function counts(user, skill, now, tz) {
    const today = dayOf(now, tz);
    const end = dayEnd(today, tz);
    const seen = q.countSeen.get(user.id, skill).n;
    const doneNew = q.newToday.get(user.id, today, skill).n;
    const available = follows(user, skill) ? q.countFollow.get(user.id, skill).n : noteOrder.length - seen;
    return {
      new: Math.max(0, Math.min(user.new_per_day - doneNew, available)),
      learn: q.countLearn.get(user.id, skill, end).n,
      review: q.countReview.get(user.id, skill, end).n,
      seen,
    };
  }

  /** 下一张卡：到期的学习卡 → 今天到期的复习卡 → 新卡 → 今天稍后才到期的学习卡 */
  function nextCard(user, skill, now, tz) {
    const c = counts(user, skill, now, tz);
    const end = dayEnd(dayOf(now, tz), tz);
    let row = q.learnDue.get(user.id, skill, now + 1) || q.reviewDue.get(user.id, skill, end);
    let card = row ? describe(row.note_id, skill, row, now) : null;
    if (!card && c.new > 0) {
      const id = nextNewNote(user, skill);
      if (id !== undefined) card = describe(id, skill, null, now);
    }
    if (!card) {
      row = q.learnDue.get(user.id, skill, end);
      if (row) card = describe(row.note_id, skill, row, now);
    }
    return { card, counts: c };
  }

  function answer(user, noteId, skill, rating, now, tz, req) {
    if (!noteSet.has(noteId)) throw new HttpError(400, '没有这个单词');
    if (req) {
      const last = q.lastLog.get(user.id, skill);
      if (last && last.req === req) return; // 同一次答题的重发，已经记过了
    }
    const row = q.card.get(user.id, skill, noteId);
    const next = scheduler.next(toFsrs(row, now), new Date(now), rating).card;
    db.exec('BEGIN');
    try {
      q.putCard.run(user.id, skill, noteId, next.due.getTime(), next.stability, next.difficulty,
        next.elapsed_days, next.scheduled_days, next.reps, next.lapses, next.learning_steps || 0,
        next.state, now);
      q.addLog.run(user.id, noteId, skill, rating, now, dayOf(now, tz), row ? JSON.stringify(row) : null, req || null);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  function undo(user, skill, now, tz) {
    const log = q.lastLog.get(user.id, skill);
    if (!log) throw new HttpError(400, '没有可以撤销的操作');
    db.exec('BEGIN');
    try {
      if (log.prev) {
        const p = JSON.parse(log.prev);
        q.putCard.run(user.id, skill, log.note_id, p.due, p.stability, p.difficulty, p.elapsed_days,
          p.scheduled_days, p.reps, p.lapses, p.learning_steps, p.state, p.last_review);
      } else {
        q.delCard.run(user.id, skill, log.note_id);
      }
      q.delLog.run(log.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const row = q.card.get(user.id, skill, log.note_id);
    return { card: describe(log.note_id, skill, row, now), counts: counts(user, skill, now, tz) };
  }

  function overview(user, now, tz) {
    const today = dayOf(now, tz);
    const skills = [];
    for (let s = 0; s < SKILLS; s++) skills.push(counts(user, s, now, tz));
    const history = {};
    for (const r of q.days.all(user.id, today - 125)) history[r.day] = r.n;
    const days = q.allDays.all(user.id).map((r) => r.day);
    let streak = 0;
    let expect = days[0] === today ? today : today - 1; // 今天还没学也不算断
    for (const d of days) { if (d !== expect) break; streak++; expect--; }
    return {
      user: { username: user.username, newPerDay: user.new_per_day, newOrder: user.new_order },
      total: noteOrder.length, skills, today, history, streak, studiedDays: days.length,
    };
  }

  // ---------- 账号 ----------
  const scrypt = (password, salt) => new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });
  const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

  const attempts = new Map(); // ip -> [时间戳]，防止暴力试密码
  function rateLimit(ip) {
    const now = Date.now();
    const list = (attempts.get(ip) || []).filter((t) => now - t < 600000);
    if (list.length >= 30) throw new HttpError(429, '尝试次数太多，请 10 分钟后再试');
    list.push(now);
    attempts.set(ip, list);
    if (attempts.size > 5000) attempts.clear();
  }

  function sessionCookie(req, token, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  function login(req, res, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    q.addSession.run(sha256(token), userId, Date.now());
    res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_MAX_AGE));
  }

  const tokenOf = (req) => (/(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie || '') || [])[1];

  function currentUser(req) {
    const token = tokenOf(req);
    const s = token && q.session.get(sha256(token));
    const user = s && q.userById.get(s.user_id);
    if (!user) throw new HttpError(401, '请先登录');
    return user;
  }

  // ---------- HTTP ----------
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 20000) { reject(new HttpError(413, '请求太大')); req.destroy(); } else chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch { reject(new HttpError(400, '请求格式不对')); }
      });
      req.on('error', reject);
    });
  }

  const intIn = (v, lo, hi, what) => {
    if (!Number.isInteger(v) || v < lo || v > hi) throw new HttpError(400, what + '不合法');
    return v;
  };

  async function api(req, res, url) {
    const now = clock();
    let tz = parseInt(req.headers['x-tz-offset'], 10);
    if (!Number.isFinite(tz) || Math.abs(tz) > 900) tz = 0;
    const route = req.method + ' ' + url.pathname;
    const ip = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress;

    if (route === 'POST /api/register' || route === 'POST /api/login') {
      rateLimit(ip);
      const body = await readJson(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (route === 'POST /api/register') {
        if (!/^[\p{L}\p{N}_.-]{2,20}$/u.test(username)) throw new HttpError(400, '用户名需为 2–20 位的文字、数字或 _ . -');
        if (password.length < 6 || password.length > 100) throw new HttpError(400, '密码至少 6 位');
        if (q.userByName.get(username)) throw new HttpError(409, '这个用户名已经被注册了');
        const salt = crypto.randomBytes(16).toString('hex');
        const info = q.addUser.run(username, await scrypt(password, salt), salt, now);
        login(req, res, Number(info.lastInsertRowid));
      } else {
        const user = q.userByName.get(username);
        const hash = await scrypt(password, user ? user.salt : 'x');
        if (!user || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.pass_hash))) {
          throw new HttpError(401, '用户名或密码不对');
        }
        login(req, res, user.id);
      }
      return { ok: true };
    }
    if (route === 'POST /api/logout') {
      const token = tokenOf(req);
      if (token) q.delSession.run(sha256(token));
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
      return { ok: true };
    }

    const user = currentUser(req);
    if (route === 'GET /api/overview') return overview(user, now, tz);
    if (route === 'GET /api/progress') {
      // 单词浏览页用：每个学过的单词在哪些牌组学过（按位：1 阅读 2 口语 4 写作 8 听力）
      const masks = new Map();
      for (const r of q.allSeen.all(user.id)) masks.set(r.note_id, (masks.get(r.note_id) || 0) | (1 << r.skill));
      return { seen: [...masks] };
    }
    if (route === 'GET /api/next') {
      return nextCard(user, intIn(Number(url.searchParams.get('skill')), 0, SKILLS - 1, '牌组'), now, tz);
    }
    if (route === 'POST /api/answer') {
      const b = await readJson(req);
      const skill = intIn(b.skill, 0, SKILLS - 1, '牌组');
      answer(user, intIn(b.note, 1, Number.MAX_SAFE_INTEGER, '单词'), skill, intIn(b.rating, 1, 4, '评分'), now, tz,
        typeof b.req === 'string' ? b.req.slice(0, 40) : null);
      return nextCard(user, skill, now, tz);
    }
    if (route === 'POST /api/undo') {
      const b = await readJson(req);
      return undo(user, intIn(b.skill, 0, SKILLS - 1, '牌组'), now, tz);
    }
    if (route === 'POST /api/settings') {
      const b = await readJson(req);
      if (b.newPerDay !== undefined) q.setNewPerDay.run(intIn(b.newPerDay, 0, 500, '每日新卡数'), user.id);
      if (b.newOrder !== undefined) {
        if (!['same', 'shuffle', 'follow'].includes(b.newOrder)) throw new HttpError(400, '新卡顺序不合法');
        q.setNewOrder.run(b.newOrder, user.id);
      }
      return overview(q.userById.get(user.id), now, tz);
    }
    throw new HttpError(404, '没有这个接口');
  }

  function sendFile(req, res, file, cache) {
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404).end('Not found'); return; }
      const headers = {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': cache, 'Accept-Ranges': 'bytes',
      };
      // iOS 播放音频必须支持 Range 请求（线上由 nginx 直接提供 /media，这里只用于本地开发）
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        const first = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
        const last = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
        if (first > last) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return; }
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${first}-${last}/${st.size}`, 'Content-Length': last - first + 1 });
        fs.createReadStream(file, { start: first, end: last }).pipe(res);
      } else {
        res.writeHead(200, { ...headers, 'Content-Length': st.size });
        if (req.method === 'HEAD') res.end(); else fs.createReadStream(file).pipe(res);
      }
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      api(req, res, url).then((data) => {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
      }).catch((e) => {
        if (!(e instanceof HttpError)) console.error(e);
        res.writeHead(e.status || 500, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : '服务器出错了' }));
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    if (url.pathname === '/data/notes.json') {
      if (req.headers['if-none-match'] === notesTag) { res.writeHead(304).end(); return; }
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, {
        'Content-Type': MIME['.json'], ETag: notesTag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding',
        ...(gz ? { 'Content-Encoding': 'gzip' } : {}),
      });
      res.end(gz ? notesGz : notesRaw);
      return;
    }
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
    const isMedia = rel.startsWith('/media/');
    const base = path.join(ROOT, isMedia ? 'media' : 'public');
    const file = path.join(base, isMedia ? rel.slice(7) : (rel === '/' ? 'index.html' : rel));
    if (!file.startsWith(base + path.sep)) { res.writeHead(403).end(); return; }
    sendFile(req, res, file, isMedia ? 'public, max-age=31536000, immutable' : 'no-cache');
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({
      port: server.address().port,
      close: () => new Promise((r) => { server.close(() => { db.close(); r(); }); server.closeAllConnections(); }),
    }));
  });
}

/** 管理员重置密码：node server.js --reset-password <用户名> <新密码> */
function resetPassword(username, password) {
  const db = new DatabaseSync(process.env.ANKI_DB || path.join(ROOT, 'data', 'app.db'));
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  const info = db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE username = ?').run(hash, salt, username);
  if (info.changes) db.prepare('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)').run(username);
  console.log(info.changes ? `已重置 ${username} 的密码` : `没有找到用户 ${username}`);
}

module.exports = { start };

if (require.main === module) {
  if (process.argv[2] === '--reset-password' && process.argv[3] && process.argv[4]) {
    resetPassword(process.argv[3], process.argv[4]);
  } else {
    start({
      port: Number(process.env.ANKI_PORT) || 4520,
      host: process.env.ANKI_HOST || '127.0.0.1',
      dbPath: process.env.ANKI_DB || path.join(ROOT, 'data', 'app.db'),
    }).then((s) => console.log(`Anki 网页版已启动：http://127.0.0.1:${s.port}`));
  }
}
