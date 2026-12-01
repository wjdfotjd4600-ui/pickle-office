/* =====================================================================
   구급 문진 · 관제 실시간 시연
   - 태블릿: 마이크 수음 / 녹음 / 한국어 STT / 환자카드 자동 파싱
   - 관제 PC: 실시간 문진 로그 + 환자카드 미러
   - 연결: Supabase Realtime Broadcast (ems-demo-<room>)
   ===================================================================== */
(function () {
  'use strict';

  var CFG = window.EMS_CONFIG || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ---------------------------------------------------------------- state */
  var params = new URLSearchParams(location.search);

  function emptyCard() {
    return { age: '', sex: '', symptoms: [], onset: '', sys: '', dia: '', pulse: '', spo2: '', temp: '', severity: '', memo: '' };
  }

  var S = {
    mode: params.get('mode') === 'control' ? 'control' : 'tablet',
    room: (params.get('room') || CFG.defaultRoom || '1190').replace(/\D/g, '').slice(0, 4) || '1190',
    card: emptyCard(),
    logs: [],
    rec: { state: 'idle', seconds: 0 },
    conn: 'connecting',
    latency: null,
    lastRx: 0,
    speaker: '환자',
    severityManual: false,
    cardUpdated: 0,
    clientId: 'c' + Math.random().toString(36).slice(2, 9),
    seen: {}
  };

  /* ---------------------------------------------------------------- utils */
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function clamp(n, a, b) { return Math.min(b, Math.max(a, n)); }
  function num(v) { if (v === '' || v === null || v === undefined) return null; var n = Number(v); return isNaN(n) ? null : n; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function fmtTime(ts) { var d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function fmtDur(s) { return pad(Math.floor(s / 60)) + ':' + pad(s % 60); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }

  var toastTimer = null;
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2200);
  }

  function copyText(text, okMsg) {
    var done = function () { toast(okMsg || '복사했습니다'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text, done); });
    } else { legacyCopy(text, done); }
  }
  function legacyCopy(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('복사 실패 — 주소를 직접 선택하세요'); }
    document.body.removeChild(ta);
  }

  function pageUrl(mode, room) {
    return location.origin + location.pathname + '?mode=' + mode + '&room=' + (room || S.room);
  }

  function updateUrl(push) {
    try {
      var url = '?mode=' + S.mode + '&room=' + S.room;
      if (push === false) history.replaceState(null, '', url);
      else history.replaceState(null, '', url);
    } catch (e) { /* file:// 등 */ }
  }

  /* ============================================================ 한국어 파서 */
  var NAT_TEN = { '열': 10, '스물': 20, '서른': 30, '마흔': 40, '쉰': 50, '예순': 60, '일흔': 70, '여든': 80, '아흔': 90 };
  var NAT_ONE = { '한': 1, '두': 2, '세': 3, '네': 4, '다섯': 5, '여섯': 6, '일곱': 7, '여덟': 8, '아홉': 9 };
  var SINO = { '영': 0, '공': 0, '일': 1, '이': 2, '삼': 3, '사': 4, '오': 5, '육': 6, '칠': 7, '팔': 8, '구': 9 };

  function natToNum(s) {
    s = String(s).replace(/\s+/g, '');
    var m = s.match(/^(열|스물|서른|마흔|쉰|예순|일흔|여든|아흔)?(한|두|세|네|다섯|여섯|일곱|여덟|아홉)?$/);
    if (!m || (!m[1] && !m[2])) return null;
    return (m[1] ? NAT_TEN[m[1]] : 0) + (m[2] ? NAT_ONE[m[2]] : 0);
  }

  function sinoToNum(s) {
    var total = 0, cur = 0, seen = false;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '백') { total += (cur || 1) * 100; cur = 0; seen = true; }
      else if (ch === '십') { total += (cur || 1) * 10; cur = 0; seen = true; }
      else if (SINO[ch] !== undefined) { cur = SINO[ch]; if (ch !== '영' && ch !== '공') seen = true; }
      else return null;
    }
    return seen ? total + cur : null;
  }

  function parseAge(t) {
    var m = t.match(/(\d{2,3})\s*(?:세|살)/);
    if (m) { var n = +m[1]; if (n >= 1 && n <= 120) return n; }
    m = t.match(/((?:열|스물|서른|마흔|쉰|예순|일흔|여든|아흔)\s*(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉)?)\s*(?:세|살)/);
    if (m) { var k = natToNum(m[1]); if (k && k >= 1 && k <= 120) return k; }
    return null;
  }

  function parseOnset(t) {
    var m = t.match(/(\d{1,3})\s*분\s*(?:전|전부터|째)/);
    if (m) return (+m[1]) + '분 전';
    m = t.match(/([일이삼사오육칠팔구십백]{1,4})\s*분\s*(?:전|전부터|째)/);
    if (m) { var k = sinoToNum(m[1]); if (k) return k + '분 전'; }
    m = t.match(/(\d{1,2})\s*시간\s*(?:전|전부터|째)/);
    if (m) return (+m[1]) + '시간 전';
    m = t.match(/(한|두|세|네|다섯|여섯)\s*시간\s*(?:전|전부터|째)/);
    if (m) { var h = natToNum(m[1]); if (h) return h + '시간 전'; }
    if (/방금|금방|지금\s*막|막\s*시작/.test(t)) return '방금';
    if (/새벽\s*(부터|에)/.test(t)) return '새벽부터';
    if (/어젯?\s*밤|어제\s*(부터|밤)/.test(t)) return '어제부터';
    if (/아까\s*부터|조금\s*전부터|얼마\s*전부터/.test(t)) return '조금 전부터';
    return null;
  }

  var SYMPTOMS = [
    { key: '숨가쁨/호흡곤란', re: /(숨이\s*(차|가빠|가쁘|막히|안\s*쉬)|숨\s*가쁘|숨가쁨|호흡\s*곤란|숨쉬기\s*(힘|어려)|숨을\s*못|쌕쌕|천명)/ },
    { key: '흉통/가슴 답답함', re: /(가슴[이가은는도]?\s*(아프|아파|답답|조이|짓누|뻐근|통증|쥐어)|흉통|가슴\s*통증|가슴\s*압박|가슴이?\s*먹먹)/ },
    { key: '의식 저하', re: /(의식\s*(저하|혼미|없|이\s*없)|정신\s*(이\s*)?(혼미|없|몽롱)|기절|쓰러|실신|반응\s*이?\s*없|깨우지)/ },
    { key: '출혈/외상', re: /(출혈|피가\s*(나|흘러|멈추지)|피를\s*흘|골절|찔렸|베였|넘어져|넘어짐|낙상|교통사고|외상|부딪)/ },
    { key: '발열', re: /(열이\s*(나|높|심)|고열|발열|체온이\s*높|오한)/ },
    { key: '어지럼/현훈', re: /(어지럽|어지러|현훈|빙빙\s*돌)/ },
    { key: '구토/복통', re: /(구토|토했|토하|메스꺼|복통|배가\s*(아프|아파)|배\s*아픔)/ },
    { key: '마비/사지약화', re: /(마비|힘이\s*(안|없|빠지)|한쪽이\s*(안|마비)|말이\s*(안\s*나|어눌)|입꼬리)/ },
    { key: '경련/발작', re: /(경련|발작|몸을\s*떨|떨고\s*있)/ },
    { key: '알레르기/아나필락시스', re: /(알레르기|아나필락시|두드러기|얼굴이?\s*붓|부어\s*올)/ }
  ];

  function parseVitals(t) {
    var out = {};
    // 혈압: "150에 95", "150/95", "150-95", "수축기 150 이완기 95"
    var out = {};
    var m = t.match(/(\d{2,3})\s*(?:에|\/|에서|-|대)\s*(\d{2,3})/);
    if (m) {
      var sys = +m[1], dia = +m[2];
      if (sys >= 60 && sys <= 260 && dia >= 30 && dia <= 160) { out.sys = sys; out.dia = dia; }
    }
    if (out.sys === undefined) {
      var ms = t.match(/수축기\s*(?:가|이|는|은|압력)?\s*(\d{2,3})/);
      var md = t.match(/이완기\s*(?:가|이|는|은|압력)?\s*(\d{2,3})/);
      if (ms) { var v1 = +ms[1]; if (v1 >= 60 && v1 <= 260) out.sys = v1; }
      if (md) { var v2 = +md[1]; if (v2 >= 30 && v2 <= 160) out.dia = v2; }
    }

    var mp = t.match(/맥박\s*(?:이|가|은|는|수)?\s*(\d{2,3})/) || t.match(/(\d{2,3})\s*(?:회\s*\/?\s*분|bpm|비트)/i);
    if (mp) { var p = +mp[1]; if (p >= 20 && p <= 250) out.pulse = p; }

    var mo = t.match(/(?:산소\s*포화도|산소포화도|SpO2|SPO2|spo2|포화도)\s*(?:가|이|은|는)?\s*(\d{2,3})\s*%?/);
    if (mo) {
      var o = +mo[1];
      var hasPct = /%/.test(mo[0]);
      if (o >= 50 && o <= 100 && (hasPct || o >= 70)) out.spo2 = o;
    }

    var mt = t.match(/(?:체온\s*(?:이|가|은|는)?\s*)?(\d{2}(?:\.\d)?)\s*(?:도|℃)/);
    if (mt) { var c = parseFloat(mt[1]); if (c >= 33 && c <= 43) out.temp = mt[1]; }

    var mg = t.match(/혈당\s*(?:이|가|은|는)?\s*(\d{2,3})/);
    if (mg) { var g = +mg[1]; if (g >= 20 && g <= 600) out.glucose = g; }

    return out;
  }

  function parseUtterance(text) {
    var t = String(text).replace(/\s+/g, ' ').trim();
    var res = { text: t, age: parseAge(t), onset: parseOnset(t), symptoms: [] };
    for (var i = 0; i < SYMPTOMS.length; i++) {
      if (SYMPTOMS[i].re.test(t)) res.symptoms.push(SYMPTOMS[i].key);
    }
    var v = parseVitals(t);
    for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) res[k] = v[k];
    return res;
  }

  /* ============================================================ 중증도 자동 */
  function autoSeverity(c) {
    var score = 0, why = [];
    var spo2 = num(c.spo2), sys = num(c.sys), pulse = num(c.pulse), temp = num(c.temp), age = num(c.age);
    if (spo2 !== null) {
      if (spo2 <= 90) { score += 3; why.push('SpO₂ ' + spo2 + '%'); }
      else if (spo2 <= 93) { score += 2; why.push('SpO₂ ' + spo2 + '%'); }
      else if (spo2 <= 95) { score += 1; }
    }
    if (sys !== null) {
      if (sys >= 180 || sys <= 90) { score += 2; why.push('수축기 ' + sys); }
      else if (sys >= 160) { score += 1; }
    }
    if (pulse !== null) {
      if (pulse >= 130 || pulse < 50) { score += 2; why.push('맥박 ' + pulse); }
    }
    if (temp !== null && temp >= 39.5) score += 1;
    var sym = c.symptoms || [];
    if (sym.indexOf('의식 저하') >= 0) { score += 3; why.push('의식 저하'); }
    if (sym.indexOf('흉통/가슴 답답함') >= 0) { score += (age !== null && age >= 50) || (spo2 !== null && spo2 < 95) ? 2 : 1; }
    if (sym.indexOf('숨가쁨/호흡곤란') >= 0 && spo2 !== null && spo2 < 95) { score += 1; }
    if (sym.indexOf('출혈/외상') >= 0) score += 1;
    if (sym.indexOf('마비/사지약화') >= 0) score += 2;
    if (sym.indexOf('경련/발작') >= 0) score += 2;

    var label = '';
    if (score >= 6) label = '위급';
    else if (score >= 4) label = '중증';
    else if (score >= 2) label = '중간';
    else if (score >= 1) label = '경증';
    return { label: label, score: score, why: why };
  }

  /* ============================================================ 카드 렌더 */
  var SEV_CLASS = { '위급': 'severe', '중증': 'severe', '중간': 'mid', '경증': 'mild' };

  function cardHasData(c) {
    return !!(c.age || c.sex || c.onset || c.sys || c.dia || c.pulse || c.spo2 || c.temp || c.severity || c.memo || (c.symptoms && c.symptoms.length));
  }

  function renderTabletCard(changed) {
    var c = S.card;
    var map = { age: '#f-age', sex: '#f-sex', onset: '#f-onset', sys: '#f-sys', dia: '#f-dia', pulse: '#f-pulse', spo2: '#f-spo2', temp: '#f-temp', severity: '#f-severity', memo: '#f-memo' };
    Object.keys(map).forEach(function (k) {
      var el = $(map[k]);
      if (!el) return;
      if (document.activeElement === el) return;
      el.value = c[k] == null ? '' : c[k];
    });
    renderSymptoms('#symptomChips');
    var auto = autoSeverity(c);
    var eff = c.severity || auto.label;
    var banner = $('#sevBanner');
    banner.setAttribute('data-sev', eff || '');
    $('#sevAuto').textContent = S.severityManual
      ? '수동 지정'
      : (auto.label ? '자동 ' + auto.label + ' · 점수 ' + auto.score : '발화에서 자동 산정');
    if (changed && changed.length) {
      changed.forEach(function (k) {
        var el = $(map[k]);
        if (!el) return;
        el.classList.remove('flash');
        void el.offsetWidth;
        el.classList.add('flash');
      });
      if (changed.indexOf('symptoms') >= 0) {
        var ch = $('#symptomChips');
        if (ch) { ch.classList.remove('flash'); void ch.offsetWidth; ch.classList.add('flash'); }
      }
    }
    $('#cardUpdated').textContent = (S.cardUpdated && cardHasData(c)) ? '마지막 수정 ' + fmtTime(S.cardUpdated) : '마지막 수정 —';
  }

  function renderSymptoms(sel) {
    var box = $(sel);
    if (!box) return;
    var list = S.card.symptoms || [];
    if (!list.length) {
      box.innerHTML = '<span class="chip-empty">' + (sel === '#symptomChips' ? '발화에서 자동 추출됩니다' : '—') + '</span>';
      return;
    }
    box.innerHTML = list.map(function (s) {
      return '<span class="chip">' + esc(s) + (sel === '#symptomChips' ? '<button type="button" data-sym="' + esc(s) + '" aria-label="삭제">×</button>' : '') + '</span>';
    }).join('');
  }

  function renderControlCard(changed) {
    var c = S.card;
    var auto = autoSeverity(c);
    var eff = c.severity || auto.label;
    $('#c-age').textContent = c.age ? c.age + '세' : '—';
    $('#c-sex').textContent = c.sex || '—';
    $('#c-onset').textContent = c.onset || '—';
    $('#c-bp').textContent = (c.sys || c.dia) ? ((c.sys || '—') + ' / ' + (c.dia || '—')) : '—';
    $('#c-pulse').textContent = c.pulse ? c.pulse + ' bpm' : '—';
    $('#c-spo2').textContent = c.spo2 ? c.spo2 + ' %' : '—';
    $('#c-temp').textContent = c.temp ? c.temp + ' ℃' : '—';
    $('#c-memo').textContent = c.memo || '—';
    var sevBox = $('#ctrlSev');
    sevBox.setAttribute('data-sev', eff || '');
    sevBox.querySelector('b').textContent = eff ? (eff === '위급' ? '위급 RED' : eff === '중증' ? '중증 ORANGE' : eff === '중간' ? '중간 YELLOW' : '경증 GREEN') : '—';
    renderSymptoms('#c-symptoms');
    $('#ctrlCardUpdated').textContent = (cardHasData(c) && S.cardUpdated) ? '업데이트 ' + fmtTime(S.cardUpdated) : '수신 대기';
    $('#ctrlCardTime').textContent = (cardHasData(c) && S.cardUpdated) ? '태블릿 수정 시각 ' + fmtTime(S.cardUpdated) : '—';

    var fieldMap = { age: '#c-age', sex: '#c-sex', onset: '#c-onset', symptoms: '#c-symptoms', memo: '#c-memo' };
    (changed || []).forEach(function (k) {
      var sel = fieldMap[k];
      if (!sel) return;
      var box = $(sel);
      var host = box.closest('.cf') || box;
      host.classList.remove('flash'); void host.offsetWidth; host.classList.add('flash');
    });
    if (changed && (changed.indexOf('sys') >= 0 || changed.indexOf('dia') >= 0)) flashCf('#c-bp');
    if (changed && changed.indexOf('pulse') >= 0) flashCf('#c-pulse');
    if (changed && changed.indexOf('spo2') >= 0) flashCf('#c-spo2');
    if (changed && changed.indexOf('temp') >= 0) flashCf('#c-temp');
  }
  function flashCf(sel) {
    var el = $(sel); if (!el) return;
    var host = el.closest('.cf') || el;
    host.classList.remove('flash'); void host.offsetWidth; host.classList.add('flash');
  }

  function applyCard(next, opts) {
    opts = opts || {};
    var prev = S.card;
    var changed = [];
    var keys = ['age', 'sex', 'onset', 'sys', 'dia', 'pulse', 'spo2', 'temp', 'severity', 'memo'];
    keys.forEach(function (k) {
      if (String(next[k] == null ? '' : next[k]) !== String(prev[k] == null ? '' : prev[k])) changed.push(k);
    });
    var a = (prev.symptoms || []).slice().sort().join('|');
    var b = (next.symptoms || []).slice().sort().join('|');
    if (a !== b) changed.push('symptoms');
    S.card = next;
    if (opts.ts) { S.cardUpdated = opts.ts; }
    if (S.mode === 'tablet') renderTabletCard(changed);
    renderControlCard(changed);
    persist();
    return changed;
  }

  function setCardFields(patch, opts) {
    opts = opts || {};
    var next = JSON.parse(JSON.stringify(S.card));
    Object.keys(patch).forEach(function (k) { next[k] = patch[k]; });
    S.cardUpdated = Date.now();
    var changed = applyCard(next, { ts: S.cardUpdated });
    if (opts.broadcast !== false && S.mode === 'tablet') broadcastCard();
    return changed;
  }

  /* ============================================================ 로그 */
  function logLineHtml(l, big) {
    return '<div class="line ' + (l.speaker === '대원' ? 'crew' : 'patient') + '">' +
      '<span class="who">' + esc(l.speaker) + '</span>' +
      '<span class="txt">' + esc(l.text) + '</span>' +
      '<span class="t">' + fmtTime(l.ts) + '</span></div>';
  }

  function appendLogEl(l) {
    var frames = [];
    if (S.mode === 'tablet') frames.push($('#tabletLog'));
    frames.push($('#ctrlLog'));
    frames.forEach(function (box) {
      if (!box) return;
      var empty = box.querySelector('.empty');
      if (empty) empty.remove();
      box.insertAdjacentHTML('beforeend', logLineHtml(l));
      box.scrollTop = box.scrollHeight;
    });
    if (S.mode === 'tablet') {
      var cnt = $('#tabletLogCount'); if (cnt) cnt.textContent = String(S.logs.length);
    }
    var c2 = $('#ctrlLogCount'); if (c2) c2.textContent = String(S.logs.length);
  }

  function addLog(entry, opts) {
    opts = opts || {};
    if (!entry || !entry.text) return;
    if (S.seen[entry.id]) return;
    S.seen[entry.id] = 1;
    entry.ts = entry.ts || Date.now();
    S.logs.push(entry);
    if (S.logs.length > 300) { S.logs.shift(); }
    appendLogEl(entry);
    if (opts.broadcast) send('log', { id: entry.id, speaker: entry.speaker, text: entry.text, ts: entry.ts });
    persist();
    // 카드 자동 반영 (태블릿에서만 파싱 — 관제는 받은 카드를 그대로 미러링)
    if (S.mode === 'tablet') mergeParsed(entry.text);
    if (S.mode === 'control') { $('#ctrlLast').textContent = fmtTime(Date.now()); S.lastRx = Date.now(); }
  }

  function mergeParsed(text) {
    var p = parseUtterance(text);
    var c = S.card;
    var patch = {}, changed = [];
    if (p.age !== null && p.age !== undefined) {
      if (String(c.age) !== String(p.age)) { patch.age = String(p.age); }
    }
    if (p.onset && !c.onset) patch.onset = p.onset;
    ['sys', 'dia', 'pulse', 'spo2', 'temp', 'glucose'].forEach(function (k) {
      if (p[k] !== undefined && p[k] !== '') {
        if (k === 'glucose') { return; }
        if (String(c[k]) !== String(p[k])) patch[k] = String(p[k]);
      }
    });
    if (p.symptoms && p.symptoms.length) {
      var merged = c.symptoms.slice();
      p.symptoms.forEach(function (s) { if (merged.indexOf(s) < 0) merged.push(s); });
      if (merged.length !== c.symptoms.length) patch.symptoms = merged;
    }
    // 중증도 자동 (수동 지정 전까지)
    if (!S.severityManual) {
      var probe = JSON.parse(JSON.stringify(c));
      Object.keys(patch).forEach(function (k) { probe[k] = patch[k]; });
      var auto = autoSeverity(probe);
      if (auto.label && probe.severity !== auto.label) patch.severity = auto.label;
    }
    if (!Object.keys(patch).length) { renderTabletCard([]); renderControlCard([]); return; }
    setCardFields(patch, { broadcast: true });
  }

  function renderAllLogs() {
    var boxes = [$('#tabletLog'), $('#ctrlLog')];
    boxes.forEach(function (box) {
      if (!box) return;
      if (!S.logs.length) {
        box.innerHTML = '<div class="empty">' + (box.id === 'ctrlLog' ? '태블릿의 발화를 기다리는 중입니다…' : '아직 기록이 없습니다. 음성인식·수동 입력·빠른 시연으로 시작하세요.') + '</div>';
        return;
      }
      box.innerHTML = S.logs.map(function (l) { return logLineHtml(l); }).join('');
      box.scrollTop = box.scrollHeight;
    });
    var c1 = $('#tabletLogCount'); if (c1) c1.textContent = String(S.logs.length);
    var c2 = $('#ctrlLogCount'); if (c2) c2.textContent = String(S.logs.length);
  }

  function clearLogs(localOnly) {
    S.logs = [];
    S.seen = {};
    renderAllLogs();
    persist();
    if (!localOnly) send('clear', {});
  }

  /* ============================================================ 리얼타임 */
  var sb = null, channel = null, subscribed = false, pingTimer = null, reconnectTimer = null;

  function setConn(state) {
    S.conn = state;
    var badge = $('#connBadge');
    var label = state === 'ok' ? '실시간 연결됨' : state === 'off' ? '연결 끊김' : '연결 중';
    badge.className = 'badge ' + (state === 'ok' ? 'badge-ok' : state === 'off' ? 'badge-off' : 'badge-wait');
    badge.querySelector('span').textContent = label;
    var cc = $('#ctrlConn'); if (cc) { cc.textContent = label; cc.className = state === 'ok' ? 'ok' : ''; }
    var dot = $('#cardSyncDot');
    if (dot) { dot.classList.toggle('sent', state === 'ok'); dot.classList.toggle('err', state === 'off'); }
  }

  function initRealtime() {
    if (!window.supabase || !window.supabase.createClient) {
      setConn('off');
      toast('Supabase 라이브러리를 불러오지 못했습니다');
      return;
    }
    try {
      sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
        realtime: { params: { eventsPerSecond: 20 } },
        auth: { persistSession: false }
      });
    } catch (e) { setConn('off'); return; }
    connect();
    pingTimer = setInterval(function () {
      if (S.mode === 'control' && subscribed) send('ping', { t: Date.now() });
    }, 5000);
  }

  function connect() {
    if (!sb) return;
    if (channel) { try { sb.removeChannel(channel); } catch (e) {} channel = null; }
    subscribed = false;
    setConn('connecting');
    var name = (CFG.channelPrefix || 'ems-demo-') + S.room;
    channel = sb.channel(name, { config: { broadcast: { self: false, ack: false } } });
    ['log', 'live', 'card', 'rec', 'ping', 'pong', 'request-state', 'state', 'clear', 'hello'].forEach(function (ev) {
      channel.on('broadcast', { event: ev }, function (msg) {
        handleEvent(ev, (msg && msg.payload) || {});
      });
    });
    channel.subscribe(function (status) {
      if (status === 'SUBSCRIBED') {
        subscribed = true;
        setConn('ok');
        onSubscribed();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        subscribed = false;
        setConn('off');
        scheduleReconnect();
      } else {
        setConn('connecting');
      }
    });
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function () {
      if (!subscribed) connect();
    }, 2500);
  }

  function send(event, payload) {
    if (!channel || !subscribed) return false;
    var body = { type: 'broadcast', event: event, payload: Object.assign({ from: S.clientId, at: Date.now() }, payload || {}) };
    try {
      var p = channel.send(body);
      if (p && p.catch) p.catch(function () {});
      return true;
    } catch (e) { return false; }
  }

  function onSubscribed() {
    if (S.mode === 'tablet') {
      sendState();
    } else {
      send('request-state', {});
      var cl = $('#ctrlConn'); if (cl) { cl.textContent = '실시간 연결됨'; cl.className = 'ok'; }
    }
    send('hello', { mode: S.mode });
  }

  function sendState() {
    send('card', { card: S.card, ts: S.cardUpdated || Date.now() });
    send('rec', { rec: S.rec });
    var sent = $('#cardSent');
    if (sent) sent.textContent = '관제로 전송 ' + fmtTime(Date.now());
    var tail = S.logs.slice(-40);
    tail.forEach(function (l, i) {
      setTimeout(function () {
        send('log', { id: l.id, speaker: l.speaker, text: l.text, ts: l.ts });
      }, i * 30);
    });
  }

  function handleEvent(ev, p) {
    if (p.from === S.clientId) return;
    S.lastRx = Date.now();
    if (ev === 'ping') { if (S.mode === 'tablet') send('pong', { t: p.t }); return; }
    if (ev === 'pong') {
      if (typeof p.t === 'number') {
        S.latency = Date.now() - p.t;
        var el = $('#ctrlLatency'); if (el) el.textContent = S.latency + ' ms';
      }
      return;
    }
    if (ev === 'request-state') { if (S.mode === 'tablet') sendState(); return; }
    if (ev === 'hello') { if (S.mode === 'control') send('request-state', {}); return; }
    if (ev === 'state') {
      if (p.card) applyCard(normalizeCard(p.card), { ts: p.ts });
      if (p.rec) { S.rec = p.rec; updateRecUi(); }
      return;
    }
    if (ev === 'card') {
      if (p.card) applyCard(normalizeCard(p.card), { ts: p.ts || Date.now() });
      var lc = $('#ctrlCardUpdated'); if (lc) lc.textContent = '업데이트 ' + fmtTime(Date.now());
      return;
    }
    if (ev === 'rec') { S.rec = p.rec || S.rec; updateRecUi(); return; }
    if (ev === 'log') { addLog({ id: p.id || uid(), speaker: p.speaker || '환자', text: p.text, ts: p.ts }, { broadcast: false }); return; }
    if (ev === 'live') { showLive(p.speaker, p.text); return; }
    if (ev === 'clear') { clearLogs(true); return; }
  }

  function normalizeCard(c) {
    var n = emptyCard();
    if (!c) return n;
    ['age', 'sex', 'onset', 'sys', 'dia', 'pulse', 'spo2', 'temp', 'severity', 'memo'].forEach(function (k) {
      n[k] = c[k] == null ? '' : String(c[k]);
    });
    n.symptoms = Array.isArray(c.symptoms) ? c.symptoms.slice(0, 12) : [];
    return n;
  }

  var broadcastTimer = null;
  function broadcastCard() {
    clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(function () {
      var ok = send('card', { card: S.card, ts: S.cardUpdated || Date.now() });
      var sent = $('#cardSent');
      if (sent) sent.textContent = ok ? '관제로 전송 ' + fmtTime(Date.now()) : '연결 대기 중';
    }, 120);
  }

  /* ============================================================ 마이크 */
  var micStream = null, audioCtx = null, analyser = null, meterRaf = null, peakVal = 0;
  var METER_BARS = 40;

  function buildMeter() {
    var box = $('#meterBars');
    if (!box) return;
    box.innerHTML = '';
    for (var i = 0; i < METER_BARS; i++) box.appendChild(document.createElement('span'));
  }

  function setMicUi(on) {
    $('#micStart').disabled = on;
    $('#micStop').disabled = !on;
    $('#recStart').disabled = !on;
    $('#micHint').textContent = on ? '마이크 입력을 받는 중입니다' : '마이크 권한이 필요합니다';
    if (!on) {
      $('#meterState').textContent = '대기';
      $('#meterState').className = 'meter-state';
      $$('#meterBars span').forEach(function (s) { s.style.height = '8%'; s.className = ''; });
      $('#meterDb').textContent = '— dB';
    }
  }

  function startMic() {
    if (micStream) return Promise.resolve(micStream);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('이 브라우저는 마이크 녹음을 지원하지 않습니다');
      return Promise.reject(new Error('unsupported'));
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    }).then(function (stream) {
      micStream = stream;
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var src = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.2;
      src.connect(analyser);
      setMicUi(true);
      runMeter();
      requestWakeLock();
      return stream;
    }).catch(function (err) {
      setMicUi(false);
      var msg = '마이크를 열 수 없습니다';
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) msg = '마이크 권한이 차단되었습니다 — 브라우저 설정에서 허용하거나 아래 녹음 파일 선택을 쓰세요';
      else if (err && err.name === 'NotFoundError') msg = '마이크 장치를 찾지 못했습니다 — 녹음 파일 선택을 쓰세요';
      toast(msg);
      $('#micHint').textContent = msg;
      throw err;
    });
  }

  function stopMic() {
    if (micStream) {
      micStream.getTracks().forEach(function (t) { t.stop(); });
      micStream = null;
    }
    if (audioCtx) { try { audioCtx.close(); } catch (e) {} audioCtx = null; }
    analyser = null;
    cancelAnimationFrame(meterRaf);
    setMicUi(false);
    if (recorder && recorder.state === 'recording') stopRecording();
  }

  function runMeter() {
    if (!analyser) return;
    var bars = $$('#meterBars span');
    var buf = new Uint8Array(analyser.fftSize);
    var step = function () {
      if (!analyser) return;
      analyser.getByteTimeDomainData(buf);
      var sum = 0;
      for (var i = 0; i < buf.length; i++) { var x = (buf[i] - 128) / 128; sum += x * x; }
      var rms = Math.sqrt(sum / buf.length);
      var db = 20 * Math.log10(rms || 1e-8);
      var pct = clamp((db + 60) / 60 * 100, 0, 100);
      peakVal = Math.max(peakVal * 0.994, pct);
      var active = Math.round(pct / 100 * METER_BARS);
      for (var j = 0; j < bars.length; j++) {
        var h = j < active ? (18 + (j / bars.length) * 82) : 8;
        bars[j].style.height = h + '%';
        var cls = j < active ? (j > METER_BARS * 0.88 ? 'clip' : j > METER_BARS * 0.68 ? 'hot' : 'on') : '';
        if (bars[j].className !== cls) bars[j].className = cls;
      }
      $('#meterDb').textContent = (db <= -59 ? '—' : db.toFixed(0)) + ' dB';
      $('#meterPeak').textContent = '최대 ' + Math.round(peakVal) + '%';
      var st = $('#meterState');
      if (pct > 10) { st.textContent = '수음 중'; st.className = 'meter-state live'; }
      else { st.textContent = micStream ? '무음' : '대기'; st.className = 'meter-state'; }
      meterRaf = requestAnimationFrame(step);
    };
    step();
  }

  var wakeLock = null;
  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (l) {
      wakeLock = l;
      l.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () {});
  }

  /* ============================================================ 녹음 */
  var recorder = null, recChunks = [], recStartTs = 0, recTimer = null, recAutoStop = null, recUrl = null;

  function pickMime() {
    if (!window.MediaRecorder) return null;
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < cands.length; i++) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    }
    return '';
  }

  function startRecording() {
    if (!window.MediaRecorder) { toast('이 브라우저는 녹음을 지원하지 않습니다 — 파일 선택을 쓰세요'); return; }
    startMic().then(function (stream) {
      if (recorder && recorder.state === 'recording') return;
      recChunks = [];
      var mime = pickMime();
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e) {
        toast('녹음을 시작할 수 없습니다 — 파일 선택을 쓰세요');
        return;
      }
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
      recorder.onstop = finishRecording;
      recorder.start(500);
      recStartTs = Date.now();
      S.rec = { state: 'recording', seconds: 0 };
      send('rec', { rec: S.rec });
      $('#recStart').disabled = true;
      $('#recStart').classList.add('on');
      $('#recStop').disabled = false;
      $('#recTimer').classList.add('rec');
      $('#recTimer').textContent = '00:00 / 00:30';
      recTimer = setInterval(function () {
        var s = Math.floor((Date.now() - recStartTs) / 1000);
        $('#recTimer').textContent = fmtDur(s) + ' / 00:30';
        S.rec.seconds = s;
        if (s % 3 === 0) send('rec', { rec: S.rec });
        if (s >= 30) stopRecording();
      }, 250);
      updateRecUi();
    }).catch(function () {});
  }

  function stopRecording() {
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (e) {}
    }
    clearInterval(recTimer);
  }

  function finishRecording() {
    var type = (recorder && recorder.mimeType) || 'audio/webm';
    var blob = new Blob(recChunks, { type: type });
    var secs = Math.floor((Date.now() - recStartTs) / 1000);
    if (recUrl) URL.revokeObjectURL(recUrl);
    recUrl = URL.createObjectURL(blob);
    var audio = $('#recAudio');
    audio.src = recUrl;
    audio.classList.remove('hidden');
    var ext = type.indexOf('mp4') >= 0 ? 'm4a' : type.indexOf('ogg') >= 0 ? 'ogg' : 'webm';
    var dl = $('#recDownload');
    dl.href = recUrl;
    dl.download = 'ems-rec-' + S.room + '-' + new Date().toISOString().slice(11, 19).replace(/:/g, '') + '.' + ext;
    dl.classList.remove('hidden');
    $('#recInfo').textContent = '녹음 완료 · ' + secs + '초 · ' + Math.round(blob.size / 1024) + 'KB (' + ext + ')';
    S.rec = { state: 'done', seconds: secs };
    send('rec', { rec: S.rec });
    $('#recStart').disabled = false;
    $('#recStart').classList.remove('on');
    $('#recStop').disabled = true;
    $('#recTimer').classList.remove('rec');
    updateRecUi();
    toast('녹음 완료 — 재생해 보세요');
  }

  function updateRecUi() {
    var el = $('#ctrlRec');
    if (!el) return;
    var r = S.rec || { state: 'idle', seconds: 0 };
    if (r.state === 'recording') { el.textContent = '녹음 중 ' + fmtDur(r.seconds || 0); el.className = 'rec-live'; }
    else if (r.state === 'done') { el.textContent = '완료 · ' + (r.seconds || 0) + '초'; el.className = 'ok'; }
    else { el.textContent = '대기'; el.className = ''; }
  }

  /* ============================================================ STT */
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recog = null, sttOn = false, sttWant = false, sttRestart = null, lastLiveSent = 0;

  function setSttUi(on) {
    $('#sttStart').disabled = on;
    $('#sttStop').disabled = !on;
    $('#sttHint').textContent = on ? '듣는 중 · ko-KR' : (SR ? 'Chrome · 태블릿 권장' : '미지원 브라우저');
    $('#sttStatus').textContent = on ? '' : '';
  }

  function startStt() {
    if (!SR) {
      $('#sttUnsupported').classList.remove('hidden');
      toast('이 브라우저는 음성인식을 지원하지 않습니다 — 수동 입력·시연 버튼을 쓰세요');
      return;
    }
    if (sttOn) return;
    try {
      recog = new SR();
      recog.lang = 'ko-KR';
      recog.continuous = true;
      recog.interimResults = true;
      recog.maxAlternatives = 1;

      recog.onstart = function () { sttOn = true; setSttUi(true); };
      recog.onresult = function (e) {
        var interim = '';
        for (var i = e.resultIndex; i < e.results.length; i++) {
          var res = e.results[i];
          var txt = (res[0] && res[0].transcript ? res[0].transcript : '').trim();
          if (!txt) continue;
          if (res.isFinal) {
            showLive('', '');
            addLog({ id: uid(), speaker: S.speaker, text: txt, ts: Date.now() }, { broadcast: true });
          } else {
            interim += txt + ' ';
          }
        }
        if (interim) {
          showLive(S.speaker, interim.trim());
          var now = Date.now();
          if (now - lastLiveSent > 150) {
            lastLiveSent = now;
            send('live', { speaker: S.speaker, text: interim.trim().slice(0, 120) });
          }
        }
      };
      recog.onerror = function (e) {
        var err = e && e.error;
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          sttWant = false;
          sttOn = false;
          setSttUi(false);
          $('#sttHint').textContent = '마이크/음성인식이 차단됨';
          toast('음성인식 권한이 차단되었습니다 — 수동 입력·시연 버튼을 쓰세요');
        } else if (err === 'network') {
          $('#sttHint').textContent = '음성인식 서버 연결 실패 (사내망)';
          toast('음성인식 서버에 닿지 않습니다 — 수동 입력·시연 버튼을 쓰세요');
        } else if (err === 'no-speech') {
          /* 무음 — 자동 재시작 */
        }
      };
      recog.onend = function () {
        sttOn = false;
        if (sttWant) {
          clearTimeout(sttRestart);
          sttRestart = setTimeout(function () {
            try { recog.start(); } catch (e) { setSttUi(false); }
          }, 250);
        } else {
          setSttUi(false);
        }
      };
      sttWant = true;
      recog.start();
      setSttUi(true);
    } catch (err) {
      setSttUi(false);
      toast('음성인식을 시작하지 못했습니다');
    }
  }

  function stopStt() {
    sttWant = false;
    clearTimeout(sttRestart);
    if (recog) { try { recog.stop(); } catch (e) {} }
    sttOn = false;
    setSttUi(false);
    showLive('', '');
  }

  var liveTimer = null;
  function showLive(speaker, text) {
    var box = S.mode === 'control' ? $('#ctrlLive') : $('#tabletLive');
    if (!box) return;
    clearTimeout(liveTimer);
    if (!text) { box.innerHTML = ''; return; }
    box.innerHTML = '<b>' + esc(speaker || S.speaker) + '</b><span>' + esc(text) + '</span>';
    liveTimer = setTimeout(function () { box.innerHTML = ''; }, 4000);
  }

  /* ============================================================ 데모 */
  var DEMO = [
    { speaker: '환자', text: '예순세 살이고 숨이 가빠요' },
    { speaker: '대원', text: '63세시고, 숨이 가쁘셔서 신고하신 거죠?' },
    { speaker: '환자', text: '네, 10분 전부터 가슴도 답답해요' },
    { speaker: '대원', text: '혈압 150에 95, 산소포화도 93% 확인' }
  ];

  function renderDemoButtons() {
    var box = $('#demoBtns');
    if (!box) return;
    box.innerHTML = DEMO.map(function (d, i) {
      return '<button type="button" class="btn" data-speaker="' + d.speaker + '" data-idx="' + i + '"><b>' + (i + 1) + ' · ' + d.speaker + '</b>' + esc(d.text) + '</button>';
    }).join('');
  }

  function runDemo(i) {
    var d = DEMO[i];
    if (!d) return;
    addLog({ id: uid(), speaker: d.speaker, text: d.text, ts: Date.now() }, { broadcast: true });
  }

  var autoRunning = false;
  function runDemoAuto() {
    if (autoRunning) return;
    autoRunning = true;
    var btn = $('#demoAuto');
    btn.disabled = true;
    var i = 0;
    var next = function () {
      if (i >= DEMO.length) {
        autoRunning = false;
        btn.disabled = false;
        toast('시연 4단계 완료 — 관제 PC를 확인하세요');
        return;
      }
      runDemo(i++);
      setTimeout(next, 1900);
    };
    next();
  }

  /* ============================================================ 설정/방 */
  function setRoom(room) {
    room = String(room || '').replace(/\D/g, '').slice(0, 4);
    if (room.length !== 4) { toast('방 코드는 숫자 4자리입니다'); $('#roomInput').value = S.room; return; }
    if (room === S.room && subscribed) { updateUrl(); return; }
    S.room = room;
    $('#roomInput').value = room;
    $('#pairRoom').textContent = room;
    $('#ctrlRoom').textContent = room;
    $$('.room-slot').forEach(function (el) { el.textContent = room; });
    // 방을 바꾸면 이전 방 로그는 비운다
    S.logs = []; S.seen = {};
    renderAllLogs();
    loadPersist();
    renderTabletCard([]);
    renderControlCard([]);
    updateUrl();
    connect();
    toast('방 ' + room + '으로 연결합니다');
  }

  function persist() {
    if (S.mode !== 'tablet') return;
    try {
      localStorage.setItem('ems-triage-demo:' + S.room, JSON.stringify({
        card: S.card, logs: S.logs.slice(-80), severityManual: S.severityManual,
        cardUpdated: S.cardUpdated, savedAt: Date.now()
      }));
    } catch (e) {}
  }

  function loadPersist() {
    if (S.mode !== 'tablet') return;
    try {
      var raw = localStorage.getItem('ems-triage-demo:' + S.room);
      if (!raw) return;
      var d = JSON.parse(raw);
      if (!d) return;
      if (d.card) { S.card = normalizeCard(d.card); S.cardUpdated = d.cardUpdated || 0; }
      if (Array.isArray(d.logs)) {
        S.logs = [];
        S.seen = {};
        d.logs.forEach(function (l) { if (l && l.id && l.text) { S.logs.push(l); S.seen[l.id] = 1; } });
      }
      S.severityManual = !!d.severityManual;
    } catch (e) {}
  }

  /* ============================================================ QR */
  var qrUrlText = '';
  function openQr(title, url) {
    qrUrlText = url;
    $('#qrTitle').textContent = title;
    $('#qrUrl').textContent = url;
    var box = $('#qrBox');
    box.innerHTML = '';
    try {
      if (typeof qrcode === 'function') {
        var qr = qrcode(0, 'M');
        qr.addData(url);
        qr.make();
        box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      } else { throw new Error('no qr'); }
    } catch (e) {
      box.innerHTML = '<div style="font-size:12px;color:#7d8ba0;text-align:center">QR 라이브러리를 불러오지 못했습니다.<br>아래 링크를 복사해 사용하세요.</div>';
    }
    $('#qrModal').classList.remove('hidden');
  }

  /* ============================================================ 모드/UI */
  function applyMode(mode) {
    S.mode = mode === 'control' ? 'control' : 'tablet';
    document.body.classList.toggle('mode-control', S.mode === 'control');
    document.body.classList.toggle('mode-tablet', S.mode === 'tablet');
    $('#view-tablet').classList.toggle('active', S.mode === 'tablet');
    $('#view-control').classList.toggle('active', S.mode === 'control');
    $$('.mode-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === S.mode); });
    updateUrl();
    if (S.mode === 'control') {
      renderControlCard([]);
      renderAllLogs();
      if (subscribed) send('request-state', {});
      var first = $('#ctrlLogCount');
      if (first) first.textContent = String(S.logs.length);
    } else {
      renderTabletCard([]);
      renderAllLogs();
    }
  }

  function bindUi() {
    $$('.mode-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        applyMode(b.dataset.mode);
        if (S.mode === 'control') send('request-state', {});
        else if (subscribed) sendState();
      });
    });

    $('#roomInput').value = S.room;
    $('#roomInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') setRoom(this.value); });
    $('#roomGo').addEventListener('click', function () { setRoom($('#roomInput').value); });
    $('#roomRand').addEventListener('click', function () {
      var r = String(Math.floor(1000 + Math.random() * 9000));
      setRoom(r);
    });

    $('#copyCtrl').addEventListener('click', function () { copyText(pageUrl('control'), '관제 PC 링크를 복사했습니다'); });
    $('#copyTablet').addEventListener('click', function () { copyText(pageUrl('tablet'), '태블릿 링크를 복사했습니다'); });
    $('#copyTablet2').addEventListener('click', function () { copyText(pageUrl('tablet'), '태블릿 링크를 복사했습니다'); });
    $('#qrCtrl').addEventListener('click', function () { openQr('관제 PC 접속 QR · 방 ' + S.room, pageUrl('control')); });
    $('#qrTablet').addEventListener('click', function () { openQr('태블릿 접속 QR · 방 ' + S.room, pageUrl('tablet')); });
    $('#qrTablet2').addEventListener('click', function () { openQr('태블릿 접속 QR · 방 ' + S.room, pageUrl('tablet')); });
    $('#qrClose').addEventListener('click', function () { $('#qrModal').classList.add('hidden'); });
    $('#qrModal').addEventListener('click', function (e) { if (e.target === this) this.classList.add('hidden'); });
    $('#qrCopy').addEventListener('click', function () { copyText(qrUrlText, '링크를 복사했습니다'); });

    // 마이크
    $('#micStart').addEventListener('click', function () { startMic().catch(function () {}); });
    $('#micStop').addEventListener('click', function () { stopMic(); });
    $('#recStart').addEventListener('click', function () { startRecording(); });
    $('#recStop').addEventListener('click', function () { stopRecording(); });

    $('#fileInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var url = URL.createObjectURL(f);
      $('#filePlayWrap').classList.remove('hidden');
      $('#fileAudio').src = url;
      $('#fileName').textContent = f.name + ' · ' + Math.round(f.size / 1024) + 'KB';
      $('#fileAudio').play().catch(function () {});
    });

    // STT
    $('#sttStart').addEventListener('click', startStt);
    $('#sttStop').addEventListener('click', stopStt);
    $$('#speakerSeg .seg-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        S.speaker = b.dataset.speaker;
        $$('#speakerSeg .seg-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      });
    });

    $('#manualInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') $('#manualSend').click();
    });
    $('#manualSend').addEventListener('click', function () {
      var v = $('#manualInput').value.trim();
      if (!v) return;
      addLog({ id: uid(), speaker: S.speaker, text: v, ts: Date.now() }, { broadcast: true });
      $('#manualInput').value = '';
    });

    $('#demoBtns').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-idx]');
      if (!b) return;
      runDemo(+b.dataset.idx);
    });
    $('#demoAuto').addEventListener('click', runDemoAuto);

    $('#logClear').addEventListener('click', function () {
      clearLogs(false);
      toast('로그를 비웠습니다');
    });

    // 카드 입력
    var fieldMap = { '#f-age': 'age', '#f-sex': 'sex', '#f-onset': 'onset', '#f-sys': 'sys', '#f-dia': 'dia', '#f-pulse': 'pulse', '#f-spo2': 'spo2', '#f-temp': 'temp' };
    Object.keys(fieldMap).forEach(function (sel) {
      var el = $(sel);
      el.addEventListener('input', function () {
        var patch = {}; patch[fieldMap[sel]] = el.value;
        S.severityManual = false;
        setCardFields(patch);
      });
    });
    $('#f-severity').addEventListener('change', function () {
      S.severityManual = !!this.value;
      setCardFields({ severity: this.value });
      renderTabletCard([]);
    });
    $('#f-memo').addEventListener('input', function () {
      setCardFields({ memo: this.value });
    });

    $('#symptomChips').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-sym]');
      if (!b) return;
      var sym = b.dataset.sym;
      setCardFields({ symptoms: S.card.symptoms.filter(function (s) { return s !== sym; }) });
    });
    $('#symptomInput').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var v = this.value.trim();
      if (!v) return;
      var list = S.card.symptoms.slice();
      if (list.indexOf(v) < 0) list.push(v);
      setCardFields({ symptoms: list });
      this.value = '';
    });

    $('#cardReset').addEventListener('click', function () {
      S.card = emptyCard();
      S.severityManual = false;
      S.cardUpdated = Date.now();
      applyCard(S.card, { ts: S.cardUpdated });
      broadcastCard();
      persist();
      toast('환자카드를 초기화했습니다');
    });

    // 관제
    $('#ctrlCopyLog').addEventListener('click', function () {
      var text = S.logs.map(function (l) { return '[' + fmtTime(l.ts) + '] ' + l.speaker + ': ' + l.text; }).join('\n');
      if (!text) return toast('복사할 로그가 없습니다');
      copyText(text, '문진 로그를 복사했습니다');
    });
    $('#ctrlCsv').addEventListener('click', function () {
      if (!S.logs.length) return toast('저장할 로그가 없습니다');
      var rows = [['시각', '화자', '발화']];
      S.logs.forEach(function (l) { rows.push([fmtTime(l.ts), l.speaker, l.text]); });
      var csv = '\ufeff' + rows.map(function (r) {
        return r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(',');
      }).join('\r\n');
      var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'ems-log-' + S.room + '-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    });
    $('#ctrlClear').addEventListener('click', function () { clearLogs(false); });
    $('#ctrlCardCopy').addEventListener('click', function () {
      var c = S.card;
      var auto = autoSeverity(c);
      var lines = [
        '[구급 환자카드 · 방 ' + S.room + ']',
        '나이/성별: ' + (c.age ? c.age + '세' : '—') + ' / ' + (c.sex || '—'),
        '주증상: ' + (c.symptoms.length ? c.symptoms.join(', ') : '—'),
        '발병 경과: ' + (c.onset || '—'),
        '활력징후: 혈압 ' + ((c.sys || '—') + '/' + (c.dia || '—')) + ', 맥박 ' + (c.pulse || '—') + ', SpO2 ' + (c.spo2 || '—') + '%, 체온 ' + (c.temp || '—') + '℃',
        '중증도: ' + (c.severity || auto.label || '—'),
        '메모: ' + (c.memo || '—')
      ];
      copyText(lines.join('\n'), '환자카드를 복사했습니다');
    });
    $('#ctrlFull').addEventListener('click', function () {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () {});
    });

    window.addEventListener('online', function () { if (!subscribed) connect(); });
    window.addEventListener('offline', function () { setConn('off'); });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && !subscribed) connect();
      if (document.visibilityState === 'visible' && S.mode === 'control') send('request-state', {});
    });
  }

  /* ============================================================ PWA (설치형 앱) */
  var installEvt = null;          // beforeinstallprompt 로 잡아둔 설치 프롬프트
  var guidePlatform = 'other';

  function isStandalone() {
    try {
      if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
      if (window.matchMedia && window.matchMedia('(display-mode: fullscreen)').matches) return true;
    } catch (e) { /* 무시 */ }
    return window.navigator.standalone === true;
  }

  function platform() {
    var ua = navigator.userAgent || '';
    var touch = navigator.maxTouchPoints || 0;
    if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
    if (/Macintosh/.test(ua) && touch > 1) return 'ios';          // iPadOS 13+ (데스크탑 UA)
    if (/Android/.test(ua)) return 'android';
    if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return 'desktop';
    return 'other';
  }

  function refreshInstallBtn() {
    var btn = $('#installBtn');
    if (!btn) return;
    var show = !isStandalone();                                   // 이미 앱으로 실행 중이면 숨김
    btn.hidden = !show;
    btn.classList.toggle('hidden', !show);
    if (!show) return;
    if (installEvt) { btn.textContent = '📲 앱 설치'; btn.title = '한 번 누르면 설치됩니다'; }
    else if (platform() === 'ios') { btn.textContent = '📲 홈 화면에 추가'; btn.title = 'Safari 공유 → 홈 화면에 추가'; }
    else { btn.textContent = '📲 앱 설치'; btn.title = '설치 방법 보기'; }
  }

  function installGuideHtml(p, canPrompt) {
    if (canPrompt) {
      return '<p><b>지금 설치</b>를 누르면 바로 앱으로 설치됩니다.</p>' +
        '<p>설치하면 주소창 없이 전체화면으로 열리고, 홈 화면·바탕화면 아이콘으로 바로 시작합니다.</p>';
    }
    if (p === 'ios') {
      return '<p><b>Safari</b>로 이 페이지를 열어야 설치할 수 있습니다. (iPhone·iPad의 Chrome·네이버·카카오톡 안에서는 불가)</p>' +
        '<ol><li>화면 아래(위)의 <span class="kbd">공유</span> 버튼을 누릅니다</li>' +
        '<li>목록을 내려 <b>홈 화면에 추가</b>를 선택</li>' +
        '<li>오른쪽 위 <b>추가</b>를 누릅니다</li></ol>' +
        '<p style="margin-top:8px">설치 후 홈 화면의 <b>구급문진</b> 아이콘으로 열면 주소창 없는 앱 화면이 됩니다.</p>';
    }
    if (p === 'android') {
      return '<p><b>Chrome</b> 기준입니다.</p>' +
        '<ol><li>오른쪽 위 <span class="kbd">⋮</span> 메뉴를 누릅니다</li>' +
        '<li><b>앱 설치</b> 또는 <b>홈 화면에 추가</b>를 선택</li>' +
        '<li><b>설치</b>를 누릅니다</li></ol>' +
        '<p style="margin-top:8px">삼성 인터넷은 메뉴 → <b>페이지를 홈 화면에 추가</b>를 사용합니다.</p>';
    }
    if (p === 'desktop') {
      return '<p>Chrome·Edge 기준입니다.</p>' +
        '<ol><li>주소창 오른쪽의 <b>설치 아이콘</b>(모니터·⊕)을 누르거나</li>' +
        '<li><span class="kbd">⋮</span> 메뉴 → <b>저장 및 공유</b> → <b>페이지를 앱으로 설치</b></li></ol>' +
        '<p style="margin-top:8px">설치하면 관제 PC 화면을 창 없는 전체화면 앱으로 띄울 수 있습니다.</p>';
    }
    return '<p>이 브라우저는 자동 설치를 지원하지 않습니다. 브라우저 메뉴에서 <b>홈 화면에 추가</b>·<b>앱 설치</b>를 찾아보세요.</p>';
  }

  function openInstallGuide() {
    var sheet = $('#installSheet');
    if (!sheet) return;
    guidePlatform = platform();
    $('#installBody').innerHTML = installGuideHtml(guidePlatform, !!installEvt);
    $('#installNow').classList.toggle('hidden', !installEvt);
    sheet.classList.remove('hidden');
  }

  function closeInstallGuide() {
    var sheet = $('#installSheet');
    if (sheet) sheet.classList.add('hidden');
  }

  function runInstallPrompt() {
    if (!installEvt) { openInstallGuide(); return; }
    var evt = installEvt;
    installEvt = null;
    closeInstallGuide();
    try { evt.prompt(); } catch (e) { openInstallGuide(); return; }
    var done = function (res) {
      if (res && res.outcome === 'accepted') toast('앱을 설치했습니다 — 홈 화면 아이콘으로 실행하세요');
      else toast('설치를 취소했습니다 — 나중에 📲 앱 설치로 다시 할 수 있습니다');
      refreshInstallBtn();
    };
    if (evt.userChoice && evt.userChoice.then) evt.userChoice.then(done, done);
    else done(null);
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();                    // 브라우저 기본 미니 배너 대신 헤더 버튼으로 안내
    installEvt = e;
    refreshInstallBtn();
  });

  window.addEventListener('appinstalled', function () {
    installEvt = null;
    closeInstallGuide();
    toast('앱을 설치했습니다 — 홈 화면 아이콘으로 실행하세요');
    refreshInstallBtn();
  });

  function registerSw() {
    if (!('serviceWorker' in navigator)) return;
    var https = location.protocol === 'https:';
    var local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!https && !local) return;
    navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then(function (reg) {
      window.__swReg = reg;                                    // 진단용
      var hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (hadController) toast('앱이 새 버전으로 업데이트되었습니다');
        hadController = true;
      });
      reg.addEventListener('updatefound', function () {
        var sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', function () {
          if (sw.state === 'installed' && reg.active) toast('새 버전이 준비되었습니다 — 화면을 새로고침하면 적용됩니다');
        });
      });
    }).catch(function (err) {
      console.warn('[PWA] 서비스워커 등록 실패:', err && err.message ? err.message : err);
    });
  }

  function initPwa() {
    refreshInstallBtn();
    var btn = $('#installBtn');
    if (btn) btn.addEventListener('click', function () { installEvt ? runInstallPrompt() : openInstallGuide(); });
    var now = $('#installNow');
    if (now) now.addEventListener('click', runInstallPrompt);
    var close = $('#installClose');
    if (close) close.addEventListener('click', closeInstallGuide);
    var sheet = $('#installSheet');
    if (sheet) sheet.addEventListener('click', function (e) { if (e.target === sheet) closeInstallGuide(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeInstallGuide(); });
    try {
      window.matchMedia('(display-mode: standalone)').addEventListener('change', refreshInstallBtn);
    } catch (e) { /* 구형 브라우저 무시 */ }
    registerSw();
  }

  /* ============================================================ tick */
  function tick() {
    var last = $('#ctrlLast');
    if (last) {
      if (!S.lastRx) last.textContent = '—';
      else {
        var d = Math.floor((Date.now() - S.lastRx) / 1000);
        last.textContent = d < 1 ? '방금' : d < 60 ? d + '초 전' : Math.floor(d / 60) + '분 전';
      }
    }
    if (S.rec && S.rec.state === 'recording') updateRecUi();
  }

  /* ============================================================ init */
  function init() {
    if (CFG.supabaseUrl) { $('#pairRoom').textContent = S.room; $('#ctrlRoom').textContent = S.room; $$('.room-slot').forEach(function (el) { el.textContent = S.room; }); }
    buildMeter();
    renderDemoButtons();
    bindUi();
    S.mode = params.get('mode') === 'control' ? 'control' : 'tablet';
    loadPersist();
    applyMode(S.mode);
    renderTabletCard([]);
    renderControlCard([]);
    renderAllLogs();
    updateRecUi();
    $('#sttUnsupported').classList.toggle('hidden', !!SR);
    if (!SR) $('#sttHint').textContent = '음성인식 미지원';
    setConn('connecting');
    initRealtime();
    initPwa();
    setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
