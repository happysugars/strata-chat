(function(){
  'use strict';

  var $ = function(id){ return document.getElementById(id); };
  var chat = $('chat');
  var input = $('input');
  var btnSend = $('btnSend');
  var modelChip = $('modelChip');
  var modelRow = $('modelRow');
  var sendIcon = $('sendIcon');

  var CONV_KEY = 'strata_conversations_v1';

  var state = {
    url: '',
    key: '',
    model: '',
    models: [],
    messages: [],
    streaming: false,
    activeId: null,
    streamingEl: null,
    streamingText: '',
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

  function renderInline(escaped){
    var s = escaped;
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\n/g, '<br>');
    return s;
  }

  function mdToHtml(text){
    var e = esc(text);
    var parts = e.split(/```/);
    var out = '';
    for (var i = 0; i < parts.length; i++){
      if (i % 2 === 1){
        out += '<pre><code>' + parts[i] + '</code></pre>';
      } else {
        out += renderInline(parts[i]);
      }
    }
    return out;
  }

  function timeNow(){
    var d = new Date();
    return ('0'+d.getHours()).slice(-2) + ':' + ('0'+d.getMinutes()).slice(-2);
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

  function buildWelcome(){
    var w = $('welcome');
    w.innerHTML = ''
      + '<div class="orb"></div>'
      + '<h2>Strata</h2>'
      + '<p>贴一句去，路上也能问。<br>点左上角三条杠，设置里接上服务。</p>';
  }

  // ---------- conversations (localStorage) ----------
  function loadConvs(){
    try {
      var raw = localStorage.getItem(CONV_KEY);
      if (!raw) return;
      var arr = JSON.parse(raw);
      if (Array.isArray(arr)){
        state.convs = arr.filter(function(c){ return c && c.id && Array.isArray(c.messages); });
      }
    } catch(e){ state.convs = []; }
  }

  function saveConvs(){
    try { localStorage.setItem(CONV_KEY, JSON.stringify(state.convs)); } catch(e){}
  }

  function curConv(){
    for (var i=0;i<state.convs.length;i++){
      if (state.convs[i].id === state.curId) return state.convs[i];
    }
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
    var t = String(text || '').replace(/\s+/g,' ').trim();
    if (t.length > 18) t = t.slice(0, 18) + '…';
    return t || '新对话';
  }

  function touchConv(){
    var c = ensureConv();
    if (c.title === '新对话' && c.messages.length){
      for (var i=0;i<c.messages.length;i++){
        if (c.messages[i].role === 'user' && c.messages[i].content){
          c.title = titleFrom(c.messages[i].content); break;
        }
      }
    }
    c.updatedAt = Date.now();
    state.convs.sort(function(a,b){ return b.updatedAt - a.updatedAt; });
    saveConvs();
    renderChatList();
  }

  function fmtTime(ts){
    var d = new Date(ts);
    var now = new Date();
    if (d.toDateString() === now.toDateString()){
      return ('0'+d.getHours()).slice(-2) + ':' + ('0'+d.getMinutes()).slice(-2);
    }
    return (d.getMonth()+1) + '/' + d.getDate();
  }

  function renderChatList(){
    var box = $('chatList');
    if (!box) return;
    if (!state.convs.length){
      box.innerHTML = '<div class="chat-empty">还没有对话，点「新对话」开始。</div>';
      return;
    }
    var html = '';
    for (var i=0;i<state.convs.length;i++){
      var c = state.convs[i];
      var on = c.id === state.curId ? ' on' : '';
      html += '<button class="chat-item'+on+'" data-id="'+esc(c.id)+'">'
        + '<span class="t">'+esc(c.title || '新对话')+'</span>'
        + '<span class="time">'+fmtTime(c.updatedAt || Date.now())+'</span>'
        + '</button>';
    }
    box.innerHTML = html;
    var items = box.querySelectorAll('.chat-item');
    for (var k=0;k<items.length;k++){
      items[k].onclick = function(){
        switchConv(this.getAttribute('data-id'));
        closeDrawer();
      };
    }
  }

  function switchConv(id){
    if (state.streaming) { abortStream(); }
    var c = null;
    for (var i=0;i<state.convs.length;i++) if (state.convs[i].id === id) c = state.convs[i];
    if (!c) return;
    state.curId = id;
    state.messages = c.messages.map(function(m){ return { role: m.role, content: m.content }; });
    state.activeId = null;
    state.streamingEl = null;
    state.streamingText = '';
    chat.innerHTML = '';
    for (var j=0;j<state.messages.length;j++){
      var el = renderMsg(state.messages[j]);
      if (el) chat.appendChild(el);
    }
    renderChatList();
    updateWelcome();
    scrollToBottom(true);
  }

  function newConv(){
    if (state.streaming) { abortStream(); }
    var c = { id: 'c' + Date.now() + Math.floor(Math.random()*1000), title: '新对话', updatedAt: Date.now(), messages: [] };
    state.convs.unshift(c);
    state.curId = c.id;
    saveConvs();
    state.messages = [];
    state.activeId = null;
    state.streamingEl = null;
    state.streamingText = '';
    chat.innerHTML = '';
    renderChatList();
    updateWelcome();
    closeDrawer();
  }

  // ---------- drawer ----------
  function openDrawer(){
    renderChatList();
    updateDrawerModel();
    $('drawerMask').classList.add('show');
    $('drawer').classList.add('show');
  }
  function closeDrawer(){
    $('drawerMask').classList.remove('show');
    $('drawer').classList.remove('show');
  }
  function updateDrawerModel(){
    var el = $('drawerModel');
    if (el) el.textContent = state.model ? ('当前模型：' + state.model) : '未选模型 · 点「设置」连接服务';
  }

  // ---------- config ----------
  function applyConfig(){
    if (modelChip) modelChip.textContent = state.model || '未选模型';
    updateDrawerModel();
    if (modelRow) {
      if (!state.models.length){
        modelRow.innerHTML = '<span class="lbl">MODEL</span><span style="font-size:12.5px;color:var(--muted)">请先到设置里连接并获取模型</span>';
      } else {
        modelRow.innerHTML = '<span class="lbl">MODEL</span><select id="selModel"></select>';
        var sel = document.getElementById('selModel');
        for (var i=0;i<state.models.length;i++){
          var o = document.createElement('option');
          o.value = state.models[i].id;
          o.textContent = state.models[i].id;
          if (state.models[i].id === state.model) o.selected = true;
          sel.appendChild(o);
        }
        sel.onchange = function(){ state.model = sel.value; if (modelChip) modelChip.textContent = state.model; saveConfig(); updateDrawerModel(); };
      }
    }
  }

  function loadConfig(){
    if (!state.native) return;
    try {
      var c = JSON.parse(window.StrataNative.getConfig() || '{}');
      state.url = c.url || '';
      state.key = c.key || '';
      state.model = c.model || '';
    } catch(e){}
  }

  function saveConfig(){
    if (!state.native) return;
    try { window.StrataNative.setConfig(state.url, state.key, state.model); } catch(e){}
  }

  // ---------- settings sheet ----------
  function openSheet(opts){
    opts = opts || {};
    closeDrawer();
    $('sheetMask').classList.add('show');
    $('sheet').classList.add('show');
    $('sheetTitle').textContent = opts.title || '设置';
    $('inUrl').value = state.url;
    $('inKey').value = state.key;
    $('hint').textContent = '支持 Strata 的 /v1 接口（OpenAI 兼容）。';
    $('hint').className = 'hint';
    renderModelPick();
  }
  function closeSheet(){
    $('sheetMask').classList.remove('show');
    $('sheet').classList.remove('show');
  }

  function renderModelPick(){
    var box = $('modelPick');
    if (!state.models.length){ box.innerHTML = ''; return; }
    var html = '';
    for (var i=0;i<state.models.length;i++){
      var id = state.models[i].id;
      var on = id === state.model ? ' on' : '';
      html += '<button class="m'+on+'" data-id="'+esc(id)+'"><span>'+esc(id)+'</span>'+(on ? '<small>当前</small>' : '')+'</button>';
    }
    box.innerHTML = html;
    var btns = box.querySelectorAll('.m');
    for (var k=0;k<btns.length;k++){
      btns[k].onclick = function(){ state.model = this.getAttribute('data-id'); renderModelPick(); saveConfig(); applyConfig(); };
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
    if (!ok){
      hint.textContent = payload || '拉取失败';
      hint.className = 'hint bad';
      return;
    }
    try {
      var data = JSON.parse(payload);
      var list = (data && data.data) || [];
      state.models = list.map(function(x){ return { id: x.id || x.name || String(x) }; });
      if (!state.model && state.models.length) state.model = state.models[0].id;
      if (state.models.length && !state.models.some(function(m){ return m.id === state.model; })) state.model = state.models[0].id;
      hint.textContent = '连接成功，' + state.models.length + ' 个模型。';
      hint.className = 'hint ok';
      renderModelPick();
      applyConfig();
      saveConfig();
    } catch(e){
      hint.textContent = '返回解析失败：' + e.message;
      hint.className = 'hint bad';
    }
  };

  // ---------- chat rendering ----------
  function addMsg(role, text, opts){
    opts = opts || {};
    var msg = { role: role, content: text || '' };
    state.messages.push(msg);
    var c = ensureConv();
    c.messages = state.messages;
    touchConv();
    var el = renderMsg(msg, opts.error);
    if (el) chat.appendChild(el);
    scrollToBottom(true);
    updateWelcome();
    return el;
  }

  function renderMsg(msg, isError){
    if (msg.role === 'user'){
      var u = document.createElement('div');
      u.className = 'msg user';
      var b = document.createElement('div');
      b.className = 'bubble';
      b.textContent = msg.content;
      u.appendChild(b);
      return u;
    }
    if (msg.role === 'assistant'){
      var a = document.createElement('div');
      a.className = 'msg assistant';
      var av = document.createElement('div'); av.className = 'avatar';
      var ab = document.createElement('div');
      ab.className = 'bubble' + (isError ? ' error' : '');
      ab.innerHTML = msg.content ? mdToHtml(msg.content) : '<span class="typing"><i></i><i></i><i></i></span>';
      a.appendChild(av); a.appendChild(ab);
      return a;
    }
    return null;
  }

  function setStreamingBubble(el, text, done){
    if (!el) return;
    var b = el.querySelector('.bubble');
    if (!b) return;
    if (done){
      b.classList.remove('error');
      b.innerHTML = mdToHtml(text);
    } else {
      b.innerHTML = mdToHtml(text) + '<span class="cursor"></span>';
    }
    scrollToBottom(false);
  }

  function setSending(on){
    state.streaming = on;
    if (on){
      btnSend.classList.add('stop');
      if (sendIcon) sendIcon.style.display = 'none';
    } else {
      btnSend.classList.remove('stop');
      if (sendIcon) sendIcon.style.display = '';
    }
  }

  // ---------- send ----------
  function sendMessage(){
    var text = (input.value || '').trim();
    if (!text) return;
    if (state.streaming){ abortStream(); return; }
    if (!state.url){ openSheet({title:'先连接服务'}); return; }
    if (!state.model){ openSheet({title:'先选模型'}); return; }

    addMsg('user', text);
    input.value = ''; autoGrow();
    var id = 'm' + Date.now();
    state.activeId = id;
    state.streamingText = '';

    var el = document.createElement('div');
    el.className = 'msg assistant';
    var av = document.createElement('div'); av.className = 'avatar';
    var ab = document.createElement('div'); ab.className = 'bubble';
    ab.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    el.appendChild(av); el.appendChild(ab);
    chat.appendChild(el);
    el._bubble = ab;
    state.streamingEl = el;
    scrollToBottom(true);

    var msgs = [];
    for (var i=0;i<state.messages.length;i++){
      var m = state.messages[i];
      if (m.content === '' && m.role === 'assistant') continue;
      msgs.push({ role: m.role, content: m.content });
    }

    if (!state.native){ return; }
    try {
      window.StrataNative.send(JSON.stringify({
        id: id, url: state.url, key: state.key, model: state.model, messages: msgs
      }));
      setSending(true);
    } catch(e){
      handleError(id, '发送失败：' + e.message);
    }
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

  window.onDone = function(id, aborted, usage){
    if (id !== state.activeId) return;
    setSending(false);
    var txt = state.streamingText;
    if (aborted) txt = txt ? txt + '\n\n（已停止）' : '（已停止）';
    state.messages.push({ role: 'assistant', content: state.streamingText });
    var c = ensureConv();
    c.messages = state.messages;
    touchConv();
    if (state.streamingEl) setStreamingBubble(state.streamingEl, txt || '(空)', true);
    state.activeId = null;
    state.streamingEl = null;
    state.streamingText = '';
  };

  window.onError = function(id, msg){
    if (id !== state.activeId) return;
    handleError(id, msg);
  };

  function handleError(id, msg){
    setSending(false);
    if (state.streamingEl){
      var b = state.streamingEl._bubble || state.streamingEl.querySelector('.bubble');
      if (b){ b.classList.add('error'); b.textContent = '出错了：' + msg; }
      state.streamingEl = null;
    } else {
      addMsg('assistant', '出错了：' + msg, { error: true });
    }
    state.activeId = null;
    state.streamingText = '';
  }

  // ---------- UI events ----------
  function autoGrow(){
    input.style.height = 'auto';
    input.style.height = Math.min(132, input.scrollHeight) + 'px';
  }

  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', function(e){
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing){
      e.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('focus', function(){
    setTimeout(function(){ scrollToBottom(true); }, 320);
  });
  btnSend.addEventListener('click', sendMessage);
  $('btnMenu').addEventListener('click', openDrawer);
  $('drawerMask').addEventListener('click', closeDrawer);
  $('drawerClose').addEventListener('click', closeDrawer);
  $('btnSettings').addEventListener('click', function(){ openSheet({title:'设置'}); });
  $('sheetMask').addEventListener('click', closeSheet);
  $('sheetClose').addEventListener('click', closeSheet);
  $('btnFetch').addEventListener('click', connectAndFetch);
  $('btnSave').addEventListener('click', function(){
    state.url = ($('inUrl').value || '').trim();
    state.key = ($('inKey').value || '').trim();
    saveConfig(); applyConfig(); closeSheet();
  });
  $('btnNew').addEventListener('click', newConv);

  // keyboard / insets from native
  // 新版原生会把 WebView 的底边缩到键盘上沿（跟浏览器一样真 resize）。那种时候网页再拿 --kb 推一次，
  // 就等于顶了两份、输入框飞到上面去。所以先看窗口有没有变矮：变矮了就不推，只有没变矮（老设备/没缩）才兜底。
  var kbBaseH = null;
  window.__insets = function(top, bottom, kb){
    var root = document.documentElement;
    var b = Number(bottom) || 0;
    var t = Number(top) || 0;
    root.style.setProperty('--safe-top', t + 'px');
    if (kb){
      requestAnimationFrame(function(){
        var shrunk = kbBaseH != null && (kbBaseH - window.innerHeight) > Math.max(40, b * 0.35);
        root.style.setProperty('--kb', shrunk ? '0px' : (b + 'px'));
        root.style.setProperty('--safe-bottom', '0px');
        scrollToBottom(true);
      });
    } else {
      requestAnimationFrame(function(){
        root.style.setProperty('--kb', '0px');
        root.style.setProperty('--safe-bottom', b + 'px');
        kbBaseH = window.innerHeight;
      });
    }
  };

  // ---------- 液态玻璃：高光跟着手指走 ----------
  (function(){
    var GL = '.composer,.sheet,.drawer,.msg.assistant .bubble';
    var litEl = null, active = false;
    function paint(e){
      if (!e.target || !e.target.closest) return;
      var el = e.target.closest(GL);
      if (!el) return;
      var r = el.getBoundingClientRect();
      el.style.setProperty('--gx', Math.round(e.clientX - r.left) + 'px');
      el.style.setProperty('--gy', Math.round(e.clientY - r.top) + 'px');
      if (litEl !== el){
        if (litEl) litEl.classList.remove('lit');
        litEl = el;
        el.classList.add('lit');
      }
    }
    window.addEventListener('pointerdown', function(e){ active = true; paint(e); }, {passive:true});
    window.addEventListener('pointermove', function(e){ if (active) paint(e); }, {passive:true});
    function up(){
      active = false;
      if (litEl){
        var el = litEl; litEl = null;
        setTimeout(function(){ el.classList.remove('lit'); }, 260);
      }
    }
    window.addEventListener('pointerup', up, {passive:true});
    window.addEventListener('pointercancel', up, {passive:true});
  })();

  // ---------- init ----------
  buildWelcome();
  loadConfig();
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
  autoGrow();
})();
