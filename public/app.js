'use strict';
(function () {
  const $app = document.getElementById('app');
  const SKILLS = [
    { emoji: '📖', name: '阅读', label: '📖 阅读模式' },
    { emoji: '🗣️', name: '口语', label: '🗣️ 口语模式' },
    { emoji: '✍️', name: '写作', label: '✍️ 写作模式' },
    { emoji: '👂', name: '听力', label: '👂 听力模式' },
  ];
  const RATINGS = [[1, '重来'], [2, '困难'], [3, '良好'], [4, '简单']];
  const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';

  const state = { notes: null, language: '意大利语', overview: null, skill: 0, card: null, counts: null, revealed: false, typed: '', busy: false };

  // ---------- 本机偏好（字体大小、界面缩放；每台设备各自保存） ----------
  const prefs = { font: 100, zoom: 100, theme: 'auto' };
  const LIMITS = { font: [70, 160], zoom: [60, 140] };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem('prefs') || '{}')); } catch (e) { /* 读不到就用默认值 */ }
  // 外观：auto 跟随系统 / light 浅色 / dark 深色。同时更新状态栏颜色
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const root = document.documentElement;
    if (prefs.theme === 'light' || prefs.theme === 'dark') root.setAttribute('data-theme', prefs.theme);
    else root.removeAttribute('data-theme');
    const dark = prefs.theme === 'dark' || (prefs.theme !== 'light' && systemDark.matches);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#1c1c1e' : '#f5f5f7';
  }
  applyTheme();
  if (systemDark.addEventListener) systemDark.addEventListener('change', applyTheme);

  function applyPrefs() {
    document.documentElement.style.setProperty('--font-scale', prefs.font / 100);
    document.documentElement.style.setProperty('--zoom', prefs.zoom / 100);
    applyTheme();
    try { localStorage.setItem('prefs', JSON.stringify(prefs)); } catch (e) { /* 无痕模式等存不了也不影响使用 */ }
  }

  // ---------- 工具 ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const media = (f) => '/media/' + encodeURIComponent(f);

  // 带超时的请求：从后台切回来时网络可能还没恢复，不能让界面无限期等下去
  // 卡住的请求 8 秒后放弃并自动重发（最多 3 次）——重发通常会换一条连接。
  // 可以放心重发：读取类请求本来就无副作用，答题请求带唯一编号，服务器不会重复计分。
  async function request(path, options, tries) {
    let aborted = false;
    for (let i = 0; i < (tries || 3); i++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000 + i * 4000);
      try {
        return await fetch(path, Object.assign({ signal: ctl.signal, credentials: 'same-origin' }, options));
      } catch (e) {
        aborted = ctl.signal.aborted;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(aborted ? '网络超时，请重试' : '网络连接不上，请检查网络');
  }

  async function api(path, body) {
    const res = await request(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-TZ-Offset': String(new Date().getTimezoneOffset()) },
      body: body ? JSON.stringify(body) : undefined,
    }, (!body || path === '/api/answer' || path === '/api/settings') ? 3 : 1); // 撤销、注册、登录不自动重发
    let data = {};
    try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
    if (!res.ok) {
      const err = new Error(data.error || '网络出错了，请稍后再试');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(msg) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 2600);
  }

  function fail(e) {
    if (e.status === 401) { showAuth('login'); return; }
    toast(e.message || '出错了');
  }

  // ---------- 音频 ----------
  // iOS 只允许在用户点按时开始播放；复用同一个 <audio>，点进牌组时先“解锁”一次，之后才能自动播放
  const player = new Audio();
  player.preload = 'auto';
  let queue = [];
  function unlockAudio() {
    player.src = SILENCE;
    const p = player.play();
    if (p && p.catch) p.catch(() => {});
  }
  function markPlaying(file) {
    document.querySelectorAll('.play').forEach((b) => b.classList.toggle('playing', !!file && b.dataset.a === file));
  }
  function playNext() {
    const file = queue.shift();
    if (!file) { markPlaying(null); return; }
    markPlaying(file);
    player.src = media(file);
    const p = player.play();
    if (p && p.catch) p.catch(() => markPlaying(null));
  }
  player.addEventListener('ended', playNext);
  player.addEventListener('error', () => { if (player.src && !player.src.startsWith('data:')) playNext(); });
  function play(files) {
    queue = files.filter(Boolean);
    player.pause();
    playNext();
  }
  function stopAudio() { queue = []; player.pause(); markPlaying(null); }
  const playBtn = (file, cls) => (file ? `<button class="play ${cls || ''}" data-a="${esc(file)}" aria-label="播放语音">${PLAY_ICON}</button>` : '');

  // ---------- 登录 / 注册 ----------
  function showAuth(mode) {
    stopAudio();
    const isLogin = mode === 'login';
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.navigator.standalone;
    $app.innerHTML = `
      <div class="auth">
        <img class="logo" src="/icon-192.png" alt="">
        <h1>Anki 意大利语</h1>
        <p class="sub">5592 个单词 · 阅读 口语 写作 听力</p>
        <form class="panel" autocomplete="on">
          <input class="field" name="username" placeholder="用户名" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
          <input class="field" name="password" type="password" placeholder="密码${isLogin ? '' : '（至少 6 位）'}" autocomplete="${isLogin ? 'current-password' : 'new-password'}" required>
          <button class="btn" type="submit">${isLogin ? '登录' : '创建账号'}</button>
          <p class="error"></p>
        </form>
        <p class="switch">${isLogin ? '还没有账号？' : '已经有账号？'}<button class="link" data-switch>${isLogin ? '创建一个' : '直接登录'}</button></p>
        ${ios ? '<div class="tip">📱 想像 App 一样使用：在 Safari 底部点 <b>分享</b> → <b>添加到主屏幕</b>，以后从桌面图标打开即可。</div>' : ''}
      </div>`;
    $app.querySelector('[data-switch]').onclick = () => showAuth(isLogin ? 'register' : 'login');
    const form = $app.querySelector('form');
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = form.querySelector('.btn');
      btn.disabled = true;
      form.querySelector('.error').textContent = '';
      try {
        await api(isLogin ? '/api/login' : '/api/register', { username: form.username.value, password: form.password.value });
        await boot();
      } catch (e) {
        form.querySelector('.error').textContent = e.message;
        btn.disabled = false;
      }
    };
  }

  // ---------- 首页 ----------
  const cntHtml = (c, current) => ['new', 'learn', 'review'].map((k) => {
    const cls = { new: 'n', learn: 'l', review: 'r' }[k];
    return `<span class="${c[k] ? cls : 'zero'}${current === k ? ' cur' : ''}">${c[k]}</span>`;
  }).join('');

  function heatmap(o) {
    const WEEKS = 18;
    const row = (((o.today + 3) % 7) + 7) % 7; // 周一为第一行
    const first = o.today - row - 7 * (WEEKS - 1);
    let cells = '';
    for (let d = first; d < first + WEEKS * 7; d++) {
      const n = o.history[d] || 0;
      const lvl = n === 0 ? '' : n < 20 ? 'h1' : n < 60 ? 'h2' : n < 120 ? 'h3' : 'h4';
      cells += `<span class="${d > o.today ? 'future' : lvl}${d === o.today ? ' today' : ''}"></span>`;
    }
    return `<div class="heat-grid">${cells}</div>`;
  }

  // ---------- 底部三个标签页：学习 / 单词 / 我的 ----------
  const TABS = [
    ['home', '学习', '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v15H5.5A1.5 1.5 0 0 1 4 17.5zM13 4h5.5A1.5 1.5 0 0 1 20 5.5v12a1.5 1.5 0 0 1-1.5 1.5H13z"/>'],
    ['words', '单词', '<path d="M4 6h16M4 12h16M4 18h10"/>'],
    ['me', '我的', '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c.8-3.6 3.8-5.6 7.5-5.6s6.700 2 7.500 5.600"/>'],
  ];
  const tabbar = (active) => `<div class="tabbar-space"></div><nav class="tabbar">${TABS.map(([id, name, icon]) =>
    `<button data-tab="${id}" class="${id === active ? 'active' : ''}"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${name}</span></button>`).join('')}</nav>`;
  function bindTabs() {
    $app.querySelectorAll('[data-tab]').forEach((b) => {
      b.onclick = () => ({ home: goHome, words: showWords, me: showMe }[b.dataset.tab]());
    });
  }

  function showHome() {
    stopAudio();
    const o = state.overview;
    const todayN = o.history[o.today] || 0;
    $app.innerHTML = `
      <div class="topbar">
        <div><h1>意大利语单词</h1><div class="who">${esc(o.user.username)}</div></div>
      </div>
      <div class="stats">
        <div class="stat panel"><div class="num">${todayN}</div><div class="lbl">今日已学</div></div>
        <div class="stat panel"><div class="num">${o.streak}</div><div class="lbl">连续天数</div></div>
        <div class="stat panel"><div class="num">${o.studiedDays}</div><div class="lbl">累计天数</div></div>
      </div>
      <div class="section-title">牌组</div>
      <div class="decks panel">
        ${SKILLS.map((s, i) => {
          const c = o.skills[i];
          const left = c.new + c.learn + c.review;
          return `<button class="deck" data-skill="${i}">
            <span class="emoji">${s.emoji}</span>
            <span class="grow"><div class="name">${i + 1}_${s.name}</div><div class="progress">已学 ${c.seen} / ${o.total}</div></span>
            ${left ? `<span class="cnt">${cntHtml(c)}</span>` : '<span class="done">今日完成 ✓</span>'}
          </button>`;
        }).join('')}
      </div>
      <p class="legend"><i style="color:var(--new)">蓝</i> 新卡片 · <i style="color:var(--learn)">红</i> 学习中 · <i style="color:var(--review)">绿</i> 待复习</p>
      ${tabbar('home')}`;
    bindTabs();
    $app.querySelectorAll('.deck').forEach((b) => { b.onclick = () => openDeck(Number(b.dataset.skill)); });
    window.scrollTo(0, 0);
  }

  async function goHome() {
    try { state.overview = await api('/api/overview'); showHome(); } catch (e) { fail(e); }
  }

  // ---------- 第二页：浏览全部单词 ----------
  const browse = { q: '', filter: 'all', shown: 60, scrollY: 0, seen: new Map(), list: [] };
  const PAGE = 60;
  const keyOf = (n) => n._k || (n._k = noAccent(n.w));

  function matchWords() {
    const raw = browse.q.trim();
    const k = noAccent(raw);
    const out = [];
    const prefix = [];
    for (const n of state.notes.values()) {
      const mask = browse.seen.get(n.id) || 0;
      if (browse.filter === 'seen' && !mask) continue;
      if (browse.filter === 'unseen' && mask) continue;
      if (!raw) { out.push(n); continue; }
      const key = keyOf(n);
      if (key.startsWith(k)) prefix.push(n);          // 开头匹配的排前面
      else if (key.includes(k) || n.zh.includes(raw)) out.push(n);
    }
    browse.list = prefix.concat(out);
  }

  const dots = (mask) => `<span class="dots" aria-hidden="true">${SKILLS.map((s, i) => `<i class="${mask & (1 << i) ? 'on' : ''}"></i>`).join('')}</span>`;
  const rowHtml = (n) => `<button class="wrow" data-id="${n.id}">
      <span class="grow"><span class="w">${esc(n.w)}</span><span class="z">${esc(n.zh)}</span></span>${dots(browse.seen.get(n.id) || 0)}</button>`;

  function renderWordList() {
    const list = $app.querySelector('.wlist');
    if (!list) return;
    matchWords();
    const total = browse.list.length;
    $app.querySelector('[data-count]').textContent = browse.q.trim() || browse.filter !== 'all' ? `${total} 个结果` : `共 ${total} 个单词`;
    list.innerHTML = total
      ? browse.list.slice(0, browse.shown).map(rowHtml).join('')
      : '<div class="empty">没有找到匹配的单词</div>';
    const more = $app.querySelector('.more');
    more.hidden = browse.shown >= total;
  }

  function showWords() {
    stopAudio();
    $app.innerHTML = `
      <div class="topbar"><div><h1>全部单词</h1><div class="who" data-count></div></div></div>
      <div class="search-bar">
        <input class="field search" type="search" placeholder="搜索意大利语或中文" value="${esc(browse.q)}" autocapitalize="none" autocorrect="off" autocomplete="off" spellcheck="false" enterkeyhint="search">
        <div class="chips">${[['all', '全部'], ['seen', '已学'], ['unseen', '未学']].map(([v, t]) =>
          `<button class="chip${browse.filter === v ? ' active' : ''}" data-filter="${v}">${t}</button>`).join('')}
          <span class="dots-legend">${dots(15)} 读 说 写 听</span></div>
      </div>
      <div class="wlist panel"></div>
      <div class="more" hidden>加载更多…</div>
      ${tabbar('words')}`;
    bindTabs();
    renderWordList();
    window.scrollTo(0, browse.scrollY);

    let timer;
    const input = $app.querySelector('.search');
    input.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { browse.q = input.value; browse.shown = PAGE; renderWordList(); window.scrollTo(0, 0); }, 150);
    };
    $app.querySelectorAll('[data-filter]').forEach((b) => {
      b.onclick = () => {
        browse.filter = b.dataset.filter;
        browse.shown = PAGE;
        $app.querySelectorAll('[data-filter]').forEach((x) => x.classList.toggle('active', x === b));
        renderWordList();
        window.scrollTo(0, 0);
      };
    });
    $app.querySelector('.wlist').onclick = (ev) => {
      const row = ev.target.closest('.wrow');
      if (!row) return;
      browse.scrollY = window.scrollY;
      showWord(Number(row.dataset.id));
    };
    // 滚到底部时再多显示一批，5592 个单词不一次全画出来
    const more = $app.querySelector('.more');
    new IntersectionObserver((entries) => {
      if (!entries[0].isIntersecting || !more.isConnected || browse.shown >= browse.list.length) return;
      const next = browse.list.slice(browse.shown, browse.shown + PAGE).map(rowHtml).join('');
      browse.shown += PAGE;
      $app.querySelector('.wlist').insertAdjacentHTML('beforeend', next);
      more.hidden = browse.shown >= browse.list.length;
    }, { rootMargin: '600px' }).observe(more);

    // 已学标记从服务器取，取到后刷新列表（取不到不影响浏览）
    api('/api/progress').then((data) => {
      browse.seen = new Map(data.seen);
      if ($app.querySelector('.wlist')) renderWordList();
    }).catch((e) => { if (e.status === 401) showAuth('login'); });
  }

  function showWord(id) {
    const n = state.notes.get(id);
    const mask = browse.seen.get(id) || 0;
    const pills = [n.type, n.cat].filter(Boolean).map((p) => `<span class="pill">${esc(p)}</span>`).join('');
    $app.innerHTML = `
      <div class="review-bar">
        <button class="icon-btn" data-back aria-label="返回">‹</button>
        <span class="muted">单词详情</span><span style="width:40px"></span>
      </div>
      <div class="card">
        ${n.img ? `<div class="img"><img src="${media(n.img)}" alt=""></div>` : ''}
        <div class="word">${esc(n.w)}</div>${n.ipa ? `<div class="phonetic">${esc(n.ipa)}</div>` : ''}${playBtn(n.a)}
        <div class="meaning">${esc(n.zh)}</div>
        ${n.hook ? `<div class="hook"><div class="hook-label">🧩 记忆钩子</div><div class="hook-body">${n.hook}</div></div><div></div>` : ''}
        ${n.ex ? `<div class="example"><div class="ex-fr">${esc(n.ex)}</div>${n.exZh ? `<div class="ex-zh">${esc(n.exZh)}</div>` : ''}${playBtn(n.exA)}</div>` : ''}
        ${pills ? `<div class="pills">${pills}</div>` : ''}
        <div class="learned">${SKILLS.map((s, i) => `<span class="${mask & (1 << i) ? 'on' : ''}">${s.emoji} ${s.name}${mask & (1 << i) ? ' ✓' : ''}</span>`).join('')}</div>
      </div>`;
    $app.querySelector('[data-back]').onclick = showWords;
    $app.querySelectorAll('.play').forEach((b) => { b.onclick = () => play([b.dataset.a]); });
    window.scrollTo(0, 0);
  }

  // ---------- 第三页：学习记录 + 设置 ----------
  function showMe() {
    stopAudio();
    const o = state.overview;
    let n = o.user.newPerDay;
    let timer;
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.navigator.standalone;
    $app.innerHTML = `
      <div class="topbar"><div><h1>我的</h1><div class="who">${esc(o.user.username)}</div></div></div>
      <div class="section-title" style="margin-top:0">学习记录</div>
      <div class="heat panel">${heatmap(o)}</div>
      <p class="legend">今日已学 ${o.history[o.today] || 0} 张 · 连续 ${o.streak} 天 · 累计 ${o.studiedDays} 天</p>
      <div class="section-title">设置</div>
      <div class="panel">
        <div class="row"><div>每日新卡片<small>每个牌组每天新学的单词数</small></div>
          <div class="stepper"><button data-d="-5" aria-label="减少">−</button><output>${n}</output><button data-d="5" aria-label="增加">+</button></div></div>
        <div class="row"><div>新卡片顺序<small data-order-hint></small></div>
          <select class="select" data-order aria-label="新卡片顺序">
            <option value="same">四个牌组相同</option>
            <option value="shuffle">各牌组随机</option>
            <option value="follow">跟随阅读</option>
          </select></div>
        <div class="row"><div>外观<small>浅色或深色界面</small></div>
          <select class="select" data-theme-select aria-label="外观">
            <option value="auto">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select></div>
        <div class="row"><div>字体大小<small>只调整文字</small></div>
          <div class="stepper"><button data-p="font" data-s="-10" aria-label="缩小字体">−</button><output data-o="font">${prefs.font}%</output><button data-p="font" data-s="10" aria-label="放大字体">+</button></div></div>
        <div class="row"><div>界面缩放<small>文字、图片、按钮一起缩放</small></div>
          <div class="stepper"><button data-p="zoom" data-s="-10" aria-label="缩小界面">−</button><output data-o="zoom">${prefs.zoom}%</output><button data-p="zoom" data-s="10" aria-label="放大界面">+</button></div></div>
        <div class="row"><div>账号<small>${esc(o.user.username)}</small></div><button class="link" data-logout>退出登录</button></div>
      </div>
      <p class="legend">外观、字体大小和界面缩放只保存在这台设备上。调度方式与桌面版 Anki 一致（FSRS，期望记忆率 90%），每天凌晨 4 点开始新的一天。进度保存在服务器上，换设备登录同一账号即可继续。</p>
      ${ios ? '<div class="tip">📱 在 Safari 底部点 <b>分享</b> → <b>添加到主屏幕</b>，就能像 App 一样从桌面打开。</div>' : ''}
      ${tabbar('me')}`;
    bindTabs();
    window.scrollTo(0, 0);
    $app.querySelectorAll('[data-p]').forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.p;
        prefs[k] = Math.max(LIMITS[k][0], Math.min(LIMITS[k][1], prefs[k] + Number(b.dataset.s)));
        $app.querySelector(`[data-o="${k}"]`).textContent = prefs[k] + '%';
        applyPrefs();
      };
    });
    const themeSelect = $app.querySelector('[data-theme-select]');
    themeSelect.value = prefs.theme;
    themeSelect.onchange = () => { prefs.theme = themeSelect.value; applyPrefs(); };
    const ORDER_HINTS = {
      same: '听说读写每天学同一批单词',
      shuffle: '每个牌组各学各的，顺序互不相同',
      follow: '先在阅读里学，学过的词才进入口语、写作、听力',
    };
    const order = $app.querySelector('[data-order]');
    const orderHint = $app.querySelector('[data-order-hint]');
    order.value = o.user.newOrder || 'same';
    orderHint.textContent = ORDER_HINTS[order.value];
    order.onchange = async () => {
      orderHint.textContent = ORDER_HINTS[order.value];
      try { state.overview = await api('/api/settings', { newOrder: order.value }); toast('已保存'); } catch (e) { fail(e); }
    };
    const out = $app.querySelector('output');
    $app.querySelectorAll('[data-d]').forEach((b) => {
      b.onclick = () => {
        n = Math.max(0, Math.min(200, n + Number(b.dataset.d)));
        out.textContent = n;
        clearTimeout(timer);
        timer = setTimeout(async () => {
          try { state.overview = await api('/api/settings', { newPerDay: n }); toast('已保存'); } catch (e) { fail(e); }
        }, 500);
      };
    });
    $app.querySelector('[data-logout]').onclick = async () => {
      try { await api('/api/logout', {}); } catch (e) { /* 忽略 */ }
      showAuth('login');
    };
  }

  // ---------- 复习 ----------
  async function openDeck(skill) {
    unlockAudio();
    state.skill = skill;
    try { setCard(await api('/api/next?skill=' + skill)); } catch (e) { fail(e); }
  }

  function setCard(data) {
    state.card = data.card;
    state.counts = data.counts;
    state.revealed = false;
    state.typed = '';
    state.busy = false;
    renderReview();
    window.scrollTo(0, 0);
    if (state.card && state.skill === 3) play([note().a]);
    else stopAudio();
    const input = $app.querySelector('.typeans');
    // 桌面端自动聚焦；手机上自动弹键盘会挡住卡片，留给用户自己点
    if (input && !('ontouchstart' in window)) input.focus();
  }

  const note = () => state.notes.get(state.card.note);

  const norm = (s) => s.normalize('NFC').trim().toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ');
  const noAccent = (s) => norm(s).normalize('NFD').replace(/[̀-ͯ]/g, '');

  function typedHtml(n) {
    const t = state.typed.trim();
    if (!t) return '';
    if (norm(t) === norm(n.w)) return `<div class="typed"><span class="good">✓ ${esc(t)}</span></div>`;
    if (noAccent(t) === noAccent(n.w)) return `<div class="typed"><span class="near">${esc(t)}</span><small>差一点：注意重音符号</small></div>`;
    return `<div class="typed"><span class="bad">${esc(t)}</span></div>`;
  }

  function frontHtml(n, skill, revealed) {
    const lang = state.language;
    const img = n.img ? `<div class="img"><img src="${media(n.img)}" alt=""></div>` : '';
    const input = revealed ? typedHtml(n)
      : '<input class="typeans" lang="it" autocapitalize="none" autocorrect="off" autocomplete="off" spellcheck="false" enterkeyhint="done" placeholder="输入答案">';
    const head = `<div class="mode-label">${SKILLS[skill].label}</div>${img}`;
    if (skill === 0) return `${head}<div class="word">${esc(n.w)}</div><div class="prompt">这个词是什么意思？</div>`;
    if (skill === 1) return `${head}<div class="meaning">${esc(n.zh)}</div><div class="prompt">根据图片和中文，用${lang}大声说出这个单词</div>`;
    if (skill === 2) return `${head}<div class="meaning">${esc(n.zh)}</div><div class="prompt">写出对应的${lang}单词</div>${input}`;
    return `${head}${playBtn(n.a, 'big')}<div class="prompt">听语音，写出对应的${lang}单词</div>${input}`;
  }

  function backHtml(n, skill) {
    // 记忆钩子是自己整理的 HTML（加粗词根、箭头），原样输出；其余字段按纯文本显示
    const hook = n.hook ? `<div class="hook"><div class="hook-label">🧩 记忆钩子</div><div class="hook-body">${n.hook}</div></div>` : '';
    const example = n.ex ? `<div class="example"><div class="ex-fr">${esc(n.ex)}</div>${n.exZh ? `<div class="ex-zh">${esc(n.exZh)}</div>` : ''}${playBtn(n.exA)}</div>` : '';
    const pills = [n.type, n.cat].filter(Boolean).map((p) => `<span class="pill">${esc(p)}</span>`).join('');
    // 和 Anki 的模板一致：背面 = 正面 + 分隔线 + 答案（这里只生成分隔线以下的部分）
    if (skill === 0) {
      return `<div class="meaning">${esc(n.zh)}</div>${playBtn(n.a)}<div></div>${hook}<div></div>${example}${pills ? `<div class="pills">${pills}</div>` : ''}`;
    }
    return `<div class="word">${esc(n.w)}</div>${n.ipa ? `<div class="phonetic">${esc(n.ipa)}</div>` : ''}${playBtn(n.a)}
      ${skill === 1 ? '<div class="prompt">跟读语音，对照音标纠正发音</div>' : ''}<div></div>${hook}<div></div>${example}`;
  }

  function renderReview() {
    const c = state.counts;
    const bar = `
      <div class="review-bar">
        <button class="icon-btn" data-back aria-label="返回">‹</button>
        <span class="cnt">${cntHtml(c, state.card && state.card.kind)}</span>
        <button class="icon-btn" data-undo aria-label="撤销">↶</button>
      </div>`;
    if (!state.card) {
      $app.innerHTML = `<div class="review-screen">${bar}
        <div class="finished"><div class="big">🎉</div><h2>今天的${SKILLS[state.skill].name}完成了</h2>
        <p class="muted">明天会有新的卡片推送给你。<br>想多学一点，可以在设置里调高每日新卡片数。</p></div>
        <div class="actions"><button class="btn" data-home>返回牌组</button></div></div>`;
    } else {
      const n = note();
      const actions = state.revealed
        ? `<div class="ratings">${RATINGS.map(([r, name]) => `<button class="rate r${r}" data-r="${r}"><small>${esc(state.card.intervals[r])}</small><b>${name}</b></button>`).join('')}</div>`
        : '<button class="btn" data-reveal>显示答案</button>';
      $app.innerHTML = `<div class="review-screen">${bar}
        <div class="card">${frontHtml(n, state.skill, state.revealed)}${state.revealed ? `<hr id="answer">${backHtml(n, state.skill)}` : ''}</div>
        <div class="actions">${actions}</div></div>`;
    }
    $app.querySelector('[data-back]').onclick = goHome;
    $app.querySelector('[data-undo]').onclick = undo;
    const home = $app.querySelector('[data-home]');
    if (home) home.onclick = goHome;
    const reveal = $app.querySelector('[data-reveal]');
    if (reveal) reveal.onclick = revealAnswer;
    const input = $app.querySelector('.typeans');
    if (input) input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); revealAnswer(); } };
    $app.querySelectorAll('.play').forEach((b) => { b.onclick = () => play([b.dataset.a]); });
    $app.querySelectorAll('.rate').forEach((b) => { b.onclick = () => rate(Number(b.dataset.r)); });
  }

  function revealAnswer() {
    if (!state.card || state.revealed) return;
    const input = $app.querySelector('.typeans');
    if (input) { state.typed = input.value; input.blur(); }
    state.revealed = true;
    renderReview();
    const n = note();
    play([n.a, n.exA]);
    // 和 Anki 一样：不做滚动动画，直接定位到分隔线（答案）处；往上滑可以回看正面的图片
    const hr = document.getElementById('answer');
    if (hr) hr.scrollIntoView({ block: 'start', behavior: 'instant' });
  }

  async function rate(rating) {
    if (state.busy || !state.card || !state.revealed) return;
    state.busy = true;
    $app.querySelectorAll('.rate').forEach((b) => { b.disabled = true; });
    try {
      const req = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      setCard(await api('/api/answer', { note: state.card.note, skill: state.skill, rating, req }));
    } catch (e) {
      state.busy = false;
      $app.querySelectorAll('.rate').forEach((b) => { b.disabled = false; });
      fail(e);
    }
  }

  async function undo() {
    if (state.busy) return;
    state.busy = true;
    try { setCard(await api('/api/undo', { skill: state.skill })); toast('已撤销上一张'); }
    catch (e) { state.busy = false; fail(e); }
  }

  document.addEventListener('keydown', (ev) => {
    if (!state.card || !$app.querySelector('.review-screen')) return;
    const typing = ev.target.tagName === 'INPUT';
    if (!state.revealed && !typing && (ev.key === ' ' || ev.key === 'Enter')) { ev.preventDefault(); revealAnswer(); }
    else if (state.revealed && ev.key >= '1' && ev.key <= '4') rate(Number(ev.key));
    else if (state.revealed && (ev.key === ' ' || ev.key === 'Enter')) { ev.preventDefault(); rate(3); }
  });

  // 从后台切回来 / 再次点桌面图标时：
  // 1) 强制页面重绘一帧——安卓上已安装的应用回到前台时，启动页要等页面画出新的一帧才会消失；
  // 2) 页面还停在“加载中”就重新启动一次；
  // 3) 在首页就静默刷新数字（比如第二天打开），失败也不打扰。
  let booting = false;
  function onResume() {
    if (document.visibilityState !== 'visible') return;
    const root = document.documentElement;
    root.style.opacity = '0.999';
    requestAnimationFrame(() => requestAnimationFrame(() => { root.style.opacity = ''; }));
    if ($app.querySelector('.loading')) { boot(); return; }
    if (state.overview && $app.querySelector('.decks')) {
      api('/api/overview').then((o) => { state.overview = o; if ($app.querySelector('.decks')) showHome(); })
        .catch((e) => { if (e.status === 401) showAuth('login'); });
    }
  }
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) onResume(); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    // 后台拿到了新版本的页面/脚本：不在答题中就立刻刷新，答题中则等回到首页再刷新
    let pendingUpdate = false;
    const applyUpdate = () => {
      if (!pendingUpdate || $app.querySelector('.review-screen')) return;
      pendingUpdate = false;
      // 保险：10 分钟内最多自动刷新一次，任何情况下都不会陷入反复刷新
      try {
        if (Date.now() - Number(sessionStorage.getItem('reloadedAt') || 0) < 600000) return;
        sessionStorage.setItem('reloadedAt', String(Date.now()));
      } catch (e) { return; }
      location.reload();
    };
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data && ev.data.type === 'updated') { pendingUpdate = true; setTimeout(applyUpdate, 300); }
    });
    new MutationObserver(applyUpdate).observe($app, { childList: true });
  }

  // ---------- 系统返回手势 / 返回键 ----------
  // 应用只有一个网页地址，没有“上一页”，所以系统返回会直接把应用关掉（华为的侧滑返回就是这样，
  // 而且关掉后再打开容易停在启动页）。这里在历史记录里垫一条记录，把返回手势接过来当作应用内的返回：
  // 复习/单词详情 → 回上一层，单词/我的 → 回学习页，学习页 → 不退出（回桌面用上滑）。
  // 浏览器只认“用户点过屏幕之后”添加的历史记录，所以在第一次点按时垫，而不是一打开就垫。
  // 每次返回后不是再垫一条新的（没有点按时新垫的记录不算数），而是“前进”回到垫好的那一条，
  // 这样无论连续返回多少次都退不出去。
  // 页面刷新（比如自动更新）后可能本来就停在垫好的那条记录上，这时不用再垫
  let guarded = !!(history.state && history.state.guard);
  let returning = false;
  function guard() {
    if (guarded) return;
    try { history.pushState({ guard: true }, ''); guarded = true; } catch (e) { /* 忽略 */ }
  }
  document.addEventListener('pointerdown', guard, true);
  document.addEventListener('keydown', guard, true);
  window.addEventListener('popstate', (ev) => {
    if (returning) { returning = false; return; }             // 这是下面 forward() 回到垫好的记录，不用处理
    if (ev.state && ev.state.guard) return;                   // 停在垫好的记录上，无事可做
    const back = $app.querySelector('.review-bar [data-back]');
    const tab = $app.querySelector('.tabbar .active');
    if (back) back.click();                                   // 复习、单词详情：和左上角返回一样
    else if (tab && tab.dataset.tab !== 'home') goHome();     // 单词、我的：回学习页
    else if (tab) toast('已经在学习页了，回桌面请上滑');
    returning = true;
    history.forward();
    // 万一没能前进回去（记录丢了），下次点按时重新垫
    setTimeout(() => {
      returning = false;
      if (!(history.state && history.state.guard)) guarded = false;
    }, 400);
  });

  // ---------- 启动 ----------
  async function boot() {
    if (booting) return;
    booting = true;
    try { await bootInner(); } finally { booting = false; }
  }
  async function bootInner() {
    try {
      state.overview = await api('/api/overview');
    } catch (e) {
      if (e.status === 401) showAuth('login');
      else $app.innerHTML = `<div class="loading">${esc(e.message)}<br><br><button class="link" onclick="location.reload()">重试</button></div>`;
      return;
    }
    if (!state.notes) {
      $app.innerHTML = '<div class="loading">正在加载单词…</div>';
      try {
        const data = await (await request('/data/notes.json')).json();
        state.language = data.language || state.language;
        state.notes = new Map(data.notes.map((n) => [n.id, n]));
      } catch (e) {
        $app.innerHTML = '<div class="loading">单词数据加载失败<br><br><button class="link" onclick="location.reload()">重试</button></div>';
        return;
      }
    }
    showHome();
  }
  boot();
})();
