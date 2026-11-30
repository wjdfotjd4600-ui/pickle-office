/* =========================================================
   합동 비서실 · app.js
   우남봇 · 래봇 · GPT  /  Supabase 실시간 채팅 + 업무 보드
   ========================================================= */
(function () {
  "use strict";

  /* ------------------------- 설정 ------------------------- */
  var CFG = window.PICKLE_OFFICE_CONFIG || {};
  var PIN = String(CFG.pin || "4600");
  var UNLOCK_KEY = "po.unlock.v1";
  var UNLOCK_TTL = 24 * 60 * 60 * 1000; // 24시간

  var ROOMS = [
    { id: "작전실",        icon: "🗂️", note: "메인 데스크" },
    { id: "블로그 스튜디오", icon: "✍️", note: "글쓰기" },
    { id: "재테크 상황실",  icon: "📈", note: "체험단·설문" },
    { id: "회의실",        icon: "🗣️", note: "회의" },
    { id: "휴게실",        icon: "☕", note: "라운지" }
  ];

  var AGENTS = {
    woonambot: { id: "woonambot", name: "우남봇", sprite: "ch-woonambot", cls: "woonam" },
    raebot:    { id: "raebot",    name: "래봇",   sprite: "ch-raebot",    cls: "rae" },
    gpt:       { id: "gpt",       name: "GPT",   sprite: "ch-gpt",        cls: "gpt" }
  };
  var AGENT_ORDER = ["woonambot", "raebot", "gpt"];
  var ME = { name: "정래성", sprite: "ch-user" };

  var DECOR = {
    "작전실": '<div class="decor d-white"></div><div class="decor d-monitor"><div class="scr"></div><div class="stand"></div><div class="base"></div></div>',
    "블로그 스튜디오": '<div class="decor d-shelf"><span></span><span></span><span></span></div><div class="decor d-monitor"><div class="scr chart"></div><div class="stand"></div><div class="base"></div></div>',
    "재테크 상황실": '<div class="decor d-monitor"><div class="scr green"></div><div class="stand"></div><div class="base"></div></div><div class="decor d-robot"></div>',
    "회의실": '<div class="decor d-table"></div><div class="decor d-plant"><div class="leaf"></div><div class="pot"></div></div>',
    "휴게실": '<div class="decor d-sofa"></div><div class="decor d-plant"><div class="leaf"></div><div class="pot"></div></div>'
  };

  /* ------------------------- 상태 ------------------------- */
  var state = {
    agents: {},          // id -> row
    tasks: [],
    messages: [],
    filter: "전체",      // 채팅 필터
    unlocked: false,
    conn: "init",
    demo: false
  };

  var sb = null;
  var channel = null;

  /* ------------------------- 유틸 ------------------------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function mentionify(escaped) {
    return escaped.replace(/@(우남봇|래봇|GPT)/g, '<span class="at">@$1</span>');
  }
  function timeKST(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Seoul" });
    } catch (e) {
      return d.toTimeString().slice(0, 5);
    }
  }
  function dayKST(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleDateString("ko-KR", { month: "numeric", day: "numeric", timeZone: "Asia/Seoul" });
    } catch (e) { return ""; }
  }
  function toast(msg) {
    var el = document.createElement("div");
    el.textContent = msg;
    el.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:80;background:#4a3b2a;color:#fff8ec;font-size:12px;padding:8px 14px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.2);opacity:0;transition:.25s";
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.style.opacity = "1"; });
    setTimeout(function () { el.style.opacity = "0"; setTimeout(function () { el.remove(); }, 300); }, 2400);
  }

  /* ------------------------- 입장 PIN ------------------------- */
  function isUnlocked() {
    try {
      var raw = localStorage.getItem(UNLOCK_KEY);
      if (!raw) return false;
      var t = parseInt(raw, 10);
      return !!t && (Date.now() - t) < UNLOCK_TTL;
    } catch (e) { return false; }
  }
  function markUnlocked() {
    try { localStorage.setItem(UNLOCK_KEY, String(Date.now())); } catch (e) {}
  }

  function initGate() {
    var gate = $("#gate"), display = $("#pinDisplay"), hint = $("#gateHint");
    var typed = "";
    var dots = $$("#pinDisplay i");

    function paint() {
      dots.forEach(function (d, i) { d.classList.toggle("on", i < typed.length); });
    }
    function check() {
      if (typed === PIN) {
        markUnlocked();
        hint.textContent = "환영합니다 🎉";
        hint.classList.remove("err");
        gate.classList.add("is-out");
        setTimeout(function () { gate.style.display = "none"; }, 480);
        enterApp();
      } else {
        hint.textContent = "PIN이 맞지 않습니다";
        hint.classList.add("err");
        gate.classList.remove("shake");
        void gate.offsetWidth;
        gate.classList.add("shake");
        typed = "";
        paint();
      }
    }
    $("#pinPad").addEventListener("click", function (e) {
      var b = e.target.closest("button[data-k]");
      if (!b) return;
      var k = b.getAttribute("data-k");
      if (k === "clear") { typed = ""; }
      else if (k === "back") { typed = typed.slice(0, -1); }
      else if (typed.length < 4) { typed += k; }
      paint();
      if (typed.length === 4) setTimeout(check, 140);
    });
    document.addEventListener("keydown", function (e) {
      if (gate.style.display === "none") return;
      if (/^[0-9]$/.test(e.key) && typed.length < 4) { typed += e.key; paint(); if (typed.length === 4) setTimeout(check, 140); }
      else if (e.key === "Backspace") { typed = typed.slice(0, -1); paint(); }
    });
  }

  /* ------------------------- 오피스 ------------------------- */
  function buildOffice() {
    var office = $("#office");
    office.innerHTML = ROOMS.map(function (r) {
      return '' +
        '<div class="room" data-room="' + esc(r.id) + '" role="button" tabindex="0" aria-label="' + esc(r.id) + '">' +
          '<div class="room-head">' +
            '<span class="plate"><i>' + r.icon + '</i>' + esc(r.id) + '</span>' +
            '<span class="room-count" data-count></span>' +
          '</div>' +
          '<div class="room-floor">' +
            (DECOR[r.id] || "") +
            '<div class="seats" data-seats></div>' +
          '</div>' +
        '</div>';
    }).join("");

    office.addEventListener("click", function (e) {
      var room = e.target.closest(".room");
      if (!room) return;
      pickRoom(room.getAttribute("data-room"));
    });
    office.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var room = e.target.closest(".room");
      if (!room) return;
      e.preventDefault();
      pickRoom(room.getAttribute("data-room"));
    });
    renderSeats();
  }

  function renderSeats() {
    ROOMS.forEach(function (r) {
      var box = $('.room[data-room="' + r.id + '"] [data-seats]');
      if (!box) return;
      var here = AGENT_ORDER
        .map(function (id) { return state.agents[id]; })
        .filter(function (a) { return a && a.room === r.id; });

      var cnt = $('.room[data-room="' + r.id + '"] [data-count]');
      if (cnt) cnt.textContent = here.length ? here.length + "명" : "비움";

      if (!here.length) {
        box.innerHTML = '<div class="empty-seat"><div class="chair"></div><span>자리 비움</span></div>';
        return;
      }
      box.innerHTML = here.map(function (a) {
        var meta = AGENTS[a.id] || { name: a.name || a.id, sprite: "ch-woonambot" };
        var st = (a.state || "working").toLowerCase();
        var bubble = a.status_text ? esc(a.status_text) : "대기 중";
        return '' +
          '<div class="seat state-' + esc(st) + '">' +
            '<div class="bubble" title="' + bubble + '">' + bubble + '</div>' +
            '<div class="avatar"><svg viewBox="0 0 72 80" aria-hidden="true"><use href="#' + meta.sprite + '"/></svg></div>' +
            '<div class="tag">' + esc(a.name || meta.name) + '</div>' +
          '</div>';
      }).join("");
    });

    $$(".room").forEach(function (el) {
      el.classList.toggle("is-active", el.getAttribute("data-room") === state.filter);
    });
    renderAgentStrip();
  }

  function renderAgentStrip() {
    var el = $("#agentStrip");
    if (!el) return;
    el.innerHTML = AGENT_ORDER.map(function (id) {
      var meta = AGENTS[id] || { name: id, sprite: "ch-woonambot" };
      var a = state.agents[id] || { name: meta.name, room: "-", status_text: "대기 중", state: "off" };
      var st = (a.state || "off").toLowerCase();
      return '<button class="astat" data-room="' + esc(a.room || "") + '">' +
        '<span class="a-av"><svg viewBox="0 0 72 80" aria-hidden="true"><use href="#' + meta.sprite + '"/></svg></span>' +
        '<span class="a-txt">' +
          '<span class="a-name"><i class="a-dot ' + esc(st) + '"></i>' + esc(a.name || meta.name) + ' · ' + esc(a.room || "-") + '</span>' +
          '<span class="a-sub">' + esc(a.status_text || "대기 중") + '</span>' +
        '</span></button>';
    }).join("");
  }

  function pickRoom(roomId) {
    state.filter = roomId;
    $("#chatTitle").textContent = roomId + " 채팅";
    $("#sendRoom").value = roomId;
    renderChips();
    renderSeats();
    renderMessages();
    if (window.matchMedia("(max-width: 1040px)").matches) setView("chat");
  }

  /* ------------------------- 채팅 ------------------------- */
  function renderChips() {
    var chips = $("#roomChips");
    var list = [{ id: "전체", icon: "💬" }].concat(ROOMS);
    chips.innerHTML = list.map(function (r) {
      return '<button class="chip' + (state.filter === r.id ? " is-on" : "") + '" data-filter="' + esc(r.id) + '">' +
        (r.icon ? r.icon + " " : "") + esc(r.id) + '</button>';
    }).join("");
  }

  function visibleMessages() {
    var list = state.messages.slice().sort(function (a, b) {
      var d = new Date(a.created_at) - new Date(b.created_at);
      if (d) return d;
      return String(a.id) < String(b.id) ? -1 : 1;
    });
    if (state.filter !== "전체") {
      list = list.filter(function (m) { return m.room === state.filter; });
    }
    return list.slice(-140);
  }

  function renderMessages() {
    var listEl = $("#msgList");
    var list = visibleMessages();
    if (!list.length) {
      listEl.innerHTML = '<div class="msg-empty">아직 이 방에 메시지가 없습니다.<br>아래에서 첫 말을 걸어 보세요.</div>';
      return;
    }
    var lastDay = "";
    var html = list.map(function (m) {
      var isMine = m.sender === ME.name;
      var meta = AGENTS[m.sender] ? AGENTS[m.sender] : null;
      var sprite = isMine ? ME.sprite : (meta ? meta.sprite : "ch-woonambot");
      var d = dayKST(m.created_at);
      var dayLine = "";
      if (d && d !== lastDay) { lastDay = d; dayLine = '<div class="msg-empty" style="padding:4px 0;font-size:10px">' + d + '</div>'; }
      return dayLine +
        '<div class="msg' + (isMine ? " mine" : "") + '" data-id="' + esc(m.id) + '">' +
          '<div class="m-av"><svg viewBox="0 0 72 80"><use href="#' + sprite + '"/></svg></div>' +
          '<div class="m-body">' +
            '<div class="m-meta"><span class="m-name">' + esc(m.sender) + '</span>' +
              '<span class="m-room">' + esc(m.room) + '</span>' +
              '<span>' + timeKST(m.created_at) + '</span></div>' +
            '<div class="m-text">' + mentionify(esc(m.content)) + '</div>' +
          '</div>' +
        '</div>';
    }).join("");
    listEl.innerHTML = html;
    listEl.scrollTop = listEl.scrollHeight;
  }

  function appendMessage(m, isNew) {
    if (!m || !m.id) return;
    if (state.messages.some(function (x) { return x.id === m.id; })) return;
    state.messages.push(m);
    if (state.filter !== "전체" && m.room !== state.filter) return;
    var listEl = $("#msgList");
    if ($(".msg-empty", listEl)) renderMessages();
    else {
      var isMine = m.sender === ME.name;
      var meta = AGENTS[m.sender];
      var sprite = isMine ? ME.sprite : (meta ? meta.sprite : "ch-woonambot");
      var wrap = document.createElement("div");
      wrap.className = "msg" + (isMine ? " mine" : "") + (isNew ? " is-new" : "");
      wrap.setAttribute("data-id", m.id);
      wrap.innerHTML =
        '<div class="m-av"><svg viewBox="0 0 72 80"><use href="#' + sprite + '"/></svg></div>' +
        '<div class="m-body"><div class="m-meta"><span class="m-name">' + esc(m.sender) + '</span>' +
        '<span class="m-room">' + esc(m.room) + '</span><span>' + timeKST(m.created_at) + '</span></div>' +
        '<div class="m-text">' + mentionify(esc(m.content)) + '</div></div>';
      listEl.appendChild(wrap);
      while (listEl.children.length > 150) listEl.removeChild(listEl.firstChild);
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  /* ------------------------- 발신 ------------------------- */
  function readMentions(text) {
    var out = [];
    ["우남봇", "래봇", "GPT"].forEach(function (n) {
      if (text.indexOf("@" + n) >= 0) out.push(n);
    });
    return out;
  }

  async function sendMessage(e) {
    if (e) e.preventDefault();
    var input = $("#msgInput");
    var text = input.value.trim();
    if (!text) return;
    var room = $("#sendRoom").value || ROOMS[0].id;
    var mentions = readMentions(text);
    var row = { room: room, sender: ME.name, content: text, mentions: mentions, status: "done" };
    input.value = "";
    if (!sb) { toast("DB에 연결되지 않았습니다"); return; }
    var res = await sb.from("messages").insert(row).select().single();
    if (res.error) {
      toast("전송 실패 · " + res.error.message);
      return;
    }
    appendMessage(res.data, true);
    if (mentions.indexOf("GPT") >= 0) askGpt(room, text);
  }

  async function askGpt(room, question) {
    var listEl = $("#msgList");
    var tp = document.createElement("div");
    tp.className = "msg";
    tp.innerHTML = '<div class="m-av"><svg viewBox="0 0 72 80"><use href="#ch-gpt"/></svg></div>' +
      '<div class="m-body"><div class="m-meta"><span class="m-name">GPT</span><span>생각 중…</span></div>' +
      '<div class="typing"><i></i><i></i><i></i></div></div>';
    listEl.appendChild(tp);
    listEl.scrollTop = listEl.scrollHeight;

    var answer = null;
    if (CFG.askGptUrl) {
      try {
        var r = await fetch(CFG.askGptUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + (CFG.supabaseAnonKey || ""),
            "apikey": CFG.supabaseAnonKey || ""
          },
          body: JSON.stringify({ question: question, room: room })
        });
        if (r.ok) {
          var j = await r.json();
          answer = (j && (j.answer || j.reply || j.content)) || null;
        }
      } catch (err) { /* fallback below */ }
    }
    tp.remove();
    if (!answer) {
      answer = "지금은 GPT 실시간 연결이 준비 중이에요. 대신 우남봇·래봇이 「" + room + "」 루틴에서 이 요청을 확인하도록 남겨 둡니다. (ask-gpt 함수 / OPENAI_API_KEY 미설정 시 자동 대체 응답)";
    }
    var res = await sb.from("messages").insert({
      room: room, sender: "GPT", content: answer, mentions: [], status: "done"
    }).select().single();
    if (res.error) toast("GPT 답변 저장 실패 · " + res.error.message);
    else appendMessage(res.data, true);
  }

  /* ------------------------- 업무 보드 ------------------------- */
  var TASK_COLS = [
    { id: "todo", label: "할 일", icon: "🕐" },
    { id: "doing", label: "진행 중", icon: "✏️" },
    { id: "done", label: "완료", icon: "✅" }
  ];

  function renderBoard() {
    var board = $("#board");
    var html = TASK_COLS.map(function (c) {
      var items = state.tasks
        .filter(function (t) { return (t.status || "todo") === c.id; })
        .sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
      var cards = items.map(function (t) {
        var a = AGENTS[Object.keys(AGENTS).filter(function (k) { return AGENTS[k].name === t.assignee || k === t.assignee; })[0]];
        var aname = a ? a.name : (t.assignee || "미지정");
        var cls = a ? a.cls : "woonam";
        var idx = TASK_COLS.findIndex(function (x) { return x.id === (t.status || "todo"); });
        return '' +
          '<div class="tcard' + (c.id === "done" ? " is-done" : "") + '" data-task="' + esc(t.id) + '">' +
            '<div class="t-title">' + esc(t.title) + '</div>' +
            '<div class="t-meta">' +
              '<span class="badge ' + cls + '">' + esc(aname) + '</span>' +
              '<span>' + esc(t.room || "") + '</span>' +
              (t.due_date ? '<span>· ' + esc(t.due_date) + '</span>' : "") +
              '<span class="t-actions">' +
                (idx > 0 ? '<button data-move="prev" title="이전">◀</button>' : "") +
                (idx < 2 ? '<button data-move="next" title="다음">▶</button>' : "") +
              '</span>' +
            '</div>' +
          '</div>';
      }).join("");
      return '<div class="col" data-col="' + c.id + '">' +
        '<div class="col-head"><span>' + c.icon + '</span><b>' + c.label + '</b><span class="n">' + items.length + '</span></div>' +
        '<div class="col-body">' + (cards || '<div class="t-none">비어 있음</div>') + '</div>' +
      '</div>';
    }).join("");
    board.innerHTML = html;
  }

  function initBoardEvents() {
    $("#board").addEventListener("click", async function (e) {
      var btn = e.target.closest("button[data-move]");
      if (!btn) return;
      var card = e.target.closest(".tcard");
      if (!card) return;
      var id = card.getAttribute("data-task");
      var task = state.tasks.filter(function (t) { return t.id === id; })[0];
      if (!task) return;
      var cur = TASK_COLS.findIndex(function (c) { return c.id === (task.status || "todo"); });
      var next = btn.getAttribute("data-move") === "next" ? cur + 1 : cur - 1;
      if (next < 0 || next > 2) return;
      var status = TASK_COLS[next].id;
      var res = await sb.from("tasks").update({ status: status }).eq("id", id);
      if (res.error) { toast("변경 실패 · " + res.error.message); return; }
      task.status = status;
      renderBoard();
    });

    $("#addTaskBtn").addEventListener("click", function () {
      var f = $("#taskForm");
      f.hidden = !f.hidden;
      if (!f.hidden) $("#taskTitle").focus();
    });

    $("#taskForm").addEventListener("submit", async function (e) {
      e.preventDefault();
      var title = $("#taskTitle").value.trim();
      if (!title) return;
      var assignee = $("#taskAssignee").value;
      var row = {
        title: title,
        room: $("#taskRoom").value,
        assignee: assignee,
        status: "todo",
        due_date: $("#taskDue").value.trim() || null,
        created_by: ME.name
      };
      var res = await sb.from("tasks").insert(row).select().single();
      if (res.error) { toast("추가 실패 · " + res.error.message); return; }
      state.tasks.push(res.data);
      $("#taskTitle").value = ""; $("#taskDue").value = "";
      $("#taskForm").hidden = true;
      renderBoard();
    });
  }

  function fillRoomSelects() {
    var opts = ROOMS.map(function (r) { return '<option value="' + esc(r.id) + '">' + esc(r.id) + '</option>'; }).join("");
    $("#sendRoom").innerHTML = opts;
    $("#taskRoom").innerHTML = opts;
    $("#sendRoom").value = state.filter === "전체" ? ROOMS[0].id : state.filter;
  }

  /* ------------------------- 연결 ------------------------- */
  function setConn(kind, text) {
    state.conn = kind;
    var el = $("#conn");
    el.className = "conn " + kind;
    $("b", el).textContent = text;
    $("#chatLive").classList.toggle("off", kind !== "ok");
  }

  async function loadAll() {
    if (!sb) return;
    var [a, t, m] = await Promise.all([
      sb.from("agents").select("*"),
      sb.from("tasks").select("*").order("created_at", { ascending: true }),
      sb.from("messages").select("*").order("created_at", { ascending: true }).limit(200)
    ]);
    if (a.error || t.error || m.error) {
      setConn("err", "연결 오류");
      console.warn(a.error || t.error || m.error);
      return;
    }
    state.agents = {};
    (a.data || []).forEach(function (row) { state.agents[row.id] = row; });
    state.tasks = t.data || [];
    state.messages = m.data || [];
    renderSeats();
    renderBoard();
    renderMessages();
  }

  function subscribe() {
    channel = sb.channel("pickle-office-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, function (p) {
        if (p.eventType === "INSERT") appendMessage(p.new, true);
        else if (p.eventType === "UPDATE") {
          state.messages = state.messages.map(function (x) { return x.id === p.new.id ? p.new : x; });
          renderMessages();
        } else if (p.eventType === "DELETE") {
          state.messages = state.messages.filter(function (x) { return x.id !== (p.old && p.old.id); });
          renderMessages();
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "agents" }, function (p) {
        if (p.new && p.new.id) {
          state.agents[p.new.id] = Object.assign(state.agents[p.new.id] || {}, p.new);
          renderSeats();
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "tasks" }, function (p) {
        if (p.eventType === "INSERT") {
          if (!state.tasks.some(function (x) { return x.id === p.new.id; })) state.tasks.push(p.new);
        } else if (p.eventType === "UPDATE") {
          state.tasks = state.tasks.map(function (x) { return x.id === p.new.id ? p.new : x; });
        } else if (p.eventType === "DELETE") {
          state.tasks = state.tasks.filter(function (x) { return x.id !== (p.old && p.old.id); });
        }
        renderBoard();
      })
      .subscribe(function (status) {
        if (status === "SUBSCRIBED") setConn("ok", "실시간 연결");
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setConn("warn", "재연결 중");
        else if (status === "CLOSED") setConn("warn", "연결 대기");
      });
  }

  function startPolling() {
    setInterval(function () {
      if (document.hidden) return;
      if (state.conn === "ok") return;
      loadAll();
    }, 25000);
  }

  /* ------------------------- 화면 전환 ------------------------- */
  function setView(v) {
    document.body.setAttribute("data-view", v);
    $$("#tabs .tab").forEach(function (b) { b.classList.toggle("is-on", b.getAttribute("data-view") === v); });
  }

  function initChrome() {
    $("#tabs").addEventListener("click", function (e) {
      var b = e.target.closest(".tab");
      if (b) setView(b.getAttribute("data-view"));
    });
    $("#goChatBtn").addEventListener("click", function () { setView("chat"); });
    $("#agentStrip").addEventListener("click", function (e) {
      var b = e.target.closest(".astat");
      if (b && b.getAttribute("data-room")) pickRoom(b.getAttribute("data-room"));
    });
    $("#roomChips").addEventListener("click", function (e) {
      var c = e.target.closest(".chip");
      if (!c) return;
      state.filter = c.getAttribute("data-filter");
      $("#chatTitle").textContent = state.filter === "전체" ? "전체 채팅" : state.filter + " 채팅";
      $("#sendRoom").value = state.filter === "전체" ? ($("#sendRoom").value || ROOMS[0].id) : state.filter;
      renderChips();
      renderSeats();
      renderMessages();
    });
    $$(".mention").forEach(function (b) {
      b.addEventListener("click", function () {
        var input = $("#msgInput");
        var tag = "@" + b.getAttribute("data-mention") + " ";
        if (input.value.indexOf(tag.trim()) === -1) input.value = (input.value ? input.value.trim() + " " : "") + tag;
        input.focus();
      });
    });
    $("#composer").addEventListener("submit", sendMessage);
    $("#lockBtn").addEventListener("click", function () {
      try { localStorage.removeItem(UNLOCK_KEY); } catch (e) {}
      location.reload();
    });

    function tick() {
      var now = new Date();
      var t;
      try {
        t = now.toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
      } catch (e) { t = now.toLocaleString(); }
      $("#footTime").textContent = "서울 · " + t;
    }
    tick();
    setInterval(tick, 30000);
  }

  /* ------------------------- 시작 ------------------------- */
  function enterApp() {
    $("#app").hidden = false;
    buildOffice();
    renderChips();
    fillRoomSelects();
    renderBoard();
    renderMessages();
    initBoardEvents();
    initChrome();

    if (window.supabase && CFG.supabaseUrl && CFG.supabaseAnonKey) {
      try {
        sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
      } catch (e) {
        console.error(e);
        setConn("err", "클라이언트 오류");
      }
    }

    if (!sb) {
      state.demo = true;
      setConn("err", "DB 설정 없음");
      var local = [
        { id: "demo-1", room: "작전실", sender: "우남봇", content: "비서실 문을 열었습니다. config.js에 Supabase URL과 anon key를 넣으면 실시간으로 연결됩니다.", created_at: new Date().toISOString() }
      ];
      state.messages = local;
      renderMessages();
      return;
    }

    setConn("warn", "연결 중");
    loadAll().then(function () {
      if (state.conn !== "err") setConn("ok", "실시간 연결");
      subscribe();
      startPolling();
    });
  }

  function boot() {
    initGate();
    if (isUnlocked()) {
      $("#gate").style.display = "none";
      enterApp();
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
