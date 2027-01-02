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
    curId: null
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
    state.messages = c.messages.map(function(m){ return { role: m.role, content: m.content, image: m.image || null, reasoning: m.reasoning || '', stats: m.stats || null }; });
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

  // ---------- 设置页 ----------
  function openSettings(){
    closeDrawer(); closeSheet();
    $('inUrl').value = state.url;
    $('inKey').value = state.key;
    $('hint').textContent = '支持 Strata 的 /v1 接口（OpenAI 兼容）。';
    $('hint').className = 'hint';
    renderSetModels();
    renderUiSettings();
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
        var md = document.createElement('div');
        md.className = 'md';
        md.innerHTML = msg.content ? mdToHtml(msg.content) : '<span class="typing"><i></i><i></i><i></i></span>';
        a.appendChild(md);
      }
      var mstats = buildMeta(msg.stats);
      if (mstats && !isError) a.appendChild(mstats);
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

  // ---------- 发送 ----------
  function doSend(text){
    if (state.streaming) return;
    if (!state.url){ openSettings(); return; }
    if (!state.model){ openSheet(); return; }

    var img = state.pendingImage;
    state.pendingImage = null;
    renderImagePreview();
    addMsg('user', text, { image: img });
    var id = 'm' + Date.now();
    state.activeId = id;
    state.streamingText = '';
    state.streamingReasoning = '';

    var el = document.createElement('div');
    el.className = 'msg assistant';
    var md = document.createElement('div');
    md.className = 'md';
    md.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    el.appendChild(md);
    chat.appendChild(el);
    state.streamingEl = el;
    scrollToBottom(true);

    var msgs = [];
    var lastImg = -1;
    for (var a = 0; a < state.messages.length; a++) if (state.messages[a].role === 'user' && state.messages[a].image) lastImg = a;
    for (var i = 0; i < state.messages.length; i++){
      var m = state.messages[i];
      if (m.role === 'assistant' && !m.content) continue;
      if (i === lastImg){
        msgs.push({ role: 'user', content: [
          { type: 'text', text: m.content || '' },
          { type: 'image_url', image_url: { url: m.image } }
        ] });
      } else {
        msgs.push({ role: m.role, content: m.content });
      }
    }
    if (!state.native){
      handleError(id, '预览模式：没有原生桥接，发不出去');
      return;
    }
    try {
      window.StrataNative.send(JSON.stringify({
        id: id, url: state.url, key: state.key, model: state.model, effort: state.effort, messages: msgs
      }));
      setSending(true);
    } catch(e){
      handleError(id, '发送失败：' + e.message);
    }
  }

  function sendMessage(){
    var text = (input.value || '').trim();
    if (!text && !state.pendingImage) return;
    if (state.streaming){ abortStream(); return; }
    input.value = ''; autoGrow();
    doSend(text);
  }

  function abortStream(){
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

  window.onDone = function(id, aborted, statsJson){
    if (id !== state.activeId) return;
    setSending(false);
    var stats = null;
    try { stats = statsJson ? JSON.parse(statsJson) : null; } catch(e){ stats = null; }
    if (stats && !stats.usage && !stats.timings) stats = null;
    var reasoning = state.streamingReasoning || '';
    state.messages.push({ role: 'assistant', content: state.streamingText, reasoning: reasoning, stats: stats });
    var c = ensureConv();
    c.messages = state.messages;
    touchConv();
    var el = state.streamingEl;
    if (el){
      setReasoningBody(el, reasoning);
      setStreamingBubble(el, state.streamingText, true);
      var mEl = buildMeta(stats);
      if (mEl) el.appendChild(mEl);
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
      } else if (aborted){
        var md = el.querySelector('.md'); if (md) md.innerHTML = '<span style="color:var(--ink-3)">（已停止）</span>';
      }
    }
    state.activeId = null;
    state.streamingEl = null;
    state.streamingText = '';
    state.streamingReasoning = '';
    scrollToBottom(false);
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
  bindSeg('segMode', function(v){ ui.mode = v; });
  bindSeg('segFont', function(v){ ui.font = v; });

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
  loadUi();
  loadConvs();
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
