(function(){
  'use strict';

  var $ = function(id){ return document.getElementById(id); };
  var chat = $('chat');
  var input = $('input');
  var btnSend = $('btnSend');
  var sendIcon = $('sendIcon');
  var root = document.documentElement;

  var CONV_KEY = 'strata_conversations_v1';
  var UI_KEY = 'strata_ui_v1';

  var state = {
    url: '', key: '', model: '', effort: '',
    user: '', token: '',
    models: [],
    messages: [],
    streaming: false,
    activeId: null,
    streamingEl: null,
    streamingText: '',
    streamingReasoning: '',
    streamStartAt: 0,
    streamFirstAt: 0,
    streamChars: 0,
    pendingImage: null,
    native: !!(window.StrataNative),
    convs: [],
    curId: null,
    opsEnabled: false,
    opsReady: false,
    toolSeq: 0,
    agentRound: 0,
    agentAbort: false
  };

  // ---------- helpers ----------
  function esc(s){
    return String(s == null ? '' : s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  function renderInline(s){
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    return s;
  }

  // 轻量 markdown：代码块 / 标题 / 列表 / 引用 / 段落
  function mdToHtml(text){
    var src = String(text == null ? '' : text);
    var blocks = src.split(/```/);
    var out = '';
    for (var b = 0; b < blocks.length; b++){
      if (b % 2 === 1){
        var code = blocks[b].replace(/^[a-zA-Z0-9_+-]*\n/, '');
        out += '<pre><code>' + esc(code) + '</code></pre>';
        continue;
      }
      var lines = esc(blocks[b]).split('\n');
      var html = '', listType = null, para = [];
      function flushPara(){
        if (para.length){ html += '<p>' + renderInline(para.join('<br>')) + '</p>'; para = []; }
      }
      function closeList(){
        if (listType){ html += '</' + listType + '>'; listType = null; }
      }
      for (var i = 0; i < lines.length; i++){
        var ln = lines[i];
        var mh = ln.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
        var mu = ln.match(/^\s*[-*]\s+(.*)$/);
        var mo = ln.match(/^\s*\d+[.)]\s+(.*)$/);
        var mq = ln.match(/^\s*>\s?(.*)$/);
        if (mh){ flushPara(); closeList(); var lv = Math.min(3, mh[1].length); html += '<h' + lv + '>' + renderInline(mh[2]) + '</h' + lv + '>'; }
        else if (mu){ flushPara(); if (listType !== 'ul'){ closeList(); html += '<ul>'; listType = 'ul'; } html += '<li>' + renderInline(mu[1]) + '</li>'; }
        else if (mo){ flushPara(); if (listType !== 'ol'){ closeList(); html += '<ol>'; listType = 'ol'; } html += '<li>' + renderInline(mo[1]) + '</li>'; }
        else if (mq){ flushPara(); closeList(); html += '<blockquote>' + renderInline(mq[1]) + '</blockquote>'; }
        else if (ln.trim() === ''){ flushPara(); closeList(); }
        else { closeList(); para.push(ln); }
      }
      flushPara(); closeList();
      out += html;
    }
    return out || '<p></p>';
  }

  function fmtTokens(n){
    n = Number(n) || 0;
    if (n >= 1000000) return (n/1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n/1000).toFixed(1) + 'k';
    return String(n);
  }
  function modelCtx(){
    for (var i = 0; i < state.models.length; i++) if (state.models[i].id === state.model) return state.models[i].ctx || 0;
    return 0;
  }
  function metaLine(stats){
    if (!stats) return '';
    var u = stats.usage, tm = stats.timings, parts = [];
    if (u){
      var pt = Number(u.prompt_tokens) || 0, ct = Number(u.completion_tokens) || 0;
      var mx = modelCtx();
      var total = pt + ct;
      parts.push('上下文 ' + fmtTokens(total) + (mx ? ' / ' + fmtTokens(mx) + '（' + Math.round(total * 100 / mx) + '%）' : ''));
      var cached = (u.prompt_tokens_details && Number(u.prompt_tokens_details.cached_tokens)) || 0;
      if (pt > 0) parts.push('缓存命中 ' + Math.round(cached * 100 / pt) + '%');
      parts.push('生成 ' + ct + ' tok');
    }
    if (tm && tm.predicted_per_second) parts.push('速度 ' + (Number(tm.predicted_per_second) || 0).toFixed(1) + ' tok/s');
    return parts.join(' · ');
  }
  function buildReasoning(text, open){
    var det = document.createElement('details');
    det.className = 'reasoning';
    if (open) det.open = true;
    var sm = document.createElement('summary');
    sm.textContent = '思考过程';
    det.appendChild(sm);
    var body = document.createElement('div');
    body.className = 'rbody';
    body.textContent = text || '';
    det.appendChild(body);
    return det;
  }
  function buildMeta(stats){
    var s = metaLine(stats);
    if (!s) return null;
    var el = document.createElement('div');
    el.className = 'meta';
    el.textContent = s;
    return el;
  }

  function scrollToBottom(force){
    var near = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 160;
    if (near || force) chat.scrollTop = chat.scrollHeight + 100;
  }

  function updateWelcome(){
    var w = $('welcome');
    if (!w) return;
    if (state.messages.length === 0) w.classList.remove('hide');
    else w.classList.add('hide');
  }

  // ---------- conversations ----------
  function loadConvs(){
    try {
      var raw = localStorage.getItem(CONV_KEY);
      if (!raw) return;
      var arr = JSON.parse(raw);
      if (Array.isArray(arr)) state.convs = arr.filter(function(c){ return c && c.id && Array.isArray(c.messages); });
    } catch(e){ state.convs = []; }
  }
  function saveConvs(){
    try { localStorage.setItem(CONV_KEY, JSON.stringify(state.convs)); } catch(e){}
  }
  function curConv(){
    for (var i = 0; i < state.convs.length; i++) if (state.convs[i].id === state.curId) return state.convs[i];
    return null;
  }
  function ensureConv(){
    var c = curConv();
    if (c) return c;
    c = { id: 'c' + Date.now() + Math.floor(Math.random()*1000), title: '新对话', updatedAt: Date.now(), messages: [] };
    state.convs.unshift(c);
    state.curId = c.id;
    return c;
  }
  function titleFrom(text){
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    if (t.length > 18) t = t.slice(0, 18) + '…';
    return t || '新对话';
  }
  function touchConv(){
    var c = ensureConv();
    if (c.title === '新对话' && c.messages.length){
      for (var i = 0; i < c.messages.length; i++){
        if (c.messages[i].role === 'user' && c.messages[i].content){ c.title = titleFrom(c.messages[i].content); break; }
      }
    }
    c.updatedAt = Date.now();
    state.convs.sort(function(a,b){ return b.updatedAt - a.updatedAt; });
    saveConvs();
    renderChatList();
    var t = $('topTitle');
    if (t && c.title !== '新对话') t.textContent = 'Strata';
  }
  function fmtTime(ts){
    var d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()){
      return ('0'+d.getHours()).slice(-2) + ':' + ('0'+d.getMinutes()).slice(-2);
    }
    return (d.getMonth()+1) + '/' + d.getDate();
  }
  function renderChatList(){
    var box = $('chatList');
    if (!box) return;
    if (!state.convs.length){ box.innerHTML = '<div class="chat-empty">还没有对话。</div>'; return; }
    var html = '';
    for (var i = 0; i < state.convs.length; i++){
      var c = state.convs[i];
      var on = c.id === state.curId ? ' on' : '';
      html += '<button class="chat-item' + on + '" data-id="' + esc(c.id) + '">'
        + '<span class="t">' + esc(c.title || '新对话') + '</span>'
        + '<span class="time">' + fmtTime(c.updatedAt || Date.now()) + '</span>'
        + '</button>';
    }
    box.innerHTML = html;
    var items = box.querySelectorAll('.chat-item');
    for (var k = 0; k < items.length; k++){
      items[k].onclick = function(){ switchConv(this.getAttribute('data-id')); closeDrawer(); };
    }
  }
  function switchConv(id){
    if (state.streaming) abortStream();
    var c = null;
    for (var i = 0; i < state.convs.length; i++) if (state.convs[i].id === id) c = state.convs[i];
    if (!c) return;
    state.curId = id;
    state.messages = c.messages.map(function(m){ return { role: m.role, content: m.content, image: m.image || null, reasoning: m.reasoning || '', stats: m.stats || null, toolCalls: m.toolCalls || null, tool_call_id: m.tool_call_id || null, name: m.name || null, hidden: m.hidden || false }; });
    state.activeId = null; state.streamingEl = null; state.streamingText = ''; state.streamingReasoning = '';
    chat.innerHTML = '';
    for (var j = 0; j < state.messages.length; j++) renderMsgInto(chat, state.messages[j]);
    renderChatList();
    updateWelcome();
    scrollToBottom(true);
  }
  function newConv(){
    if (state.streaming) abortStream();
    var c = { id: 'c' + Date.now() + Math.floor(Math.random()*1000), title: '新对话', updatedAt: Date.now(), messages: [] };
    state.convs.unshift(c);
    state.curId = c.id;
    saveConvs();
    state.messages = [];
    state.activeId = null; state.streamingEl = null; state.streamingText = ''; state.streamingReasoning = '';
    chat.innerHTML = '';
    renderChatList();
    updateWelcome();
    closeDrawer();
  }

  // ---------- drawer ----------
  function openDrawer(){
    renderChatList(); updateDrawerModel();
    $('drawerMask').classList.add('show');
    $('drawer').classList.add('show');
  }
  function closeDrawer(){
    $('drawerMask').classList.remove('show');
    $('drawer').classList.remove('show');
  }
  function updateDrawerModel(){
    var el = $('drawerModel');
    if (el) el.textContent = state.model ? ('当前模型：' + state.model) : '未选模型 · 去设置里连接服务';
  }

  // ---------- config ----------
  function applyConfig(){
    var m = state.model || '未选模型';
    var chip = $('modelChip'), topm = $('topModel');
    if (chip) chip.querySelector('span').textContent = m;
    if (topm) topm.querySelector('span').textContent = m;
    updateDrawerModel();
    renderSetModels();
  }
  function loadConfig(){
    if (!state.native) return;
    try {
      var c = JSON.parse(window.StrataNative.getConfig() || '{}');
      state.url = c.url || ''; state.key = c.key || ''; state.model = c.model || '';
      state.token = c.token || ''; state.user = c.user || '';
    } catch(e){}
  }
  function saveConfig(){
    if (!state.native) return;
    try { window.StrataNative.setConfig(state.url, state.key, state.model); } catch(e){}
  }

  // ---------- 选择模型弹层 ----------
  var EFFORTS = [
    { v: '', t: '默认' },
    { v: 'low', t: '低' },
    { v: 'medium', t: '中' },
    { v: 'high', t: '高' }
  ];
  function openSheet(){
    closeDrawer();
    $('sheetMask').classList.add('show');
    $('sheet').classList.add('show');
    renderModelPick();
    renderEffortPick();
  }
  function closeSheet(){
    $('sheetMask').classList.remove('show');
    $('sheet').classList.remove('show');
  }
  function checkSvg(){
    return '<svg class="tick" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  }
  function renderModelPick(){
    var box = $('modelPick');
    if (!state.models.length){
      box.innerHTML = '<div class="pick"><div class="empty">还没有模型，点「管理模型」去连接服务。</div></div>';
      return;
    }
    var html = '<div class="pick">';
    for (var i = 0; i < state.models.length; i++){
      var id = state.models[i].id;
      html += '<button class="' + (id === state.model ? 'on' : '') + '" data-id="' + esc(id) + '"><span class="n">' + esc(id) + '</span>' + checkSvg() + '</button>';
    }
    html += '</div>';
    box.innerHTML = html;
    var btns = box.querySelectorAll('button');
    for (var k = 0; k < btns.length; k++){
      btns[k].onclick = function(){
        state.model = this.getAttribute('data-id');
        saveConfig(); applyConfig(); renderModelPick();
      };
    }
  }
  function renderEffortPick(){
    var box = $('effortPick');
    var html = '';
    for (var i = 0; i < EFFORTS.length; i++){
      html += '<button data-v="' + EFFORTS[i].v + '" class="' + (EFFORTS[i].v === state.effort ? 'on' : '') + '">' + EFFORTS[i].t + '</button>';
    }
    box.innerHTML = html;
    var btns = box.querySelectorAll('button');
    for (var k = 0; k < btns.length; k++){
      btns[k].onclick = function(){ state.effort = this.getAttribute('data-v'); renderEffortPick(); };
    }
  }

  // ---------- 网关登录（v3.4） ----------
  var GW_URL = 'https://happysugar.tailc740fa.ts.net';
  function setLoginHint(t, cls){ var h = $('loginHint'); if (!h) return; h.textContent = t; h.className = 'hint' + (cls ? ' ' + cls : ''); }
  function doLogin(){
    var user = ($('inUser') && $('inUser').value || '').replace(/^\s+|\s+$/g, '');
    var pass = ($('inPass') && $('inPass').value) || '';
    if (!user || !pass){ setLoginHint('账号和密码都要填', 'bad'); return; }
    setLoginHint('登录中…', '');
    fetch(GW_URL + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: user, pass: pass })
    }).then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); }).then(function(x){
      if (!x.ok || !x.j || !x.j.token){ setLoginHint((x.j && x.j.error) || '登录失败', 'bad'); return; }
      state.user = user;
      state.token = x.j.token;
      state.url = GW_URL;
      saveConfig();
      applyConfig();
      try { window.StrataNative.saveToken(state.token, state.user); } catch(e){}
      setLoginHint('已登录', 'ok');
      if ($('inPass')) $('inPass').value = '';
      if ($('inUrl')) $('inUrl').value = state.url;
      if ($('inKey')) $('inKey').value = state.token;
      connectAndFetch();
    }).catch(function(e){ setLoginHint('连不上：' + (e && e.message || e), 'bad'); });
  }
  function refreshTokenToFields(){
    // 把 token 填进 inKey 里，让「连接并获取模型」照常走
    if ($('inUrl')) $('inUrl').value = state.url || GW_URL;
    if ($('inKey')) $('inKey').value = state.token || state.key || '';
  }
  function doLogout(){
    if (!state.token) return;
    try { fetch(GW_URL + '/logout', { method: 'POST', headers: { 'Authorization': 'Bearer ' + state.token } }); } catch(e){}
    state.token = ''; state.user = '';
    try { window.StrataNative.saveToken('', ''); } catch(e){}
    saveConfig();
    setLoginHint('已退出登录', '');
  }
  function refreshLoginUi(){
    var on = !!state.token;
    setLoginHint(on ? '已登录' : '登录后自动连到家里的电脑。登录状态会记住。', on ? 'ok' : '');
    if ($('btnLogin')) $('btnLogin').textContent = on ? '已登录 · 重新登录' : '登录';
    if (on && $('inUser') && !$('inUser').value) $('inUser').value = state.user || '';
  }

  // ---------- 设置页 ----------
  function openSettings(){
    closeDrawer(); closeSheet();
    $('inUrl').value = state.url;
    $('inKey').value = state.key;
    if ($('inUser') && !$('inUser').value) $('inUser').value = state.user || '';
    refreshLoginUi();
    $('hint').textContent = '支持 Strata 的 /v1 接口（OpenAI 兼容）。';
    $('hint').className = 'hint';
    renderSetModels();
    renderUiSettings();
    pollOpsReady();
    $('settingsPage').classList.add('show');
  }
  function closeSettings(){ $('settingsPage').classList.remove('show'); }
  function renderSetModels(){
    var box = $('setModels');
    if (!box) return;
    if (!state.models.length){ box.innerHTML = '<div class="hint-row"><span>还没有拉取过模型</span><span class="v">先点上面的「连接并获取模型」</span></div>'; return; }
    var html = '';
    for (var i = 0; i < state.models.length; i++){
      var id = state.models[i].id;
      var on = id === state.model;
      html += '<div class="hint-row" data-id="' + esc(id) + '"><span>' + esc(id) + '</span><span class="v" style="color:' + (on ? 'var(--accent)' : 'var(--ink-3)') + '">' + (on ? '当前' : '') + '</span></div>';
    }
    box.innerHTML = html;
    var rows = box.querySelectorAll('.hint-row[data-id]');
    for (var k = 0; k < rows.length; k++){
      rows[k].onclick = function(){ state.model = this.getAttribute('data-id'); saveConfig(); applyConfig(); renderModelPick(); };
    }
  }
  function connectAndFetch(){
    state.url = ($('inUrl').value || '').trim();
    state.key = ($('inKey').value || '').trim();
    var hint = $('hint');
    hint.className = 'hint';
    hint.textContent = '正在连接…';
    if (!state.native){ hint.textContent = '预览模式：无原生桥。'; hint.className = 'hint bad'; return; }
    try { window.StrataNative.fetchModels(state.url, state.key); }
    catch(e){ hint.textContent = '调用失败：' + e.message; hint.className = 'hint bad'; }
  }
  window.onModels = function(ok, payload){
    var hint = $('hint');
    if (!ok){ hint.textContent = payload || '拉取失败'; hint.className = 'hint bad'; return; }
    try {
      var data = JSON.parse(payload);
      var list = (data && data.data) || [];
      state.models = list.map(function(x){ return { id: x.id || x.name || String(x), ctx: Number(x.context_length || (x.meta && x.meta.n_ctx) || 0) || 0 }; });
      if (state.model && !state.models.some(function(m){ return m.id === state.model; })) state.model = state.models.length ? state.models[0].id : '';
      if (!state.model && state.models.length) state.model = state.models[0].id;
      hint.textContent = '连接成功，' + state.models.length + ' 个模型。';
      hint.className = 'hint ok';
      renderModelPick(); renderSetModels(); applyConfig(); saveConfig();
    } catch(e){
      hint.textContent = '返回解析失败：' + e.message;
      hint.className = 'hint bad';
    }
  };

  // ---------- 外观 ----------
  var PALETTES = [
    { v: 'mist', t: '雾蓝', c: '#5b8def' },
    { v: 'teal', t: '黛青', c: '#0e8d7d' },
    { v: 'violet', t: '暮紫', c: '#6a4fd8' },
    { v: 'turquoise', t: '松石', c: '#0a879b' },
    { v: 'amber', t: '琥珀', c: '#a96200' },
    { v: 'graphite', t: '石墨', c: '#4a4f57' }
  ];
  var ui = { mode: 'dark', palette: 'mist', font: '16' };

  function loadUi(){
    try {
      var raw = localStorage.getItem(UI_KEY);
      if (raw){
        var o = JSON.parse(raw);
        if (o.mode) ui.mode = o.mode;
        if (o.palette) ui.palette = o.palette;
        if (o.font) ui.font = o.font;
      }
    } catch(e){}
    applyUi();
  }
  function saveUi(){ try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch(e){} }
  function sysDark(){ try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch(e){ return true; } }
  function applyUi(){
    var theme = ui.mode === 'system' ? (sysDark() ? 'dark' : 'light') : ui.mode;
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-palette', ui.palette);
    root.style.setProperty('--chat-font', (Number(ui.font) || 16) + 'px');
    var meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#151517' : '#ffffff');
    if (state.native && window.StrataNative.setSystemBars){
      try { window.StrataNative.setSystemBars(theme === 'dark'); } catch(e){}
    }
    renderUiSettings();
  }
  function renderUiSettings(){
    var segMode = $('segMode');
    if (segMode){
      var bs = segMode.querySelectorAll('button');
      for (var i = 0; i < bs.length; i++) bs[i].classList.toggle('on', bs[i].getAttribute('data-v') === ui.mode);
    }
    var segFont = $('segFont');
    if (segFont){
      var fs = segFont.querySelectorAll('button');
      for (var j = 0; j < fs.length; j++) fs[j].classList.toggle('on', fs[j].getAttribute('data-v') === ui.font);
    }
    var grid = $('paletteGrid');
    if (grid && !grid.dataset.built){
      var h = '';
      for (var k = 0; k < PALETTES.length; k++){
        h += '<button data-v="' + PALETTES[k].v + '" title="' + PALETTES[k].t + '" style="--sw:' + PALETTES[k].c + '"><i></i></button>';
      }
      grid.innerHTML = h;
      grid.dataset.built = '1';
      var gs = grid.querySelectorAll('button');
      for (var n = 0; n < gs.length; n++){
        gs[n].onclick = function(){ ui.palette = this.getAttribute('data-v'); saveUi(); applyUi(); };
      }
    }
    if (grid){
      var all = grid.querySelectorAll('button');
      for (var q = 0; q < all.length; q++) all[q].classList.toggle('on', all[q].getAttribute('data-v') === ui.palette);
    }
  }
  function bindSeg(id, fn){
    var el = $(id);
    if (!el) return;
    var bs = el.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++){
      bs[i].onclick = function(){ fn(this.getAttribute('data-v')); saveUi(); applyUi(); };
    }
  }

  // ---------- 消息渲染 ----------
  function copySvg(){ return '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>'; }

  function renderMsgInto(container, msg, isError){
    if (msg.hidden) return null;
    if (msg.role === 'tool'){
      var res = null;
      try { res = JSON.parse(msg.content || '{}'); } catch(e){ res = { ok: false, error: String(msg.content || '') }; }
      var det0 = buildToolBlock(msg.name || 'tool', null, res);
      container.appendChild(det0);
      return det0;
    }
    if (msg.role === 'user'){
      var u = document.createElement('div');
      u.className = 'msg user';
      var b = document.createElement('div');
      b.className = 'bubble';
      if (msg.image){
        var im = document.createElement('img');
        im.className = 'ub-img';
        im.src = msg.image;
        b.appendChild(im);
      }
      if (msg.content){
        var tx = document.createElement('span');
        tx.textContent = msg.content;
        b.appendChild(tx);
      }
      u.appendChild(b);
      container.appendChild(u);
      return u;
    }
    if (msg.role === 'assistant'){
      var a = document.createElement('div');
      a.className = 'msg assistant';
      if (isError){
        a.classList.add('error');
        a.textContent = msg.content;
      } else {
        if (msg.reasoning) a.appendChild(buildReasoning(msg.reasoning, false));
        var hasTc = !!(msg.toolCalls && msg.toolCalls.length);
        if (msg.content || !hasTc){
          var md = document.createElement('div');
          md.className = 'md';
          md.innerHTML = msg.content ? mdToHtml(msg.content) : '<span class="typing"><i></i><i></i><i></i></span>';
          a.appendChild(md);
        }
      }
      var mstats = buildMeta(msg.stats);
      if (mstats && !isError) a.appendChild(mstats);
      if (!isError && msg.toolCalls && msg.toolCalls.length){
        for (var ti = 0; ti < msg.toolCalls.length; ti++){
          var tcall = msg.toolCalls[ti];
          var dcall = document.createElement('details');
          dcall.className = 'toolmsg';
          var smc = document.createElement('summary');
          smc.textContent = '⚙ ' + (tcall.name || 'tool');
          var prec = document.createElement('pre');
          prec.textContent = tcall.arguments || '';
          dcall.appendChild(smc); dcall.appendChild(prec);
          a.appendChild(dcall);
        }
      }
      if (!isError && msg.content){
        var act = document.createElement('div');
        act.className = 'msg-actions';
        var cp = document.createElement('button');
        cp.innerHTML = copySvg() + '<span>复制</span>';
        cp.onclick = function(){
          var txt = msg.content || '';
          if (state.native && window.StrataNative.copyText) window.StrataNative.copyText(txt);
          cp.querySelector('span').textContent = '已复制';
          setTimeout(function(){ cp.querySelector('span').textContent = '复制'; }, 1400);
        };
        act.appendChild(cp);
        a.appendChild(act);
      }
      container.appendChild(a);
      return a;
    }
    return null;
  }

  function addMsg(role, text, opts){
    opts = opts || {};
    var msg = { role: role, content: text || '', image: opts.image || null };
    state.messages.push(msg);
    var c = ensureConv();
    c.messages = state.messages;
    touchConv();
    var el = renderMsgInto(chat, msg, opts.error);
    scrollToBottom(true);
    updateWelcome();
    return el;
  }

  function setStreamingBubble(el, text, done){
    if (!el) return;
    var md = el.querySelector('.md');
    if (!md) return;
    if (done) md.innerHTML = mdToHtml(text);
    else md.innerHTML = mdToHtml(text) + '<span class="cursor"></span>';
    scrollToBottom(false);
  }

  function setSending(on){
    state.streaming = on;
    btnSend.classList.toggle('stop', on);
    btnSend.setAttribute('aria-label', on ? '停止' : '发送');
    if (sendIcon){
      sendIcon.innerHTML = on
        ? '<rect x="7" y="7" width="10" height="10" rx="2"/>'
        : '<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>';
    }
  }

  // ---------- 手机操作设置 ----------
  function refreshOpsUi(){
    var seg = $('segOps');
    if (!seg) return;
    var bs = seg.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++){
      bs[i].classList.toggle('on', (bs[i].getAttribute('data-v') === 'on') === !!state.opsEnabled);
    }
    var h = $('opsHint');
    if (h){
      if (!state.opsEnabled){
        h.textContent = '现在关着：普通聊天，模型不会碰手机。';
        h.className = 'hint';
      } else if (!state.opsReady){
        h.textContent = '已打开「手机操作」，但无障碍服务还没开。先点下面按钮，到系统设置里打开「Strata 手机操作」，再回来。';
        h.className = 'hint bad';
      } else {
        h.textContent = '无障碍服务已开，模型可以看屏幕、点按滑动、输入文字、返回/主页、打开应用、截图。';
        h.className = 'hint ok';
      }
    }
  }
  function pollOpsReady(){
    try { state.opsReady = !!(state.native && window.StrataNative.opsReady && window.StrataNative.opsReady()); }
    catch(e){ state.opsReady = false; }
    refreshOpsUi();
  }
  function loadOpsPref(){
    try {
      var raw = localStorage.getItem('strata_ops_enabled');
      state.opsEnabled = raw === '1';
    } catch(e){ state.opsEnabled = false; }
  }
  function saveOpsPref(){
    try { localStorage.setItem('strata_ops_enabled', state.opsEnabled ? '1' : '0'); } catch(e){}
  }

  // ---------- 手机操作工具 ----------
  var OPS_TOOLS = [
    { name: 'phone_state', desc: '查看手机状态：屏幕宽高、密度、前台应用包名、电量、Android 版本。', props: {}, req: [] },
    { name: 'ui_tree', desc: '读取当前屏幕的可见控件树（文字、控件类型、id、可点击/可输入/可滚动、坐标）。每行开头是序号 index；[C]=可点 [L]=可长按 [E]=可输入 [S]=可滚动 [+/-]=勾选状态 [F]=有焦点 [x]=禁用；c(x,y) 是控件中心点坐标。用这个来“看”屏幕。', props: { limit: { type: 'integer', description: '最多返回多少个控件，默认 120，最大 400' } }, req: [] },
    { name: 'tap', desc: '点屏幕。给 x,y 点坐标；或给 text 点屏幕上包含这段文字的控件（可按 index 选第几个）。', props: { x: { type: 'integer' }, y: { type: 'integer' }, text: { type: 'string', description: '控件上的文字（包含匹配）' }, index: { type: 'integer', description: '匹配第几个，默认 0' } }, req: [] },
    { name: 'long_press', desc: '长按屏幕某个坐标。', props: { x: { type: 'integer' }, y: { type: 'integer' }, ms: { type: 'integer', description: '按住时长毫秒，默认 600' } }, req: ['x', 'y'] },
    { name: 'swipe', desc: '从 (x1,y1) 滑到 (x2,y2)。', props: { x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' }, ms: { type: 'integer', description: '滑动时长毫秒，默认 300' } }, req: ['x1', 'y1', 'x2', 'y2'] },
    { name: 'input_text', desc: '往当前屏幕的可输入框里填文字（先点一下输入框再调用更稳）。', props: { text: { type: 'string' } }, req: ['text'] },
    { name: 'press_key', desc: '按系统键：back 返回 / home 回桌面 / recents 最近任务 / notifications 下拉通知栏 / quicksettings 快捷设置 / lock 锁屏。', props: { key: { type: 'string', enum: ['back', 'home', 'recents', 'notifications', 'quicksettings', 'lock'] } }, req: ['key'] },
    { name: 'open_app', desc: '按应用名（如「微信」「设置」）或包名打开一个应用。', props: { app: { type: 'string' } }, req: ['app'] },
    { name: 'list_apps', desc: '列出手机上能启动的应用（名称 | 包名）。', props: {}, req: [] },
    { name: 'open_url', desc: '用浏览器打开一个 http/https 链接。', props: { url: { type: 'string' } }, req: ['url'] },
    { name: 'screenshot', desc: '截一张当前屏幕的图（会作为图片放进上下文给你看）。', props: {}, req: [] },
    { name: 'adb_shell', desc: '在手机上执行一条 ADB shell 命令（需要先在设置页配对并连接无线调试）。返回 {ok, exit, stdout}。'
      + ' uid 是 shell 不是 root，能跑 pm/am/settings/screencap/input 等。', props: { cmd: { type: 'string', description: '要执行的 shell 命令，例如 pm list packages | head -5' } }, req: ['cmd'] }
  ];

  function toolSpecs(){
    var arr = [];
    for (var i = 0; i < OPS_TOOLS.length; i++){
      var t = OPS_TOOLS[i];
      var props = {}, req = t.req || [];
      for (var k in t.props){ if (t.props.hasOwnProperty(k)) props[k] = t.props[k]; }
      arr.push({ type: 'function', function: { name: t.name, description: t.desc, parameters: { type: 'object', properties: props, required: req } } });
    }
    return arr;
  }
  function toolDisplayName(n){ return n || 'tool'; }

  function buildToolBlock(name, argsText, result){
    var det = document.createElement('details');
    det.className = 'toolmsg';
    var sm = document.createElement('summary');
    var ok = result && result.ok !== false;
    sm.textContent = (ok ? '✓ ' : '⚠ ') + toolDisplayName(name);
    det.appendChild(sm);
    var pre = document.createElement('pre');
    var txt = '';
    if (argsText) txt += '参数：' + String(argsText).slice(0, 2000) + '\n';
    if (result){
      var r = {};
      for (var k in result){ if (k !== 'image') r[k] = result[k]; }
      txt += '结果：' + JSON.stringify(r).slice(0, 4000);
    }
    pre.textContent = txt;
    det.appendChild(pre);
    return det;
  }

  var toolWaiters = {};
  window.onToolResult = function(cbId, ok, resultJson){
    var w = toolWaiters[cbId];
    if (!w) return;
    delete toolWaiters[cbId];
    clearTimeout(w.timer);
    var res = null;
    try { res = JSON.parse(resultJson || '{}'); } catch(e){ res = { ok: false, error: String(resultJson || '') }; }
    if (!res || typeof res !== 'object') res = { ok: false, error: String(res) };
    if (ok === false || ok === 'false') res.ok = false;
    w.resolve(res);
  };
  function callNativeTool(name, args){
    return new Promise(function(resolve){
      if (!state.native || !window.StrataNative.opsTool){ resolve({ ok: false, error: '没有原生桥' }); return; }
      var cbId = 't' + (++state.toolSeq);
      var timer = setTimeout(function(){ delete toolWaiters[cbId]; resolve({ ok: false, error: '工具执行超时' }); }, 60000);
      toolWaiters[cbId] = { resolve: resolve, timer: timer };
      try { window.StrataNative.opsTool(cbId, name, JSON.stringify(args || {})); }
      catch(e){ clearTimeout(timer); delete toolWaiters[cbId]; resolve({ ok: false, error: '调用失败：' + e.message }); }
    });
  }

  function buildRequestMessages(){
    var msgs = [];
    var lastImg = -1;
    for (var a = 0; a < state.messages.length; a++) if (state.messages[a].role === 'user' && state.messages[a].image) lastImg = a;
    for (var i = 0; i < state.messages.length; i++){
      var m = state.messages[i];
      if (m.role === 'tool'){
        msgs.push({ role: 'tool', tool_call_id: m.tool_call_id || '', content: m.content || '' });
        continue;
      }
      if (m.role === 'assistant'){
        if (m.toolCalls && m.toolCalls.length){
          var tcs = [];
          for (var t = 0; t < m.toolCalls.length; t++){
            tcs.push({ id: m.toolCalls[t].id, type: 'function', function: { name: m.toolCalls[t].name, arguments: m.toolCalls[t].arguments || '{}' } });
          }
          msgs.push({ role: 'assistant', content: m.content || '', tool_calls: tcs });
          continue;
        }
        if (!m.content) continue;
        msgs.push({ role: 'assistant', content: m.content });
        continue;
      }
      if (m.role === 'user'){
        if (m.image){
          msgs.push({ role: 'user', content: [
            { type: 'text', text: m.content || '' },
            { type: 'image_url', image_url: { url: m.image } }
          ] });
        } else {
          msgs.push({ role: 'user', content: m.content || '' });
        }
        continue;
      }
      msgs.push({ role: 'user', content: m.content || '' });
    }
    return msgs;
  }

  // ---------- 发送 ----------
  function createAssistantBubble(){
    var el = document.createElement('div');
    el.className = 'msg assistant';
    var md = document.createElement('div');
    md.className = 'md';
    md.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    el.appendChild(md);
    chat.appendChild(el);
    return el;
  }

  function requestModel(){
    var id = 'm' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    state.activeId = id;
    state.streamingText = '';
    state.streamingReasoning = '';
    var el = createAssistantBubble();
    state.streamingEl = el;
    scrollToBottom(true);
    if (!state.native){
      handleError(id, '预览模式：没有原生桥接，发不出去');
      return;
    }
    var payload = { id: id, url: state.url, key: state.token || state.key, model: state.model, effort: state.effort, messages: buildRequestMessages() };
    if (state.opsEnabled) payload.tools = toolSpecs();
    try {
      window.StrataNative.send(JSON.stringify(payload));
      setSending(true);
    } catch(e){
      handleError(id, '发送失败：' + e.message);
    }
  }

  function doSend(text){
    if (state.streaming) return;
    if (!state.url){ openSettings(); return; }
    if (!state.model){ openSheet(); return; }

    var img = state.pendingImage;
    state.pendingImage = null;
    renderImagePreview();
    addMsg('user', text, { image: img });
    state.agentRound = 0;
    state.agentAbort = false;
    requestModel();
  }

  function appendToolLine(text){
    var el = document.createElement('div');
    el.className = 'toolmsg running';
    el.textContent = text;
    chat.appendChild(el);
    scrollToBottom(true);
    return el;
  }

  async function runToolCalls(toolCalls, assistantEl){
    setSending(true);
    state.agentRound++;
    if (state.agentRound > 40){
      setSending(false);
      appendToolLine('⚠ 工具调用轮数上限到了，先停下。');
      return;
    }
    var pendingShots = [];
    for (var i = 0; i < toolCalls.length; i++){
      if (state.agentAbort) break;
      var tc = toolCalls[i];
      var args = {};
      var argsText = tc.arguments || '';
      try { args = argsText ? JSON.parse(argsText) : {}; } catch(e){ args = {}; }
      var line = appendToolLine('⏳ ' + toolDisplayName(tc.name) + ' …');
      var res = await callNativeTool(tc.name, args);
      if (res && res.ok !== false && res.image && typeof res.image === 'string' && res.image.indexOf('data:image') === 0){
        pendingShots.push(res.image);
        res.image = '[截图已放进下一轮图片]';
      }
      var resultText = JSON.stringify(res);
      if (resultText.length > 12000) resultText = resultText.slice(0, 12000) + '…(截断)';
      state.messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content: resultText });
      line.replaceWith(buildToolBlock(tc.name, argsText, res));
      scrollToBottom(false);
    }
    // 截图放到所有 tool 消息之后，保证 tool 消息紧跟 assistant 的 tool_calls
    // （多个用户消息按顺序，最后一个用户消息会被展开成 text+image_url，text 留空）
    for (var s = 0; s < pendingShots.length; s++){
      state.messages.push({ role: 'user', content: '', image: pendingShots[s], hidden: true });
    }
    var c = ensureConv(); c.messages = state.messages; touchConv();
    if (state.agentAbort){ state.agentAbort = false; setSending(false); return; }
    requestModel();
  }

  function sendMessage(){
    var text = (input.value || '').trim();
    if (!text && !state.pendingImage) return;
    if (state.streaming){ abortStream(); return; }
    input.value = ''; autoGrow();
    doSend(text);
  }

  function abortStream(){
    state.agentAbort = true;
    if (!state.native) return;
    try { window.StrataNative.abort(); } catch(e){}
  }

  // ---------- native callbacks ----------
  window.onDelta = function(id, piece){
    if (id !== state.activeId) return;
    state.streamingText += piece;
    if (state.streamingEl) setStreamingBubble(state.streamingEl, state.streamingText, false);
  };

  window.onReasoning = function(id, piece){
    if (id !== state.activeId) return;
    state.streamingReasoning += piece;
    var el = state.streamingEl;
    if (!el) return;
    var det = el.querySelector('details.reasoning');
    if (!det){
      det = buildReasoning('', true);
      el.insertBefore(det, el.firstChild);
    }
    var body = det.querySelector('.rbody');
    if (body) body.textContent = state.streamingReasoning;
    if (body) body.scrollTop = body.scrollHeight;
    scrollToBottom(false);
  };

  function setReasoningBody(el, text){
    if (!el || !text) return;
    var det = el.querySelector('details.reasoning');
    if (!det) det = buildReasoning(text, false);
    else det.querySelector('.rbody').textContent = text;
    el.insertBefore(det, el.firstChild);
  }

  window.onImagePicked = function(){
    try {
      var d = window.StrataNative.takeImage();
      if (d){ state.pendingImage = d; renderImagePreview(); }
    } catch(e){}
  };
  window.onImageError = function(msg){
    if (state.native && window.StrataNative.toast) window.StrataNative.toast(msg || '图片读取失败');
  };

  window.onDone = function(id, aborted, statsJson, toolCallsJson){
    if (id !== state.activeId) return;
    setSending(false);
    var stats = null;
    try { stats = statsJson ? JSON.parse(statsJson) : null; } catch(e){ stats = null; }
    if (stats && !stats.usage && !stats.timings) stats = null;
    var toolCalls = [];
    try { toolCalls = toolCallsJson ? JSON.parse(toolCallsJson) : []; } catch(e){ toolCalls = []; }
    if (!Array.isArray(toolCalls)) toolCalls = [];
    var reasoning = state.streamingReasoning || '';
    var assistantMsg = { role: 'assistant', content: state.streamingText, reasoning: reasoning, stats: stats };
    if (toolCalls.length && !aborted) assistantMsg.toolCalls = toolCalls;
    state.messages.push(assistantMsg);
    var c = ensureConv();
    c.messages = state.messages;
    touchConv();
    var el = state.streamingEl;
    if (el){
      if (!toolCalls.length || aborted){
        setReasoningBody(el, reasoning);
        setStreamingBubble(el, state.streamingText, true);
        var mEl = buildMeta(stats);
        if (mEl) el.appendChild(mEl);
      }
      var finalText = state.streamingText;
      if (finalText){
        var act = document.createElement('div');
        act.className = 'msg-actions';
        var cp = document.createElement('button');
        cp.innerHTML = copySvg() + '<span>复制</span>';
        cp.onclick = function(){
          var c = ensureConv();
          if (c && c.messages.length) finalText = c.messages[c.messages.length - 1].content;
          if (state.native && window.StrataNative.copyText) window.StrataNative.copyText(finalText);
          cp.querySelector('span').textContent = '已复制';
          setTimeout(function(){ cp.querySelector('span').textContent = '复制'; }, 1400);
        };
        act.appendChild(cp);
        el.appendChild(act);
      } else if (aborted && !toolCalls.length){
        var md = el.querySelector('.md'); if (md) md.innerHTML = '<span style="color:var(--ink-3)">（已停止）</span>';
      }
    }
    state.activeId = null;
    state.streamingEl = null;
    state.streamingText = '';
    state.streamingReasoning = '';
    scrollToBottom(false);
    if (toolCalls.length && !aborted){
      // 把这一轮助手消息（含工具调用）渲染成带工具块的正式气泡
      if (el){ el.remove(); }
      renderMsgInto(chat, assistantMsg);
      runToolCalls(toolCalls, el);
    }
  };

  window.onError = function(id, msg){
    if (id !== state.activeId) return;
    handleError(id, msg);
  };

  function handleError(id, msg){
    setSending(false);
    if (state.streamingEl){
      state.streamingEl.classList.add('error');
      var md = state.streamingEl.querySelector('.md');
      var a = document.createElement('div');
      a.textContent = '出错了：' + msg;
      if (md) md.replaceWith(a); else state.streamingEl.appendChild(a);
    } else {
      addMsg('assistant', '出错了：' + msg, { error: true });
    }
    state.activeId = null;
    state.streamingText = '';
  }

  function renderImagePreview(){
    var box = $('imgPreview');
    if (!box) return;
    if (!state.pendingImage){ box.classList.add('hide'); box.innerHTML = ''; return; }
    box.classList.remove('hide');
    box.innerHTML = '';
    var im = document.createElement('img');
    im.src = state.pendingImage;
    var rm = document.createElement('button');
    rm.textContent = '×';
    rm.setAttribute('aria-label', '移除图片');
    rm.onclick = function(){ state.pendingImage = null; renderImagePreview(); };
    box.appendChild(im);
    box.appendChild(rm);
  }

  // ---------- events ----------
  function autoGrow(){
    input.style.height = 'auto';
    input.style.height = Math.min(128, input.scrollHeight) + 'px';
  }
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', function(e){
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing){
      e.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('focus', function(){ setTimeout(function(){ scrollToBottom(true); }, 250); });
  btnSend.addEventListener('click', sendMessage);
  if ($('btnImage')) $('btnImage').addEventListener('click', function(){
    if (state.native && window.StrataNative.pickImage) window.StrataNative.pickImage();
  });
  $('btnMenu').addEventListener('click', openDrawer);
  $('drawerMask').addEventListener('click', closeDrawer);
  $('drawerClose').addEventListener('click', closeDrawer);
  $('btnSettings').addEventListener('click', openSettings);
  $('sheetMask').addEventListener('click', closeSheet);
  $('modelChip').addEventListener('click', openSheet);
  $('topModel').addEventListener('click', openSheet);
  $('btnManage').addEventListener('click', function(){ closeSheet(); openSettings(); });
  $('btnNew').addEventListener('click', newConv);
  $('btnNewTop').addEventListener('click', newConv);
  $('setBack').addEventListener('click', function(){ closeSettings(); });
  $('btnFetch').addEventListener('click', connectAndFetch);
  if ($('btnLogin')) $('btnLogin').addEventListener('click', doLogin);
  if ($('btnLogout')) $('btnLogout').addEventListener('click', doLogout);
  bindSeg('segMode', function(v){ ui.mode = v; });
  bindSeg('segFont', function(v){ ui.font = v; });
  bindSeg('segOps', function(v){
    state.opsEnabled = (v === 'on');
    saveOpsPref();
    pollOpsReady();
    if (state.opsEnabled && !state.opsReady && state.native && window.StrataNative.openOpsSettings){
      // 用户点了「开」但无障碍还没开 → 直接带去系统设置
      try { window.StrataNative.openOpsSettings(); } catch(e){}
    }
  });
  if ($('btnOpsPerm')) $('btnOpsPerm').addEventListener('click', function(){
    if (state.native && window.StrataNative.openOpsSettings){
      try { window.StrataNative.openOpsSettings(); } catch(e){}
    }
  });

  if ($('btnWireless')) $('btnWireless').addEventListener('click', function(){
    if (state.native && window.StrataNative.openWirelessDebugSettings){
      try { window.StrataNative.openWirelessDebugSettings(); } catch(e){}
    }
  });
  if ($('btnAdbPair')) $('btnAdbPair').addEventListener('click', adbPair);
  if ($('btnAdbConnect')) $('btnAdbConnect').addEventListener('click', adbConnect);
  if ($('btnAdbDisconnect')) $('btnAdbDisconnect').addEventListener('click', adbDisconnect);

  // ---------- ADB 通道（v3.3） ----------
  var adbWaiters = {};
  var adbSeq = 0;
  function adbCall(method, args){
    return new Promise(function(resolve){
      if (!state.native || !window.StrataNative[method]){ resolve({ ok: false, error: '没有原生桥' }); return; }
      var cbId = 'adb' + (++adbSeq);
      var timer = setTimeout(function(){ delete adbWaiters[cbId]; resolve({ ok: false, error: '超时' }); }, 30000);
      adbWaiters[cbId] = { resolve: resolve, timer: timer };
      try { window.StrataNative[method].apply(window.StrataNative, [cbId].concat(args || [])); }
      catch(e){ clearTimeout(timer); delete adbWaiters[cbId]; resolve({ ok: false, error: '调用失败：' + e.message }); }
    });
  }
  window.onAdbResult = function(cbId, ok, json){
    var w = adbWaiters[cbId];
    if (!w) return;
    delete adbWaiters[cbId];
    clearTimeout(w.timer);
    var obj = {};
    try { obj = JSON.parse(json || '{}'); } catch(e){ obj = {}; }
    obj.ok = !!ok || obj.ok === true;
    w.resolve(obj);
  };
  function refreshAdbUi(){
    var h = $('adbHint');
    if (!h) return;
    var connected = false;
    try { connected = !!(state.native && window.StrataNative.adbStatus && JSON.parse(window.StrataNative.adbStatus()).connected); } catch(e){}
    h.textContent = connected ? '已连接 · 模型可调用 adb_shell' : '还没连接';
    h.className = 'hint ' + (connected ? 'ok' : '');
  }
  function adbPair(){
    var host = $('adbHost') ? $('adbHost').value.trim() : '';
    var port = $('adbPairPort') ? parseInt($('adbPairPort').value, 10) : 0;
    var code = $('adbCode') ? $('adbCode').value.trim() : '';
    if (!port || !code){ if ($('adbHint')) $('adbHint').textContent = '配对要填配对端口和 6 位配对码'; return; }
    if ($('adbHint')) { $('adbHint').textContent = '配对中…'; $('adbHint').className = 'hint'; }
    adbCall('adbPair', [host, port, code]).then(function(r){
      if (r && r.ok){ if ($('adbHint')) { $('adbHint').textContent = '配对成功，现在点「连接」'; $('adbHint').className = 'hint ok'; } }
      else if ($('adbHint')) { $('adbHint').textContent = (r && r.error) || '配对失败'; $('adbHint').className = 'hint bad'; }
    });
  }
  function adbConnect(){
    var host = $('adbHost') ? $('adbHost').value.trim() : '';
    var port = $('adbPort') ? parseInt($('adbPort').value, 10) : 0;
    if ($('adbHint')) { $('adbHint').textContent = '连接中…'; $('adbHint').className = 'hint'; }
    adbCall('adbConnect', [host, port]).then(function(r){
      if (r && r.ok){ if ($('adbHint')) { $('adbHint').textContent = '已连接 · 模型可调用 adb_shell'; $('adbHint').className = 'hint ok'; } }
      else if ($('adbHint')) { $('adbHint').textContent = (r && r.error) || '连接失败'; $('adbHint').className = 'hint bad'; }
    });
  }
  function adbDisconnect(){
    try { if (state.native && window.StrataNative.adbDisconnect) window.StrataNative.adbDisconnect(); } catch(e){}
    if ($('adbHint')) { $('adbHint').textContent = '已断开'; $('adbHint').className = 'hint'; }
  }

  // ---------- insets from native（原生传的是设备像素，这里换算成 CSS 像素） ----------
  // 键盘弹起时原生自己把 WebView 底边抬起（bottomMargin 动画），所以 --kb 恒为 0，
  // 不再重复加 padding，否则输入框会被顶到顶栏下面去。
  window.__insets = function(top, bottom, kb){
    var dpr = window.devicePixelRatio || 1;
    var t = (Number(top) || 0) / dpr;
    var b = (Number(bottom) || 0) / dpr;
    root.style.setProperty('--safe-top', t + 'px');
    root.style.setProperty('--kb', '0px');
    root.style.setProperty('--safe-bottom', kb ? '0px' : (b + 'px'));
    if (kb){
      requestAnimationFrame(function(){ scrollToBottom(true); });
      setTimeout(function(){ scrollToBottom(true); }, 240);
    }
  };

  // ---------- init ----------
  loadConfig();
  if (state.token && !state.url) state.url = GW_URL;
  loadUi();
  loadConvs();
  loadOpsPref();
  pollOpsReady();
  refreshAdbUi();
  applyConfig();
  renderChatList();
  if (state.convs.length){
    state.curId = state.convs[0].id;
    switchConv(state.convs[0].id);
  } else {
    updateWelcome();
  }
  window.addEventListener('resize', autoGrow);
  try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(){ if (ui.mode === 'system') applyUi(); }); } catch(e){}
  autoGrow();
})();
