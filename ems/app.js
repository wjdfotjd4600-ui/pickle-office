/* =====================================================================
   구급 문진 · 관제 실시간 v2
   - 원클릭 녹음 + 한국어 STT + (선택) OpenAI 문맥 분석 + Whisper
   - 공식 Pre-KTAS(보건복지부 고시 제2024-199호 별표1·2) 대조 추천
   - 최초보고 초안 · 보관/공유 항목 분리 · 지난 보고 이후 변경
   - 연결: Supabase Realtime Broadcast (ems-demo-<room>)
   ===================================================================== */
(function () {
  'use strict';
  window.__emsBuild = 'v2.13-2026-12-02';

  var CFG = window.EMS_CONFIG || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var params = new URLSearchParams(location.search);

  /* ================================================================ state */
  function emptyCard() {
    return {
      age: '', sex: '', chief: '', onset: '',
      symptoms: [],                       /* [{name,status:'present'|'absent',evidence}] */
      sys: '', dia: '', pulse: '', rr: '', spo2: '', temp: '', glucose: '', pain: '',
      avpu: '', gcs: '', transport: '', memo: '',
      avpuBy: '', avpuEvidence: '', avpuStale: false,   /* 확정 의식의 확인 주체 · 근거 */
      conversation: { state: '', evidence: '', ts: 0 }, /* 대화 기반 의식 추정: alert | reassess | '' */
      evidence: {},                       /* field -> 근거 발화 */
      updatedAt: 0
    };
  }

  var S = {
    mode: params.get('mode') === 'control' ? 'control' : 'tablet',
    room: (params.get('room') || CFG.defaultRoom || '1190').replace(/\D/g, '').slice(0, 4) || '1190',
    card: emptyCard(),
    logs: [],
    history: [],
    recheck: [],
    triage: null,
    manualLevel: null,
    aiHints: [],
    pendingQuestions: null,
    lastReadback: null,
    rec: { state: 'idle', seconds: 0, stt: 'idle' },
    conn: 'connecting',
    latency: null,
    lastRx: 0,
    cardUpdated: 0,
    clientId: 'c' + Math.random().toString(36).slice(2, 9),
    seen: {},
    ai: { key: '', model: 'gpt-4o-mini', state: 'none', error: '', busy: false },
    data: null,
    reportDirty: false,
    reportSnap: null,
    reportGroups: { store: {}, share: {} },
    intake: {
      site: '', location: '', detail: '', receivedAt: Date.now(), title: '구급출동', content: '', contentDirty: false,
      smell: '무', type: '인적', grade: '', area: '사내', org: '', name: '', contact: '', ppe: '', hospital: '', etc: '', external: false
    },
    reports: { zero: { dirty: false, auto: true }, msg: { dirty: false, auto: true } },
    remoteStage: null,
    rxLog: null,
    whisper: null
  };

  var KEY_STORE = 'ems-openai-key-v2';
  var MODEL_STORE = 'ems-openai-model-v2';
  var GROUP_STORE = 'ems-report-groups-v2';

  /* ================================================================ utils */
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function clamp(n, a, b) { return Math.min(b, Math.max(a, n)); }
  function num(v) { if (v === '' || v === null || v === undefined) return null; var n = Number(v); return isNaN(n) ? null : n; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function fmtTime(ts) { var d = new Date(ts || Date.now()); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function fmtDur(s) { return pad(Math.floor(s / 60)) + ':' + pad(s % 60); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function norm(s) { return String(s == null ? '' : s).replace(/[\s(),.\-·:;'"<>\/\[\]]/g, ''); }
  function nowIso() { return new Date().toISOString(); }

  var toastTimer = null;
  function toast(msg) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2600);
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
    try { document.execCommand('copy'); done(); } catch (e) { toast('복사 실패 — 내용을 직접 선택하세요'); }
    document.body.removeChild(ta);
  }

  function pageUrl(mode, room) {
    return location.origin + location.pathname + '?mode=' + mode + '&room=' + (room || S.room);
  }
  function updateUrl() {
    try { history.replaceState(null, '', '?mode=' + S.mode + '&room=' + S.room); } catch (e) { /* file:// */ }
  }

  /* ============================================================ 설정/OpenAI */
  function loadSettings() {
    try {
      S.ai.key = localStorage.getItem(KEY_STORE) || '';
      S.ai.model = localStorage.getItem(MODEL_STORE) || 'gpt-4o-mini';
      var g = JSON.parse(localStorage.getItem(GROUP_STORE) || 'null');
      if (g && g.store && g.share) S.reportGroups = g;
    } catch (e) { /* ignore */ }
    S.ai.state = S.ai.key ? 'ok' : 'none';
  }

  function saveGroups() {
    try { localStorage.setItem(GROUP_STORE, JSON.stringify(S.reportGroups)); } catch (e) { /* ignore */ }
  }

  function maskKey(k) {
    if (!k) return '—';
    if (k.length <= 10) return k.slice(0, 2) + '…' + k.slice(-2);
    return k.slice(0, 3) + '…' + k.slice(-4);
  }

  function aiModeLabel() {
    if (S.ai.busy) return S.ai.key ? 'OpenAI 분석 중' : '기본 규칙 모드로 기록 중';
    if (!S.ai.key) return '키 미설정 · 기본 규칙 모드';
    if (S.ai.state === 'error') return 'OpenAI 오류 · 규칙 모드';
    return 'OpenAI 문맥 분석';
  }

  function updateAiUi() {
    var label = aiModeLabel();
    var badge = $('#aiModeBadge');
    if (badge) {
      badge.textContent = label;
      badge.className = 'ai-badge ' + (S.ai.busy ? 'busy' : !S.ai.key ? 'wait' : S.ai.state === 'error' ? 'bad' : 'ok');
    }
    var pill = $('#modePill');
    if (pill) { pill.textContent = label; pill.className = 'mode-pill ' + (!S.ai.key ? 'wait' : S.ai.state === 'error' ? 'bad' : 'ok'); }
    var sp = $('#settingsModePill');
    if (sp) { sp.textContent = label; sp.className = 'mode-pill ' + (!S.ai.key ? 'wait' : S.ai.state === 'error' ? 'bad' : 'ok'); }
    var ch = $('#settingsModeHint');
    if (ch) ch.textContent = !S.ai.key
      ? 'API 키가 없으면 질문형 어미·부정어·정정어를 구분하는 고도화 규칙 모드로 동작합니다.'
      : S.ai.state === 'error' ? ('마지막 오류: ' + (S.ai.error || '알 수 없음') + ' — 규칙 모드로 계속 동작합니다.')
        : '대화 문맥을 OpenAI로 분석해 화자·질문/답변/복창·정정을 판별합니다.';
    var ca = $('#ctrlAiMode');
    if (ca) ca.textContent = label;
  }

  function showSettings() {
    var modal = $('#settingsModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    var input = $('#apiKeyInput');
    if (input) { input.value = ''; input.type = 'password'; }
    var saved = $('#keySavedRow');
    if (saved) saved.classList.toggle('hidden', !S.ai.key);
    var masked = $('#keyMasked');
    if (masked) masked.textContent = maskKey(S.ai.key);
    var ms = $('#modelSelect');
    if (ms) ms.value = S.ai.model;
    var res = $('#keyTestResult');
    if (res) res.textContent = '';
    updateAiUi();
    updateDataStatus();
  }

  function hideSettings() {
    var modal = $('#settingsModal');
    if (modal) modal.classList.add('hidden');
  }

  function saveKey() {
    var input = $('#apiKeyInput');
    var v = (input.value || '').trim();
    if (!v) { toast('API 키를 입력하세요'); return; }
    if (!/^sk-[A-Za-z0-9_\-]{8,}$/.test(v)) { toast('sk-로 시작하는 키 형식이 아닙니다'); return; }
    S.ai.key = v;
    S.ai.state = 'ok';
    S.ai.error = '';
    try { localStorage.setItem(KEY_STORE, v); } catch (e) { toast('저장 실패 — 브라우저 저장 공간을 확인하세요'); }
    input.value = '';
    $('#keySavedRow').classList.remove('hidden');
    $('#keyMasked').textContent = maskKey(v);
    updateAiUi();
    toast('이 브라우저에만 저장했습니다');
  }

  function deleteKey() {
    S.ai.key = '';
    S.ai.state = 'none';
    S.ai.error = '';
    try { localStorage.removeItem(KEY_STORE); } catch (e) { /* ignore */ }
    $('#keySavedRow').classList.add('hidden');
    $('#apiKeyInput').value = '';
    updateAiUi();
    toast('저장된 키를 삭제했습니다');
  }

  async function callOpenAI(messages, opts) {
    opts = opts || {};
    var useKey = opts.key || S.ai.key;
    if (!useKey) throw new Error('no-key');
    var res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + useKey },
      body: JSON.stringify({
        model: opts.model || S.ai.model,
        temperature: opts.temperature == null ? 0.1 : opts.temperature,
        max_tokens: opts.max_tokens || 900,
        response_format: { type: 'json_object' },
        messages: messages
      })
    });
    if (!res.ok) {
      var t = '';
      try { t = await res.text(); } catch (e) { /* ignore */ }
      var err = new Error('HTTP ' + res.status + ' ' + t.slice(0, 180));
      err.status = res.status;
      throw err;
    }
    var j = await res.json();
    var content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!content) throw new Error('빈 응답');
    return content;
  }

  async function testKey() {
    var resEl = $('#keyTestResult');
    var input = $('#apiKeyInput');
    var typed = input ? (input.value || '').trim() : '';
    var key = typed || S.ai.key;
    if (!key) { if (resEl) resEl.textContent = '키를 입력하거나 저장하세요'; return; }
    if (resEl) resEl.textContent = '확인 중…';
    try {
      var out = await callOpenAI([
        { role: 'system', content: 'JSON만 출력한다.' },
        { role: 'user', content: '{"ok":true} 형식으로 답하라.' }
      ], { max_tokens: 30, key: key });
      if (resEl) resEl.textContent = '연결 성공 · ' + String(out).slice(0, 40);
    } catch (e) {
      if (resEl) resEl.textContent = '실패 · ' + (e.status ? 'HTTP ' + e.status : (e.message || '네트워크 오류'));
    }
  }

  /* ============================================================ 규칙 파서 */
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
    var m = t.match(/(\d{1,3})\s*(?:세|살)/);
    if (m) { var n = +m[1]; if (n >= 0 && n <= 120) return n; }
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
    { key: '흉통/가슴 답답함', re: /(가슴.{0,8}(아프|아파|아픈|답답|조이|짓누|뻐근|통증|쥐어|압박|먹먹)|흉통|가슴\s*통증)/ },
    { key: '숨가쁨/호흡곤란', re: /(숨.{0,5}(차|가빠|가쁘|막히|안\s*쉬|못\s*쉬)|숨가쁨|호흡\s*곤란|숨쉬기\s*(힘|어려)|쌕쌕|천명)/ },
    { key: '의식 저하', re: /(의식\s*(저하|혼미|없|이\s*없)|정신\s*(이\s*)?(혼미|없|몽롱)|기절|쓰러|실신|반응\s*이?\s*없|깨우지)/ },
    { key: '출혈/외상', re: /(출혈|피가\s*(나|흘러|멈추지)|피를\s*흘|골절|찔렸|베였|넘어져|넘어짐|낙상|교통사고|외상|부딪)/ },
    { key: '발열', re: /(열이\s*(나|높|심)|고열|발열|체온이\s*높|오한)/ },
    { key: '어지럼/현훈', re: /(어지럽|어지러|현훈|빙빙\s*돌)/ },
    { key: '구토/복통', re: /(구토|토했|토하|메스꺼|복통|배가\s*(아프|아파)|배\s*아픔)/ },
    { key: '마비/사지약화', re: /(마비|힘이\s*(안|없|빠지)|한쪽이\s*(안|마비)|말이\s*(안\s*나|어눌)|입꼬리)/ },
    { key: '경련/발작', re: /(경련|발작|몸을\s*떨|떨고\s*있)/ },
    { key: '알레르기/아나필락시스', re: /(알레르기|아나필락시|두드러기|얼굴이?\s*붓|부어\s*올)/ },
    { key: '두통', re: /(두통|머리가\s*(아프|아파|깨질|지끈))/ },
    { key: '심계항진', re: /(심계항진|두근거|맥박이\s*빨|가슴이\s*뛰)/ }
  ];

  var NEG_RE = /(안\s*(?:아프|아파|아픈|쉬|나|됩|좋)|아프지\s*않|아픈\s*적\s*없|없(?:어|습니다|어요|음)|아니(?:요|에요|다|야)|아뇨|괜찮|전혀\s*(?:안|없)|못\s*(?:느끼|쉬))/;

  function clauseSplit(t) {
    return String(t).split(/[.?!,;]+|(?:는데|데\s+|지만|으나|면서|고\s+)/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function detectSymptoms(text) {
    var out = [];
    clauseSplit(text).forEach(function (cl) {
      var neg = NEG_RE.test(cl);
      SYMPTOMS.forEach(function (s) {
        if (s.re.test(cl)) {
          var name = s.key;
          var found = out.filter(function (x) { return x.name === name; })[0];
          if (!found) out.push({ name: name, status: neg ? 'absent' : 'present', evidence: text });
          else if (found.status === 'absent' && !neg) found.status = 'present';
        }
      });
    });
    return out;
  }

  function parseVitals(t) {
    var out = {};
    var m = t.match(/(\d{2,3})\s*(?:에|\/|에서|-|대)\s*(\d{2,3})/);
    if (m) {
      var sys = +m[1], dia = +m[2];
      if (sys >= 50 && sys <= 300 && dia >= 20 && dia <= 200) { out.sys = String(sys); out.dia = String(dia); }
    }
    if (out.sys === undefined) {
      var ms = t.match(/수축기\s*(?:가|이|는|은|압력)?\s*(\d{2,3})/);
      var md = t.match(/이완기\s*(?:가|이|는|은|압력)?\s*(\d{2,3})/);
      if (ms) { var v1 = +ms[1]; if (v1 >= 50 && v1 <= 300) out.sys = String(v1); }
      if (md) { var v2 = +md[1]; if (v2 >= 20 && v2 <= 200) out.dia = String(v2); }
    }
    var mp = t.match(/맥박\s*(?:이|가|은|는|수)?\s*(\d{2,3})/) || t.match(/(\d{2,3})\s*(?:회\s*\/?\s*분|bpm|비트)/i);
    if (mp) { var p = +mp[1]; if (p >= 20 && p <= 250) out.pulse = String(p); }
    var mr = t.match(/(?:호흡수|호흡)\s*(?:이|가|은|는)?\s*(\d{1,2})\s*(?:회|\/분)?/);
    if (mr) { var rr = +mr[1]; if (rr >= 4 && rr <= 80) out.rr = String(rr); }
    var mo = t.match(/(?:산소\s*포화도|산소포화도|SpO2|spo2|포화도)\s*(?:가|이|은|는)?\s*(\d{2,3})\s*%?/i);
    if (mo) {
      var o = +mo[1];
      var hasPct = /%/.test(mo[0]);
      if (o >= 40 && o <= 100 && (hasPct || o >= 70)) out.spo2 = String(o);
    }
    var mt = t.match(/(?:체온\s*(?:이|가|은|는)?\s*)?(\d{2}(?:\.\d)?)\s*(?:도|℃)/);
    if (mt) { var c = parseFloat(mt[1]); if (c >= 30 && c <= 43) out.temp = mt[1]; }
    var mg = t.match(/혈당\s*(?:이|가|은|는)?\s*(\d{2,3})/);
    if (mg) { var g = +mg[1]; if (g >= 10 && g <= 800) out.glucose = String(g); }
    var mpa = t.match(/(?:통증|NRS|아픈\s*정도)\s*(?:이|가|은|는)?\s*(\d{1,2})\s*(?:점|\/10)?/);
    if (mpa) { var pain = +mpa[1]; if (pain >= 0 && pain <= 10) out.pain = String(pain); }
    return out;
  }

  /* ==================================================== 화자 · 발언 종류
     [v2.11] 화자와 발언 종류를 각각 독립적으로 판별한다.
     - 단순 교대(번갈아 말하기) 추정은 쓰지 않는다. 종결어미·2인칭 호칭·지시/측정 표현·
       증상 1인칭 표현·직전 발화와의 문맥(대원 질문에 대한 짧은 답)을 함께 본다.
     - 어느 쪽인지 근거가 부족하면 '미상'(화자 미확인)으로 남긴다. 현장에서 1탭으로 교정한다. */
  var SECOND_PERSON_RE = /(아프세요|아프신가요|아프십니까|불편하세요|어떠세요|어떠신가요|계세요|계신가요|있으세요|있으신가요|되세요|시나요|셨나요|세요|십니까|나요|까요|시죠|하죠|거죠|맞죠)/;
  var READBACK_RE = /(말씀이시죠|말씀하시는\s*거죠|말씀하신\s*거죠|그렇죠|그쵸|맞죠|맞으시죠|이시죠|하시죠|거죠|라고\s*(하셨|말씀)|신고하신\s*거죠|그러시죠)/;
  var CREW_ACTION_RE = /(측정(해|하|할|좀)|확인(해|하|했|할|좀)|올려\s*주세요|주무세요|불러\s*주세요|불러주세요|말씀해\s*주세요|보여\s*주세요|따라\s*하세요|눈\s*떠\s*주세요|압박해\s*주세요|숨\s*(크게\s*)?들이)/;
  var CREW_VITAL_RE = /(혈압|맥박|산소포화도|SpO2|포화도|체온|호흡수|혈당|GCS|수축기|이완기)/i;
  var CREW_OBS_RE = /(의식\s*(이|은|는|가)?\s*(명료|정상|또렷|있|깨어)|의식\s*명료|명료합니다|명료하(다|고|시)|AVPU\s*[AVPU]|A\s*반응|V\s*반응|P\s*반응|U\s*반응|부르면|눈을\s*(떴|뜨)|자극에\s*(반응|움찔)|혼미|기면|몽롱|반응이\s*(느리|둔))/;
  var PATIENT_MARK_RE = /(제가|저는|나는|내가|아까부터|전부터|숨이|가슴이|머리가|배가|허리가|어지럽|몽롱|아파요|아프고|아파서|차요|가빠요|가쁘|떨려요|메스꺼|토했|열이|기침|어눌|저리|붓|소변|설사|잠이\s*안|먹었|마셨)/;
  var SELF_REPORT_RE = /(제가|저는|나는|내가|정신이|어지럽|숨이|가슴이|머리가|배가|허리가)/;
  var ANSWER_HEAD_RE = /^(네|예|응|아니요|아뇨|아니|아니에요|아닙니다|없어요|있어요|맞아요|맞습니다|괜찮아요|몰라요|모르겠어요|글쎄요)(?=[\s,.!?]|$)/;

  function classifyType(t) {
    if (READBACK_RE.test(t)) return '복창';
    if (/(아니라|아니에요|아닙니다|잘못\s*(말|알)|정정|다시\s*말|말씀하신\s*게\s*아니)/.test(t) && /\d/.test(t)) return '정정';
    if (countQuestions(t) > 0) return '질문';
    if (ANSWER_HEAD_RE.test(t) || /(없어요|있어요|맞아요|아니에요|괜찮아요|모르겠어요)$/.test(t)) return '답변';
    return '진술';
  }

  /* 화자 판정 — 근거 점수를 남겨 화면·로그에 이유를 보여 줄 수 있게 한다 */
  function classifySpeaker(text, type, ctx) {
    var t = String(text || '');
    var last = (ctx && ctx.last) || null;
    var crew = 0, pat = 0, why = [];
    var second = SECOND_PERSON_RE.test(t);

    if (type === '복창') { crew += 4; why.push('복창 표현'); }
    if (type === '질문') {
      if (second) { crew += 4; why.push('환자에게 묻는 질문형'); }
      else { crew += 1; why.push('질문'); }
    }
    if (CREW_ACTION_RE.test(t)) { crew += 3; why.push('지시·측정 표현'); }
    if (CREW_VITAL_RE.test(t) && /(확인|측정|입니다|이에요|나왔|입니다)/.test(t)) { crew += 3; why.push('활력징후 보고'); }
    if (CREW_OBS_RE.test(t) && !SELF_REPORT_RE.test(t)) { crew += 3; why.push('의식 관찰·평가'); }

    if (!second && PATIENT_MARK_RE.test(t)) { pat += 2; why.push('증상·1인칭 표현'); }
    if (type === '답변') { pat += 2; why.push('답변'); }
    if (type === '정정') { pat += 1; }

    if (ANSWER_HEAD_RE.test(t)) {
      if (last && last.speaker === '대원' && (last.type === '질문' || last.type === '복창')) { pat += 2; why.push('직전 대원 질문에 대한 짧은 답'); }
      else if (last && last.speaker === '환자') { crew += 2; why.push('직전 환자 발화 뒤 짧은 호응'); }
    }

    var speaker;
    if (crew >= 2 && pat >= 2) speaker = '미상';
    else if (crew > pat) speaker = '대원';
    else if (pat > crew) speaker = '환자';
    else speaker = (type === '질문' || type === '복창') ? '대원' : '미상';
    if (speaker === '미상' && (crew || pat)) why.push('대원·환자 근거가 함께 있음');
    if (speaker === '미상' && !crew && !pat) why.push('화자 단서 없음');
    return { speaker: speaker, crew: crew, patient: pat, why: why };
  }

  function inferSpeaker(text, type, ctx) {
    return classifySpeaker(text, type, ctx).speaker;
  }

  function parseSex(t) {
    if (/(여자|여성|여환|할머니|아주머니|여아)/.test(t)) return '여';
    if (/(남자|남성|남환|할아버지|아저씨|남아)/.test(t)) return '남';
    return null;
  }

  function countQuestions(t) {
    var n = (t.match(/\?/g) || []).length;
    if (!n && /(나요|까요|세요|십니까|시나요|있으세요|아프세요|어떠세요)/.test(t)) n = 1;
    return n;
  }

  /* ==================================================== 의식(AVPU) 3단계
     [v2.11] 환자 발화만으로 AVPU 값을 확정하지 않는다.
     - 대화 가능 추정(alert) · 대원 확인(confirmed A) · 재평가 필요(reassess)를 나눠 기록하고,
       카드의 avpu(확정값)에는 대원이 확인한 값만 넣는다. Pre-KTAS·보고 초안은 avpu만 본다. */
  var CONS_CONFIRM_RE = /(의식\s*(이|은|는|가)?\s*(명료|정상|또렷|깨어)|의식\s*명료|명료합니다|명료하(다|고|시)|AVPU\s*(A|에이)|A\s*반응|GCS\s*15)/;
  var CONS_OBS_RE = /(부르면.{0,20}(눈|반응|대답).{0,16}(떴|뜨|감|잠|없|느리|둔|못|안\s*하)|눈을\s*(떴|뜨).{0,12}(다시|감|잠)|눈이\s*감기|자극에\s*(반응|움찔)|혼미|기면|몽롱|반응이\s*(느리|둔|없)|불러도.{0,12}(대답|반응).{0,10}없|의식이\s*(떨어|저하|나빠)|GCS\s*(?:[3-9]|1[0-3])\b)/;

  var CONS_INSTRUCTION_RE = /(확인해\s*주세요|확인해\s*보세요|확인하세요|측정해\s*주세요|보세요|주세요)/;

  function assessConsciousness(t, speaker, type, ctx) {
    if (type === '질문' || type === '복창') return null;
    /* ‘부르면 눈을 뜨는지 확인해 주세요’, ‘의식 명료한지 확인해 주세요’ 같은 지시는 관찰도 확인도 아니다 */
    if (CONS_INSTRUCTION_RE.test(t) && !/(혼미|기면|몽롱|떴다가|떴었|감겼|자극에)/.test(t)) return null;
    if (CONS_OBS_RE.test(t)) return { state: 'reassess', evidence: t };
    if (CONS_CONFIRM_RE.test(t) && speaker !== '환자') return { state: 'confirmed', evidence: t };
    if (speaker !== '환자') return null;
    if (type === '진술' && norm(t).length >= 4) return { state: 'alert', evidence: t };
    if (type === '답변' && norm(t).length >= 2 && ctx && ctx.last && ctx.last.speaker === '대원') return { state: 'alert', evidence: t };
    return null;
  }

  function parseConsciousness(t, speaker) {
    var out = {};
    var mg = t.match(/GCS\s*(?:가|는|이)?\s*(\d{1,2})/i);
    if (mg) { var g = +mg[1]; if (g >= 3 && g <= 15) out.gcs = String(g); }
    /* AVPU 값은 대원이 확인한 발화에서만 숫자로 확정한다. 환자의 자기 표현은 재평가 신호로 쓴다. */
    if (speaker !== '환자') {
      if (/(무의식|의식\s*없|반응\s*없|깨우지\s*못|U\s*반응|AVPU\s*U)/.test(t)) out.avpu = 'U';
      else if (/(의식\s*(저하|혼미|변화)|혼미|몽롱|V\s*반응|P\s*반응|AVPU\s*[VP])/.test(t)) out.avpu = 'V';
    }
    return out;
  }

  function detectCorrections(text, card) {
    var out = [];
    var m = text.match(/(\d{1,3})\s*(?:세|살)\s*(?:가|는|이)?\s*아니라\s*(\d{1,3})\s*(?:세|살)/);
    if (m) out.push({ field: 'age', from: m[1], to: m[2], evidence: text });
    if (!m) {
      var m2 = text.match(/(?:나이|연령).{0,12}(?:잘못|틀렸|다시|정정).{0,20}?(\d{1,3})\s*(?:세|살)/);
      if (m2 && card.age && String(card.age) !== m2[1]) out.push({ field: 'age', from: String(card.age), to: m2[1], evidence: text });
    }
    var fields = [
      { f: 'sys', re: /(?:수축기|혈압)(?:\s*(?:이|가))?\s*(\d{2,3})\s*(?:가|이)?\s*아니라\s*(\d{2,3})/ },
      { f: 'spo2', re: /(?:산소포화도|SpO2|포화도)(?:\s*(?:이|가))?\s*(\d{2,3})\s*(?:가|이)?\s*아니라\s*(\d{2,3})/i },
      { f: 'pulse', re: /맥박(?:\s*(?:이|가))?\s*(\d{2,3})\s*(?:가|이)?\s*아니라\s*(\d{2,3})/ }
    ];
    fields.forEach(function (x) {
      var mm = text.match(x.re);
      if (mm) out.push({ field: x.f, from: mm[1], to: mm[2], evidence: text });
    });
    return out;
  }

  function lastLogEntry() {
    /* [v2.13] ‘임시 인식’(미확정) 줄은 문맥으로 쓰지 않는다 — 잘린 문장이 다음 판정을 흔들지 않게 */
    for (var i = S.logs.length - 1; i >= 0; i--) if (S.logs[i] && S.logs[i].speaker !== '시스템' && !S.logs[i].tentative) return S.logs[i];
    return null;
  }

  function ruleAnalyze(text, card, ctx) {
    var t = String(text).replace(/\s+/g, ' ').trim();
    var context = ctx || { last: lastLogEntry() };
    var type = classifyType(t);
    var spk = classifySpeaker(t, type, context);
    var speaker = spk.speaker;
    var res = {
      source: 'rules', speaker: speaker, speakerWhy: spk.why, type: type,
      updates: [], corrections: detectCorrections(t, card), recheck: [],
      hints: [], missing: [], chief: null, conscious: assessConsciousness(t, speaker, type, context)
    };

    /* 질문만으로는 카드 값을 바꾸지 않는다. 질문에 나온 증상을 기억해 둔다. */
    if (type === '질문') {
      var qs = detectSymptoms(t).map(function (s) { return s.name; });
      if (qs.length) S.pendingQuestions = { symptoms: qs, text: t, speaker: speaker, ts: Date.now() };
      return res;
    }

    /* 복창 + 긍정: 중복 입력 방지, 복창에만 있던 값은 보완 */
    if (S.lastReadback && /^(네|예|응|맞아요|맞습니다|그래요)/.test(t)) {
      var rb = S.lastReadback;
      S.lastReadback = null;
      if (rb.updates && rb.updates.length) res.updates = res.updates.concat(rb.updates);
      return res;
    }

    /* 복수 질문에 대한 단일 부정 응답 → 재확인. 단, 부정 뒤에 다른 증상 진술이 이어지면 문장별로 처리한다. */
    var bareNegative = /^(아니|아뇨|아니요|아니에요|없어요|괜찮아요)[\s.!?]*$/.test(t);
    if (type === '답변' && S.pendingQuestions && bareNegative) {
      var pq = S.pendingQuestions;
      S.pendingQuestions = null;
      if (pq.symptoms.length >= 2) {
        res.recheck.push({ reason: '복수 질문(' + pq.symptoms.join(', ') + ')에 한 번에 “아니요”라고 답해 어느 증상이 없는지 모호합니다.', evidence: t + ' (질문: ' + pq.text + ')' });
        return res;
      }
      if (pq.symptoms.length === 1) {
        res.updates.push({ field: 'symptom_absent', value: pq.symptoms[0], evidence: t + ' (질문: ' + pq.text + ')' });
      }
      return res;
    }
    if (type !== '답변') S.pendingQuestions = null;

    /* 일반 답변·진술: 증상/부정, 활력징후, 나이, 경과, 의식 */
    var age = parseAge(t);
    if (age !== null) {
      if (res.corrections.length && String(res.corrections[0].field) === 'age') { /* 정정이 우선 */ }
      else res.updates.push({ field: 'age', value: String(age), evidence: t });
    }
    var sex = parseSex(t);
    if (sex) res.updates.push({ field: 'sex', value: sex, evidence: t });
    var onset = parseOnset(t);
    if (onset) res.updates.push({ field: 'onset', value: onset, evidence: t });

    var syms = detectSymptoms(t);
    if (syms.length) S.pendingQuestions = null;
    syms.forEach(function (s) {
      res.updates.push({ field: s.status === 'absent' ? 'symptom_absent' : 'symptom_present', value: s.name, evidence: t });
    });

    var v = parseVitals(t);
    Object.keys(v).forEach(function (k) { res.updates.push({ field: k, value: v[k], evidence: t }); });
    var c = parseConsciousness(t, speaker);
    Object.keys(c).forEach(function (k) { res.updates.push({ field: k, value: c[k], evidence: t }); });

    if (/(아파\s*보|힘들어\s*보|상태가\s*나빠\s*보)/.test(t)) res.updates.push({ field: 'look', value: '아파보임', evidence: t });
    if (/(건강해\s*보|괜찮아\s*보)/.test(t)) res.updates.push({ field: 'look', value: '건강해보임', evidence: t });
    if (/(교통사고|추락|낙상|넘어짐|부딪|관통|둔상|화상|익수|감전)/.test(t)) res.updates.push({ field: 'mechanism', value: t.slice(0, 40), evidence: t });

    if (type === '복창') {
      S.lastReadback = { text: t, updates: res.updates.slice(), ts: Date.now() };
      /* 복창 자체는 카드에 반영하지 않는다(환자 확인 전). 의식 추정도 바꾸지 않는다. */
      var echo = { source: res.source, speaker: speaker, speakerWhy: spk.why, type: type, updates: [], corrections: [], recheck: [], hints: [], missing: [], conscious: null };
      return echo;
    }
    return res;
  }

  /* ============================================================ OpenAI 분석 */
  function cardForAI() {
    var c = S.card;
    return {
      age: c.age, sex: c.sex, chief: c.chief, onset: c.onset,
      symptoms: c.symptoms.map(function (s) { return s.name + '(' + (s.status === 'absent' ? '없음' : '있음') + ')'; }),
      vitals: { bp: (c.sys || '—') + '/' + (c.dia || '—'), pulse: c.pulse, rr: c.rr, spo2: c.spo2, temp: c.temp, glucose: c.glucose, pain: c.pain },
      consciousness: { avpu: c.avpu, gcs: c.gcs },
      transport: c.transport, memo: c.memo
    };
  }

  function buildAiMessages(text) {
    var recent = S.logs.filter(function (l) { return !l.tentative; }).slice(-10).map(function (l) { return '[' + l.speaker + '/' + (l.type || '발화') + '] ' + l.text; }).join('\n');
    var system = [
      '너는 119 구급대의 문진 기록 보조다. 환자와 대원의 발화를 구분하고, 환자카드에 반영할 사실만 추출한다.',
      '규칙:',
      '1) 화자(speaker)와 발언 종류(type)는 서로 독립적으로 판단한다. 질문형·복창·지시·측정 보고는 대원, 대답·증상 진술은 환자다.',
      '2) 번갈아 말한다는 이유만으로 화자를 바꾸지 말고, 종결어미·호칭·내용으로 판단한다. 환자가 연속으로 말해도 계속 환자다.',
      '3) 대원과 환자 어느 쪽인지 근거가 부족하면 speaker를 "미상"으로 둔다(억지로 정하지 않는다).',
      '4) type은 질문/답변/복창/정정/진술/기타 중 하나다.',
      '5) 질문만으로는 어떤 값도 확정하지 않는다.',
      '6) 부정 응답("아니요", "안 아파요", "없어요")은 해당 증상을 status "absent"로 기록한다.',
      '7) 복창에 대한 긍정은 이미 있는 값을 중복 입력하지 않는다.',
      '8) "63세가 아니라 64세" 같은 정정은 corrections에 from/to로 기록한다.',
      '9) 한 발화에 여러 질문이 있고 답이 모호하면 recheck에 이유를 적는다.',
      '10) 각 값에는 근거가 된 발화 원문(evidence)을 그대로 붙인다.',
      '11) 발화·측정값에 없는 내용은 추측하지 않는다. 불확실하면 confidence를 낮춘다.',
      '12) 의식(AVPU)은 대원이 "의식 명료합니다", "AVPU A" 처럼 확인한 발화에서만 updates에 avpu를 넣는다. 환자가 말을 잘한다는 것만으로 avpu를 넣지 말고 consciousness_dialog.state를 alert로 둔다.',
      '13) "부르면 잠깐 눈을 떴다가 다시 잠든다", "자극에 반응", "혼미·기면" 같은 의식 저하 관찰은 consciousness_dialog.state를 reassess로 둔다.',
      '14) Pre-KTAS 등급을 직접 정하지 말고, 확인된 소견만 findings와 criteria_hints에 구조화한다.',
      '반드시 아래 JSON 스키마만 출력한다.',
      '{"speaker":"환자|대원|미상","type":"질문|답변|복창|정정|진술|기타","updates":[{"field":"age|sex|onset|chief|symptom_present|symptom_absent|sys|dia|pulse|rr|spo2|temp|glucose|pain|avpu|gcs|look|mechanism|transport|memo","value":"문자열","evidence":"원문","confidence":0.0}],"corrections":[{"field":"age|sys|dia|pulse|spo2|temp","from":"문자열","to":"문자열","evidence":"원문"}],"recheck":[{"reason":"문자열","evidence":"원문"}],"consciousness_dialog":{"state":"none|alert|reassess|confirmed","evidence":"원문"},"findings":{"respiratory":"정상|경증|중등도|중증|무호흡|미확인","circulation":"정상|혈역학적장애|쇼크|미확인","consciousness":"명료|의식변화|무의식|미확인","seizure":null,"pain_score":null,"pain_severity":"경증|중등도|중증|미확인","fever":null,"look_ill":null,"injury":"","onset":"","other":[]},"criteria_hints":["공식 4단계 판단기준 문구"],"missing_for_triage":["문자열"]}'
    ].join('\n');
    var user = '현재 환자카드:\n' + JSON.stringify(cardForAI()) +
      '\n\n최근 대화:\n' + (recent || '(없음)') +
      '\n\n새 발화:\n' + text;
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
  }

  function parseAiJson(content) {
    var s = String(content || '').trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    var a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    return JSON.parse(s);
  }

  function normalizeAi(obj) {
    var res = {
      source: 'openai',
      speaker: ['환자', '대원', '미상'].indexOf(obj.speaker) >= 0 ? obj.speaker : '미상',
      type: ['질문', '답변', '복창', '정정', '진술', '기타'].indexOf(obj.type) >= 0 ? obj.type : '진술',
      updates: [], corrections: [], recheck: [], hints: [], missing: [], conscious: null
    };
    if (Array.isArray(obj.updates)) {
      obj.updates.forEach(function (u) {
        if (!u || !u.field) return;
        res.updates.push({ field: String(u.field), value: String(u.value == null ? '' : u.value), evidence: String(u.evidence || ''), confidence: u.confidence });
      });
    } else if (obj.updates && typeof obj.updates === 'object') {
      Object.keys(obj.updates).forEach(function (k) {
        var v = obj.updates[k];
        res.updates.push({ field: k, value: String(v == null ? '' : (v.value != null ? v.value : v)), evidence: String((v && v.evidence) || '') });
      });
    }
    if (Array.isArray(obj.corrections)) {
      obj.corrections.forEach(function (c) {
        if (!c || !c.field) return;
        res.corrections.push({ field: String(c.field), from: String(c.from == null ? '' : c.from), to: String(c.to == null ? '' : c.to), evidence: String(c.evidence || '') });
      });
    }
    if (Array.isArray(obj.recheck)) {
      obj.recheck.forEach(function (r) {
        if (typeof r === 'string') res.recheck.push({ reason: r, evidence: '' });
        else if (r && r.reason) res.recheck.push({ reason: String(r.reason), evidence: String(r.evidence || '') });
      });
    }
    if (Array.isArray(obj.criteria_hints)) res.hints = obj.criteria_hints.map(String).slice(0, 6);
    if (Array.isArray(obj.missing_for_triage)) res.missing = obj.missing_for_triage.map(String).slice(0, 8);
    if (obj.findings && typeof obj.findings === 'object') {
      var f = obj.findings;
      if (f.pain_score != null && num(f.pain_score) !== null) res.updates.push({ field: 'pain', value: String(f.pain_score), evidence: 'AI 소견' });
    }
    if (obj.consciousness_dialog && typeof obj.consciousness_dialog === 'object') {
      var cd = obj.consciousness_dialog;
      var st = ['alert', 'reassess', 'confirmed'].indexOf(cd.state) >= 0 ? cd.state : 'none';
      if (st !== 'none') res.conscious = { state: st, evidence: String(cd.evidence || '') };
    }
    /* AI가 화자를 비웠으면 문장으로만 보조 판단한다. 단 '미상'으로 준 것은 그대로 둔다. */
    if (!obj.speaker && res.type !== '기타') res.speaker = inferSpeaker('', res.type);
    return res;
  }

  async function analyzeText(text) {
    if (!S.ai.key) {
      /* 규칙 모드도 정상 동작이다. 처리 중에는 '기본 규칙 모드로 기록 중'으로 잠깐 보여 준다. */
      S.ai.busy = true;
      updateAiUi();
      renderSessionStates();
      var out;
      try {
        out = ruleAnalyze(text, S.card);
      } finally {
        setTimeout(function () {
          S.ai.busy = false;
          updateAiUi();
          renderSessionStates();
        }, 400);
      }
      return out;
    }
    S.ai.busy = true;
    updateAiUi();
    try {
      var content = await callOpenAI(buildAiMessages(text), { max_tokens: 900 });
      var obj = parseAiJson(content);
      var out = normalizeAi(obj);
      S.ai.state = 'ok';
      S.ai.error = '';
      /* 정정은 규칙으로도 한 번 더 확인해 누락을 줄인다. */
      detectCorrections(text, S.card).forEach(function (c) {
        var dup = out.corrections.some(function (x) { return x.field === c.field && String(x.to) === String(c.to); });
        if (!dup) out.corrections.push(c);
      });
      return out;
    } catch (e) {
      S.ai.state = 'error';
      S.ai.error = e && e.message ? e.message : String(e);
      var r = ruleAnalyze(text, S.card);
      r.note = 'OpenAI 오류로 규칙 모드 폴백';
      return r;
    } finally {
      S.ai.busy = false;
      updateAiUi();
    }
  }

  /* ============================================================ 카드 반영 */
  var FIELD_LABEL = {
    age: '나이', sex: '성별', chief: '주증상', onset: '발병 경과',
    sys: '수축기 혈압', dia: '이완기 혈압', pulse: '맥박', rr: '호흡수', spo2: '산소포화도',
    temp: '체온', glucose: '혈당', pain: '통증', avpu: '의식(AVPU)', gcs: 'GCS',
    transport: '이송', memo: '특이사항', speaker: '화자'
  };
  var NUM_RANGE = {
    age: [0, 120], sys: [50, 300], dia: [20, 200], pulse: [20, 250], rr: [4, 80],
    spo2: [40, 100], temp: [30, 43], glucose: [10, 800], pain: [0, 10], gcs: [3, 15]
  };
  var ALLOWED = { age: 1, sex: 1, chief: 1, onset: 1, sys: 1, dia: 1, pulse: 1, rr: 1, spo2: 1, temp: 1, glucose: 1, pain: 1, avpu: 1, gcs: 1, look: 1, mechanism: 1, transport: 1, memo: 1 };

  function validValue(field, value) {
    if (!ALLOWED[field]) return false;
    if (field === 'sex') return value === '남' || value === '여';
    if (field === 'avpu') return ['A', 'V', 'P', 'U'].indexOf(value) >= 0;
    if (NUM_RANGE[field]) {
      var n = num(value);
      if (n === null) return false;
      return n >= NUM_RANGE[field][0] && n <= NUM_RANGE[field][1];
    }
    return String(value).length <= 120;
  }

  function addHistory(field, from, to, evidence, source) {
    if (String(from) === String(to)) return;
    S.history.push({
      id: uid(), ts: Date.now(), field: field, label: FIELD_LABEL[field] || field,
      from: from == null ? '' : String(from), to: to == null ? '' : String(to),
      evidence: evidence || '', source: source || 'auto'
    });
    if (S.history.length > 120) S.history.shift();
  }

  function setField(field, value, opts) {
    opts = opts || {};
    if (!validValue(field, value)) return false;
    var c = S.card;
    var before = c[field] == null ? '' : c[field];
    if (String(before) === String(value)) {
      if (opts.evidence) c.evidence[field] = opts.evidence;
      return false;
    }
    c[field] = String(value);
    if (opts.evidence) c.evidence[field] = opts.evidence;
    addHistory(field, before, value, opts.evidence, opts.source || 'auto');
    return true;
  }

  function setSymptom(name, status, evidence) {
    var c = S.card;
    var found = null;
    for (var i = 0; i < c.symptoms.length; i++) if (c.symptoms[i].name === name) { found = c.symptoms[i]; break; }
    if (found) {
      if (found.status !== status) {
        addHistory('chief', found.status === 'absent' ? name + ' 없음' : name, status === 'absent' ? name + ' 없음' : name, evidence, 'auto');
        found.status = status;
      }
      if (evidence) found.evidence = evidence;
    } else {
      c.symptoms.push({ name: name, status: status, evidence: evidence || '' });
      addHistory('chief', '', status === 'absent' ? name + ' 없음' : name, evidence, 'auto');
    }
    if (!c.chief && status === 'present') c.chief = name;
    return true;
  }

  function applyConsciousness(c, text) {
    var card = S.card;
    var ts = Date.now();
    if (!c || !c.state) return false;
    if (c.state === 'confirmed') {
      setField('avpu', 'A', { evidence: c.evidence || text, source: 'auto' });
      card.avpuBy = '대원 확인';
      card.avpuEvidence = c.evidence || text;
      card.avpuStale = false;
      card.conversation = { state: '', evidence: '', ts: ts };
      S.recheck = S.recheck.filter(function (r) { return !/^의식 재평가 필요/.test(r.reason); });
      return true;
    }
    if (c.state === 'reassess') {
      card.conversation = { state: 'reassess', evidence: c.evidence || text, ts: ts };
      if (card.avpu === 'A') card.avpuStale = true;
      var reason = '의식 재평가 필요 — 관찰: “' + String(c.evidence || text).slice(0, 60) + '”';
      if (!S.recheck.some(function (r) { return r.reason === reason; })) {
        S.recheck.push({ id: uid(), reason: reason, evidence: c.evidence || text, ts: ts });
      }
      return true;
    }
    if (c.state === 'alert') {
      if (card.avpu) return false;                                   /* 확정값을 추정으로 덮지 않는다 */
      if (card.conversation && card.conversation.state === 'reassess') return false;
      card.conversation = { state: 'alert', evidence: c.evidence || text, ts: ts };
      return true;
    }
    return false;
  }

  function applyAnalysis(res, text) {
    /* 실제로 바뀐 필드 목록을 돌려준다. 호출부는 truthy 여부와 강조 표시에 함께 쓴다. */
    var touched = [];
    function mark(k) { if (k && touched.indexOf(k) < 0) touched.push(k); }
    res.corrections.forEach(function (x) {
      if (!ALLOWED[x.field] || !validValue(x.field, x.to)) return;
      var before = S.card[x.field];
      if (setField(x.field, x.to, { evidence: x.evidence || text, source: 'correction' })) mark(x.field);
      if (String(before) !== String(x.to) && String(x.from) && x.field === 'age') {
        /* setField가 이미 이력을 남겼지만, 정정임을 명시하기 위해 마지막 항목을 보정 */
        var last = S.history[S.history.length - 1];
        if (last && last.field === x.field) last.source = 'correction';
      }
    });
    var correctedFields = {};
    res.corrections.forEach(function (x) { correctedFields[x.field] = 1; });
    res.updates.forEach(function (u) {
      if (correctedFields[u.field]) return;   /* 정정이 우선 */
      if (u.field === 'symptom_present') { if (setSymptom(u.value, 'present', u.evidence || text)) mark('chief'); return; }
      if (u.field === 'symptom_absent') { if (setSymptom(u.value, 'absent', u.evidence || text)) mark('chief'); return; }
      if (u.field === 'chief') { if (u.value && setField('chief', u.value, { evidence: u.evidence || text })) mark('chief'); return; }
      if (u.field === 'look' || u.field === 'mechanism') {
        if (!S.card.evidence[u.field]) S.card.evidence[u.field] = u.evidence || text;
        mark(u.field);
        return;
      }
      if (setField(u.field, u.value, { evidence: u.evidence || text })) mark(u.field);
    });
    res.recheck.forEach(function (r) {
      if (!r || !r.reason) return;
      var dup = S.recheck.some(function (x) { return x.reason === r.reason; });
      if (!dup) S.recheck.push({ id: uid(), reason: r.reason, evidence: r.evidence || text, ts: Date.now() });
    });
    if (res.conscious) {
      var convBefore = S.card.conversation ? S.card.conversation.state : '';
      applyConsciousness(res.conscious, text);
      if (S.card.conversation && S.card.conversation.state !== convBefore) mark('avpu');
      if (res.conscious.state === 'confirmed') mark('avpu');
    }
    if (res.hints && res.hints.length) {
      S.aiHints = res.hints.slice();
    }
    if (touched.length) {
      S.card.updatedAt = Date.now();
      S.cardUpdated = S.card.updatedAt;
    }
    return touched;
  }

  /* ============================================================ Pre-KTAS */
  function loadData() {
    return fetch('pre-ktas-data.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      S.data = d;
      updateDataStatus();
      refreshTriage();
      return d;
    }).catch(function (e) {
      S.data = null;
      updateDataStatus(e);
      return null;
    });
  }

  function updateDataStatus(err) {
    var el = $('#dataStatus');
    if (!el) return;
    if (S.data && S.data.counts) {
      el.innerHTML = '로드 완료 · <b>성인 ' + S.data.counts.adult.toLocaleString() + '건 · 소아 ' + S.data.counts.pediatric.toLocaleString() + '건</b> (' + S.data.counts.total.toLocaleString() + '개 코드 행)<br><span class="hint">출처: ' + esc(S.data.source) + ' · 시행 ' + esc(S.data.effective) + '</span>';
    } else if (err) {
      el.textContent = '기준표 로드 실패 (' + (err.message || err) + ') — 분류 보류로 동작합니다.';
    } else {
      el.textContent = '불러오는 중…';
    }
  }

  function ageGroupOf(age) { return age !== null && age < 15 ? 'pediatric' : 'adult'; }
  function rowsFor(group) { return (S.data && S.data[group]) || []; }

  function findRow(group, opt) {
    var rows = rowsFor(group);
    var s2 = opt.s2code, s3 = opt.s3, label = norm(opt.label);
    var best = null;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (s2 && r.s2code !== s2) continue;
      if (s3 && norm(r.s3) !== norm(s3)) continue;
      if (label && norm(r.s4).indexOf(label) !== 0) continue;
      if (!best || r.level < best.level) best = r;
    }
    return best;
  }

  function findAnyRow(group, label) {
    var rows = rowsFor(group), l = norm(label), best = null;
    for (var i = 0; i < rows.length; i++) {
      if (norm(rows[i].s4).indexOf(l) === 0) { if (!best || rows[i].level < best.level) best = rows[i]; }
    }
    return best;
  }

  var CATEGORY_MAP = [
    { re: /(흉통|가슴.{0,6}(아프|답답|조이|통증|압박)|심계항진|두근거|실신)/, s2: 'I' },
    { re: /(숨.{0,4}(차|가빠|가쁘|막히)|호흡곤란|기침|객혈|천명|알레르기)/, s2: 'H' },
    { re: /(두통|어지럽|현훈|의식|마비|한쪽|말이|발작|경련|착란|두부|기억)/, s2: 'C' },
    { re: /(복통|배가.{0,4}(아프|아파)|구토|토하|설사|혈변|토혈|황달|변비)/, s2: 'J' },
    { re: /(교통사고|다발성|흉부외상|복부외상|몸통)/, s2: 'N' },
    { re: /(골절|사지|팔|다리|관절|허리|목.{0,3}등|절단|손상)/, s2: 'M' },
    { re: /(중독|과다복용|음독|약을.{0,6}먹|물질)/, s2: 'A' },
    { re: /(자살|불안|환각|망상|폭력|우울)/, s2: 'B' },
    { re: /(임신|질출혈|출산|산모)/, s2: 'K' },
    { re: /(옆구리|혈뇨|배뇨|소변|고환|음경)/, s2: 'L' },
    { re: /(눈|시력|복시)/, s2: 'D' },
    { re: /(코피|코막힘|코의)/, s2: 'E' },
    { re: /(귀|청력|이명)/, s2: 'F' },
    { re: /(목.{0,3}(아프|붓|통증)|인후|치아|연하)/, s2: 'G' },
    { re: /(화상|익수|감전|저체온|열손상|환경)/, s2: 'O' },
    { re: /(발진|두드러기|피부|농양|상처)/, s2: 'P' },
    { re: /(발열|열이|고열|오한|전신쇠약)/, s2: 'Q' }
  ];

  function chooseCategory(card) {
    var texts = [card.chief || ''].concat((card.symptoms || []).filter(function (s) { return s.status !== 'absent'; }).map(function (s) { return s.name; }));
    var joined = texts.join(' ');
    /* 주증상 우선 */
    for (var pass = 0; pass < 2; pass++) {
      var src = pass === 0 ? (card.chief || '') : joined;
      if (!src) continue;
      for (var i = 0; i < CATEGORY_MAP.length; i++) {
        if (CATEGORY_MAP[i].re.test(src)) return CATEGORY_MAP[i].s2;
      }
    }
    return null;
  }

  var SUB_MAP = [
    { s2: 'H', re: /(숨|호흡|기침|천명|객혈)/, s3: '숨참' },
    { s2: 'I', re: /(흉통|가슴|심계|두근)/, s3: '흉통(심장성)' },
    { s2: 'C', re: /(두통|머리)/, s3: '두통' },
    { s2: 'C', re: /(어지|현훈)/, s3: '현훈' },
    { s2: 'C', re: /(마비|한쪽|말이|뇌졸중)/, s3: '사지약화/뇌졸중증상' },
    { s2: 'C', re: /(의식|혼미|착란)/, s3: '의식수준의변화' },
    { s2: 'C', re: /(발작|경련)/, s3: '발작' },
    { s2: 'J', re: /(복통|배.{0,4}아프)/, s3: '복통' },
    { s2: 'J', re: /(구토|메스꺼)/, s3: '구토/구역' },
    { s2: 'J', re: /(설사)/, s3: '설사' },
    { s2: 'N', re: /(교통사고|다발성)/, s3: '다발성손상-둔상' },
    { s2: 'M', re: /(골절|팔|다리|사지|관절)/, s3: '상지손상' }
  ];

  function chooseSubcategory(group, s2code, card) {
    var rows = rowsFor(group).filter(function (r) { return r.s2code === s2code; });
    if (!rows.length) return '';
    var texts = [card.chief || ''].concat(card.symptoms.filter(function (s) { return s.status !== 'absent'; }).map(function (s) { return s.name; })).join(' ');
    for (var mi = 0; mi < SUB_MAP.length; mi++) {
      var m = SUB_MAP[mi];
      if (m.s2 !== s2code || !m.re.test(texts)) continue;
      var hit = rows.filter(function (r) { return norm(r.s3) === norm(m.s3); })[0];
      if (hit) return hit.s3;
    }
    var score = {};
    rows.forEach(function (r) {
      var lab = r.s3;
      if (!score[lab]) score[lab] = { n: 0, hit: 0, has1: false, has2: false };
      score[lab].n++;
      if (r.level === 1) score[lab].has1 = true;
      if (r.level === 2) score[lab].has2 = true;
      var words = lab.split(/[\/,()]/).filter(function (w) { return w.length >= 2; });
      words.forEach(function (w) { if (texts.indexOf(w) >= 0) score[lab].hit += 2; });
      if (texts.indexOf(lab) >= 0) score[lab].hit += 5;
    });
    var best = '', bestScore = -1;
    Object.keys(score).forEach(function (lab) {
      var v = score[lab];
      var sc = v.hit * 10 + (v.has1 ? 2 : 0) + (v.has2 ? 1 : 0);
      if (sc > bestScore) { bestScore = sc; best = lab; }
    });
    return best;
  }

  function presentSyms(card) {
    return (card.symptoms || []).filter(function (s) { return s.status !== 'absent'; }).map(function (s) { return s.name; });
  }
  function hasSym(card, re) { return presentSyms(card).some(function (n) { return re.test(n); }); }

  function severeResp(c) {
    var spo2 = num(c.spo2), rr = num(c.rr);
    return (spo2 !== null && spo2 < 90) || (rr !== null && (rr >= 30 || rr <= 8)) || /말을\s*못|한\s*두\s*단어|청색증/.test(c.memo || '');
  }
  function moderateResp(c) {
    var spo2 = num(c.spo2), rr = num(c.rr);
    return (spo2 !== null && spo2 >= 90 && spo2 <= 93) || (rr !== null && rr >= 25 && rr < 30) || /숨이\s*많이|말하기\s*힘들/.test(c.memo || '');
  }
  function mildResp(c) {
    var spo2 = num(c.spo2), rr = num(c.rr);
    return (spo2 !== null && spo2 >= 94 && spo2 <= 95) || (rr !== null && rr >= 21 && rr < 25);
  }
  function shock(c) {
    var sys = num(c.sys), pulse = num(c.pulse);
    return (sys !== null && sys < 90) || (pulse !== null && pulse > 130 && sys !== null && sys < 100) || /쇼크|말초.*차갑|창백|식은땀/.test(c.memo || '');
  }
  function hemodynamic(c) {
    var sys = num(c.sys), pulse = num(c.pulse);
    return (sys !== null && sys >= 90 && sys <= 100) || (pulse !== null && (pulse > 120 || pulse < 50));
  }
  function unconscious(c) {
    var gcs = num(c.gcs);
    return c.avpu === 'U' || (gcs !== null && gcs <= 8);
  }
  function altered(c) {
    var gcs = num(c.gcs);
    return c.avpu === 'V' || c.avpu === 'P' || (gcs !== null && gcs >= 9 && gcs <= 13);
  }
  function hasPain(c, lo, hi) { var p = num(c.pain); return p !== null && p >= lo && p <= hi; }

  function firstImpression(c, group) {
    if (unconscious(c)) return { label: '의식소실(UGCS3-8)', why: '의식소실/무반응 · GCS ' + (c.gcs || '3–8') };
    if (/(심정지|무호흡|호흡정지|맥박.{0,3}없)/.test((c.memo || '') + ' ' + presentSyms(c).join(' '))) return { label: '심정지혹은자발순환회복상태', why: '심정지/무호흡' };
    if (shock(c)) return { label: '명백한쇼크', why: '쇼크 소견' };
    if (hasSym(c, /경련|발작/)) return { label: '발작중', why: '발작 중' };
    var sys = num(c.sys);
    if (hasSym(c, /외상|교통사고|낙상|추락/) && sys !== null && sys < 90) return { label: '중증외상환자및수축기혈압90미만', why: '중증외상 + 수축기 ' + sys };
    return null;
  }

  var CRITERIA = [
    { label: '중증호흡곤란', test: severeResp, why: 'SpO₂/RR 기준 중증 호흡곤란' },
    { label: '쇼크', test: shock, why: '쇼크 소견' },
    { label: '경련중', test: function (c) { return hasSym(c, /경련|발작/); }, why: '경련/발작 중' },
    { label: '의식변화(V/PGCS9-13)', test: altered, why: '의식 변화' },
    { label: '중등도호흡곤란', test: moderateResp, why: 'SpO₂ 90–93% 또는 RR 25–29' },
    { label: '혈역학적장애', test: hemodynamic, why: '혈압/맥박 이상' },
    { label: '급성통증(8-10)', test: function (c) { return hasPain(c, 8, 10); }, why: '통증 NRS 8–10' },
    { label: '경증호흡곤란', test: mildResp, why: '경증 호흡곤란' },
    { label: '급성통증(4-7)', test: function (c) { return hasPain(c, 4, 7); }, why: '통증 NRS 4–7' },
    { label: '비정상맥박수이지만혈역학적으로안정', test: function (c) { var p = num(c.pulse); return p !== null && (p > 100 || p < 60); }, why: '맥박 이상' },
    { label: '급성통증(<4)', test: function (c) { return hasPain(c, 0, 3); }, why: '통증 NRS 0–3' },
    { label: '열(아파보임)', test: function (c) { var t = num(c.temp); return t !== null && t >= 38 && /아파보임/.test(c.evidence.look || ''); }, why: '발열 + 아파 보임' },
    { label: '열(건강해보임)', test: function (c) { var t = num(c.temp); return t !== null && t >= 38; }, why: '발열' }
  ];

  function makeTriagePending(missing, extra) {
    return { status: 'pending', level: null, code: '', title: '분류 보류', path: [], basis: (extra ? [extra] : []), missing: missing, at: Date.now() };
  }

  function computeTriage(card) {
    if (!S.data) return makeTriagePending(['공식 Pre-KTAS 기준표 로드'], '기준표를 불러오지 못해 분류를 보류합니다.');
    var age = num(card.age);
    if (age === null) return makeTriagePending(['나이(성인/소아 구분)'], '나이가 확인되지 않아 별표1(성인)/별표2(소아)를 고를 수 없습니다.');
    var group = ageGroupOf(age);
    var syms = presentSyms(card);
    var chief = card.chief || syms[0] || '';

    if (!chief && !syms.length && !card.memo) return makeTriagePending(['주증상'], '주증상이 확인되지 않았습니다.');

    var fi = firstImpression(card, group);
    if (fi) {
      var fiRow = null, rows = rowsFor(group);
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].s2.indexOf('첫인상') >= 0 && norm(rows[i].s4).indexOf(norm(fi.label)) >= 0) { fiRow = rows[i]; break; }
      }
      if (fiRow) {
        return {
          status: 'matched', level: fiRow.level, code: fiRow.code, title: levelTitle(fiRow.level),
          path: [fiRow.s2, fiRow.s3, fiRow.s4],
          basis: [{ text: '첫인상 평가: ' + fi.why, row: fiRow }],
          missing: [], at: Date.now(), source: 'rules'
        };
      }
    }

    var s2 = chooseCategory(card);
    if (!s2) return makeTriagePending(['주증상 분류(대분류 확인)'], '주증상은 있으나 공식 대분류(심혈관·호흡기·신경계 등)를 정하지 못했습니다.');

    /* AI가 제시한 4단계 기준 문구를 우선 검토 */
    var hintHit = null;
    (S.aiHints || []).forEach(function (h) {
      if (hintHit) return;
      var r = findRow(group, { s2code: s2, label: h });
      if (!r) r = findAnyRow(group, h);
      if (r) hintHit = { row: r, why: 'AI 소견 “' + h + '”' };
    });
    if (hintHit) return triageFromRow(hintHit.row, hintHit.why, 'openai');

    var s3 = chooseSubcategory(group, s2, card);
    var basis = [];
    for (var j = 0; j < CRITERIA.length; j++) {
      var cr = CRITERIA[j];
      if (!cr.test(card)) continue;
      var row = findRow(group, { s2code: s2, s3: s3, label: cr.label });
      if (!row) row = findRow(group, { s2code: s2, label: cr.label });
      if (!row) row = findAnyRow(group, cr.label);
      if (row) {
        basis.push({ text: cr.why, row: row });
        if (row.s3 !== s3 && s3) basis.push({ text: '해당 소분류에 동일 기준이 없어 인접 기준 적용', row: row });
        return triageFromRow(row, basis, 'rules');
      }
    }

    /* 흉통은 급성 심장성 통증이면 2등급 기준이 별도로 있다 */
    if (/흉통|가슴/.test(chief)) {
      var cp = findRow(group, { s2code: s2, s3: s3, label: '심장성통증' });
      if (cp) return triageFromRow(cp, [{ text: '급성 흉통(심장성 통증) 소견', row: cp }], 'rules');
    }
    /* 뇌졸중 의심 + 24시간 이내 */
    if (/마비|한쪽|말이|뇌졸중/.test(chief) || hasSym(card, /마비|한쪽|말이/)) {
      var st = findRow(group, { s2code: s2, s3: s3, label: '발병시간24시간이내' });
      if (st) return triageFromRow(st, [{ text: '뇌졸중 의심 · 발병 24시간 이내', row: st }], 'rules');
    }

    var missing = [];
    if (num(card.spo2) === null) missing.push('산소포화도(SpO₂)');
    if (num(card.rr) === null) missing.push('호흡수');
    if (num(card.sys) === null) missing.push('혈압');
    if (!card.avpu && num(card.gcs) === null) missing.push('의식 수준(AVPU/GCS)');
    if (!missing.length) missing.push('호흡·의식·혈역학 중 판단 가능한 소견');
    return makeTriagePending(missing, '확인된 소견(' + chief + ')은 있으나, 공식 세부 판단기준을 적용할 활력징후·의식 정보가 부족합니다.');
  }

  function levelTitle(l) {
    l = Number(l);
    return ({ 1: '1등급 · 소생', 2: '2등급 · 긴급', 3: '3등급 · 응급', 4: '4등급 · 준응급', 5: '5등급 · 비응급' })[l] || (l + '등급');
  }

  function triageFromRow(row, why, source) {
    var basis = [];
    if (Array.isArray(why)) basis = why;
    else basis = [{ text: why || '공식 기준 일치', row: row }];
    return {
      status: 'matched', level: row.level, code: row.code, title: levelTitle(row.level),
      path: [row.s2, row.s3, row.s4], basis: basis, missing: [], at: Date.now(), source: source || 'rules', row: row
    };
  }

  function refreshTriage() {
    if (!S.data) { renderTriage(); return; }
    if (S.manualLevel) {
      S.triage = { status: 'manual', level: S.manualLevel, code: '', title: levelTitle(S.manualLevel), path: [], basis: [{ text: '대원이 직접 확정한 등급입니다.' }], missing: [], at: Date.now(), source: 'manual' };
    } else {
      S.triage = computeTriage(S.card);
    }
    renderTriage();
  }

  /* ============================================================ 렌더 */
  function symptomChipHtml(s, editable) {
    var absent = s.status === 'absent';
    return '<span class="chip ' + (absent ? 'absent' : 'present') + '" title="' + esc(s.evidence || '') + '">' +
      esc(s.name) + (absent ? ' 없음' : '') +
      (editable ? '<button type="button" data-sym="' + esc(s.name) + '" aria-label="삭제">×</button>' : '') + '</span>';
  }

  function renderSymptoms(sel, editable) {
    var box = $(sel);
    if (!box) return;
    var list = S.card.symptoms || [];
    if (!list.length) {
      box.innerHTML = '<span class="chip-empty">' + (sel === '#symptomChips' ? '발화에서 자동 추출됩니다' : '—') + '</span>';
      return;
    }
    box.innerHTML = list.map(function (s) { return symptomChipHtml(s, editable); }).join('');
  }

  function evHtml(field) {
    var ev = S.card.evidence[field];
    return ev ? '근거: “' + esc(ev).slice(0, 90) + '”' : '';
  }

  function renderTabletCard(changed) {
    var c = S.card;
    var map = { age: '#f-age', sex: '#f-sex', onset: '#f-onset', sys: '#f-sys', dia: '#f-dia', pulse: '#f-pulse', rr: '#f-rr', spo2: '#f-spo2', temp: '#f-temp', glucose: '#f-glucose', pain: '#f-pain', avpu: '#f-avpu', gcs: '#f-gcs', transport: '#f-transport', memo: '#f-memo' };
    Object.keys(map).forEach(function (k) {
      var el = $(map[k]);
      if (!el) return;
      if (document.activeElement === el) return;
      el.value = c[k] == null ? '' : c[k];
    });
    renderSymptoms('#symptomChips', true);
    renderConsciousNote();
    var chiefEv = $('#ev-chief');
    if (chiefEv) {
      var lastSym = (c.symptoms || []).filter(function (x) { return x.evidence; }).slice(-1)[0];
      chiefEv.textContent = lastSym ? '근거: “' + esc(lastSym.evidence).slice(0, 80) + '”' : '';
    }
    ['age', 'sex', 'onset', 'sys', 'dia', 'pulse', 'rr', 'spo2', 'temp', 'glucose', 'pain', 'avpu', 'gcs', 'transport', 'memo'].forEach(function (f) {
      var el = $('#ev-' + (f === 'sys' || f === 'dia' ? 'bp' : f));
      if (!el) return;
      if (f === 'sys' || f === 'dia') {
        el.textContent = (c.evidence.sys || c.evidence.dia) ? '근거: “' + esc(c.evidence.sys || c.evidence.dia).slice(0, 80) + '”' : '';
      } else {
        el.textContent = evHtml(f);
      }
    });
    renderRecheck();
    renderHistory();
    if (changed && changed.length) {
      changed.forEach(function (k) {
        var el = $(map[k]);
        if (!el) return;
        el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
      });
      if (changed.indexOf('chief') >= 0) {
        var ch = $('#symptomChips');
        if (ch) { ch.classList.remove('flash'); void ch.offsetWidth; ch.classList.add('flash'); }
      }
    }
    $('#cardUpdated').textContent = (S.cardUpdated) ? '마지막 수정 ' + fmtTime(S.cardUpdated) : '마지막 수정 —';
    renderNextQuestion();
  }

  /* 의식 표시 — 확정(대원 확인) / 추정(대화 가능) / 재평가 필요를 섞지 않는다 */
  function renderConsciousNote() {
    var c = S.card;
    var conv = c.conversation || { state: '' };
    var state = '', html = '아직 의식을 확인하지 않았습니다.';
    if (conv.state === 'reassess') {
      state = 'bad';
      html = '<b>재평가 필요</b> — “' + esc(String(conv.evidence || '').slice(0, 70)) + '”' +
        (c.avpu ? ' · 이전 확인(' + esc(c.avpu) + ')은 대원 재확인 전까지 그대로 둡니다.' : '');
    } else if (c.avpu) {
      state = 'ok';
      html = '<b>AVPU ' + esc(c.avpu) + ' · ' + esc(c.avpuBy || '대원 확인') + '</b>';
      if (c.avpuEvidence) html += ' — “' + esc(String(c.avpuEvidence).slice(0, 60)) + '”';
    } else if (conv.state === 'alert') {
      state = 'guess';
      html = '<b>대화 가능 · Alert 추정</b> (미확정 · 보고서·Pre-KTAS 미반영) — “' + esc(String(conv.evidence || '').slice(0, 60)) + '”';
    }
    ['#avpuNote', '#c-consciousNote'].forEach(function (sel) {
      var node = $(sel);
      if (!node) return;
      node.innerHTML = html;
      node.className = 'avpu-note' + (state ? ' ' + state : '');
    });
  }

  function renderRecheck() {
    var box = $('#recheckBox'), list = $('#recheckList');
    var cbox = $('#ctrlRecheckBox'), clist = $('#ctrlRecheckList');
    if (!S.recheck.length) {
      if (box) box.classList.add('hidden');
      if (cbox) cbox.classList.add('hidden');
      return;
    }
    if (box) box.classList.remove('hidden');
    if (cbox) cbox.classList.remove('hidden');
    var html = S.recheck.map(function (r) {
      return '<li>' + esc(r.reason) + '<button type="button" class="mini-x" data-recheck="' + r.id + '" aria-label="확인 완료">×</button>' + (r.evidence ? '<small>' + esc(r.evidence).slice(0, 90) + '</small>' : '') + '</li>';
    }).join('');
    if (list) list.innerHTML = html;
    if (clist) clist.innerHTML = html;
    renderNextQuestion();
  }

  function historyHtml() {
    if (!S.history.length) return '<li class="hint">아직 변경 이력이 없습니다.</li>';
    return S.history.slice(-20).reverse().map(function (h) {
      var badge = h.source === 'correction' ? '<b class="corr">정정</b>' : '';
      return '<li>' + badge + '<span class="h-label">' + esc(h.label) + '</span> ' +
        '<span class="h-from">' + esc(h.from || '—') + '</span> → <b>' + esc(h.to || '—') + '</b>' +
        '<small>' + fmtTime(h.ts) + (h.evidence ? ' · ' + esc(h.evidence).slice(0, 70) : '') + '</small></li>';
    }).join('');
  }

  function renderHistory() {
    var a = $('#historyList'), b = $('#ctrlHistoryList');
    var html = historyHtml();
    if (a) a.innerHTML = html;
    if (b) b.innerHTML = html;
    var ca = $('#histCount'), cb = $('#ctrlHistCount');
    if (ca) ca.textContent = String(S.history.filter(function (h) { return h.source === 'correction'; }).length) + '건 정정 / ' + S.history.length + '건 변경';
    if (cb) cb.textContent = String(S.history.length);
  }

  function renderControlCard(changed) {
    var c = S.card;
    $('#c-age').textContent = (c.age ? c.age + '세' : '—') + ' / ' + (c.sex || '—');
    $('#c-onset').textContent = c.onset || '—';
    $('#c-bp').textContent = (c.sys || c.dia) ? ((c.sys || '—') + ' / ' + (c.dia || '—') + ' mmHg') : '—';
    $('#c-pulse').textContent = (c.pulse ? c.pulse + ' bpm' : '—') + ' / ' + (c.rr ? c.rr + '회' : '—');
    $('#c-spo2').textContent = (c.spo2 ? c.spo2 + ' %' : '—') + ' / ' + (c.temp ? c.temp + ' ℃' : '—');
    $('#c-glucose').textContent = (c.glucose ? c.glucose + ' mg/dL' : '—') + ' / ' + (c.pain !== '' ? c.pain + '/10' : '—');
    $('#c-conscious').textContent = (c.avpu ? 'AVPU ' + c.avpu : '—') + (c.gcs ? ' · GCS ' + c.gcs : '') + (c.avpuStale ? ' · 재확인 필요' : '');
    renderConsciousNote();
    $('#c-transport').textContent = c.transport || '—';
    $('#c-memo').textContent = c.memo || '—';
    renderSymptoms('#c-symptoms', false);
    renderRecheck();
    renderHistory();

    var evList = $('#c-evidence');
    if (evList) {
      var rows = [];
      Object.keys(c.evidence).forEach(function (f) {
        var label = FIELD_LABEL[f] || f;
        rows.push('<li><b>' + esc(label) + '</b> “' + esc(c.evidence[f]).slice(0, 110) + '”</li>');
      });
      (c.symptoms || []).forEach(function (s) {
        if (s.evidence) rows.push('<li><b>' + esc(s.name) + (s.status === 'absent' ? ' 없음' : '') + '</b> “' + esc(s.evidence).slice(0, 110) + '”</li>');
      });
      evList.innerHTML = rows.length ? rows.join('') : '<li class="hint">아직 근거 문장이 없습니다.</li>';
    }

    $('#ctrlCardUpdated').textContent = S.cardUpdated ? '업데이트 ' + fmtTime(S.cardUpdated) : '수신 대기';
    $('#ctrlCardTime').textContent = S.cardUpdated ? '태블릿 수정 시각 ' + fmtTime(S.cardUpdated) : '—';

    var fieldMap = { age: '#c-age', sex: '#c-age', onset: '#c-onset', symptoms: '#c-symptoms', memo: '#c-memo', transport: '#c-transport', avpu: '#c-conscious', gcs: '#c-conscious' };
    (changed || []).forEach(function (k) {
      var sel = fieldMap[k] || (k === 'chief' ? '#c-symptoms' : null);
      if (!sel) return;
      var box = $(sel);
      var host = box.closest('.cf') || box;
      host.classList.remove('flash'); void host.offsetWidth; host.classList.add('flash');
    });
  }

  function triageToHtml(tr) {
    var t = tr || S.triage;
    var level = t && t.level ? t.level : null;
    var status = t ? t.status : 'idle';
    return {
      level: level ? 'L' + level : '—',
      title: t ? t.title : '분류 전',
      code: t && t.code ? ('코드 ' + t.code) : (status === 'pending' ? '추가 확인 필요' : (status === 'manual' ? '수동 확정' : '공식 기준표 대조')),
      statusClass: status === 'matched' ? 'ok' : status === 'pending' ? 'wait' : status === 'manual' ? 'manual' : 'wait',
      statusText: status === 'matched' ? '추천 완료' : status === 'pending' ? '분류 보류' : status === 'manual' ? '수동 확정' : '대기',
      path: t && t.path && t.path.length ? t.path.join('  ›  ') : '',
      basis: t && t.basis ? t.basis.map(function (b) {
        if (typeof b === 'string') return '<li>' + esc(b) + '</li>';
        return '<li>' + esc(b.text) + (b.row ? ' <span class="rowcode">[' + esc(b.row.code) + ' · ' + b.row.level + '등급 · ' + esc(b.row.s3) + ' › ' + esc(b.row.s4) + ']</span>' : '') + '</li>';
      }).join('') : '',
      missing: t && t.missing ? t.missing : [],
      levelClass: level ? 'lv' + level : 'lv0'
    };
  }

  function renderTriage() {
    var v = triageToHtml();
    ['', 'ctrl'].forEach(function (p) {
      var pre = p ? p + 'Triage' : 'triage';
      var levelEl = $('#' + (p ? 'ctrlTriageLevel' : 'triageLevel'));
      var titleEl = $('#' + (p ? 'ctrlTriageTitle' : 'triageTitle'));
      var codeEl = $('#' + (p ? 'ctrlTriageCode' : 'triageCode'));
      var statusEl = $('#' + (p ? 'ctrlTriageStatus' : 'triageStatus'));
      var pathEl = $('#' + (p ? 'ctrlTriagePath' : 'triagePath'));
      var basisEl = $('#' + (p ? 'ctrlTriageBasis' : 'triageBasis'));
      var missBox = $('#' + (p ? 'ctrlTriageMissing' : 'triageMissing'));
      var missList = $('#' + (p ? 'ctrlTriageMissingList' : 'triageMissingList'));
      if (levelEl) { levelEl.textContent = v.level; levelEl.className = 'tri-level ' + v.levelClass; }
      if (titleEl) titleEl.textContent = v.title;
      if (codeEl) codeEl.textContent = v.code;
      if (statusEl) { statusEl.textContent = v.statusText; statusEl.className = 'tri-status ' + v.statusClass; }
      if (pathEl) pathEl.textContent = v.path;
      if (basisEl) basisEl.innerHTML = v.basis || '<li class="hint">문진이 시작되면 공식 Pre-KTAS 별표와 대조합니다.</li>';
      if (missBox) missBox.classList.toggle('hidden', !v.missing.length);
      if (missList) missList.innerHTML = v.missing.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('');
    });
    var ml = $('#manualLevel'); if (ml) ml.value = S.manualLevel || '';
    var cml = $('#ctrlManualLevel'); if (cml) cml.value = S.manualLevel || '';
    renderReports();
  }

  /* ============================================================ 사내 보고 */
  function triageLine() {
    var t = S.manualLevel
      ? { status: 'manual', level: S.manualLevel, title: levelTitle(S.manualLevel), code: '', path: [] }
      : S.triage;
    if (!t) return '분류 전';
    if (t.status === 'pending') return '분류 보류 — 추가 확인: ' + (t.missing || []).join(', ');
    if (t.status === 'manual') return t.title + ' (대원 수동 확정)';
    return t.title + ' · ' + t.code + (t.path && t.path.length ? ' · ' + t.path.join(' > ') : '');
  }

  /* 사내 보고 초안(사내메신저·문자 0보)에는 대원이 직접 확정한 등급만 넣는다.
     앱이 자동 대조한 추천 등급(S.triage)은 화면 참고용이다. */
  function reportTriageConfirmed() {
    return Boolean(S.manualLevel);
  }
  function reportTriageLine() {
    return reportTriageConfirmed() ? levelTitle(S.manualLevel) + ' (대원 수동 확정)' : '';
  }
  function reportTriageText() {
    return reportTriageConfirmed() ? reportTriageLine() : '미확정 (대원 확인 전 · 화면 추천은 참고용)';
  }

  function groupEnabled(which, key) {
    var g = S.reportGroups[which] || {};
    return g[key] !== false;
  }

  function fmtDateKor(ts) {
    var d = new Date(ts || Date.now());
    return d.getFullYear() + '년 ' + pad(d.getMonth() + 1) + '월 ' + pad(d.getDate()) + '일';
  }
  function fmtTimeHM(ts) {
    var d = new Date(ts || Date.now());
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  /* 사내메신저 표기: 16:48 → 16시 48분 */
  function fmtTimeKorHM(ts) {
    var d = new Date(ts || Date.now());
    return pad(d.getHours()) + '시 ' + pad(d.getMinutes()) + '분';
  }
  function localDateTimeValue(ts) {
    var d = new Date(ts || Date.now());
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function vitalsSummary() {
    var c = S.card, v = [];
    if (c.sys || c.dia) v.push('혈압 ' + (c.sys || '—') + '/' + (c.dia || '—'));
    if (c.pulse) v.push('맥박 ' + c.pulse);
    if (c.rr) v.push('호흡 ' + c.rr + '회');
    if (c.spo2) v.push('SpO₂ ' + c.spo2 + '%');
    if (c.temp) v.push('체온 ' + c.temp + '℃');
    if (c.glucose) v.push('혈당 ' + c.glucose);
    if (c.pain !== '') v.push('통증 ' + c.pain + '/10');
    return v;
  }

  function autoContent() {
    var c = S.card, parts = [];
    if (c.onset) parts.push(/부터$/.test(c.onset) ? c.onset : c.onset + '부터');
    if (groupEnabled('share', 'complaint')) {
      var syms = (c.symptoms || []).map(function (x) { return x.name + (x.status === 'absent' ? ' 없음' : ''); });
      if (syms.length) parts.push('주증상 ' + syms.join(', '));
    }
    if (groupEnabled('share', 'vitals')) {
      var v = vitalsSummary();
      if (v.length) parts.push(v.join(' · '));
    }
    if (groupEnabled('share', 'consciousness')) {
      if (c.avpu || c.gcs) parts.push('의식 ' + (c.avpu || '') + (c.gcs ? (c.avpu ? '·' : '') + 'GCS ' + c.gcs : ''));
    }
    if (groupEnabled('share', 'triage')) {
      var tr = reportTriageLine();
      if (tr) parts.push('Pre-KTAS ' + tr);
    }
    if (groupEnabled('share', 'transport') && c.transport) parts.push('이송 ' + c.transport);
    if (groupEnabled('share', 'memo') && c.memo) parts.push('특이사항 ' + c.memo);
    return parts.length ? parts.join(' · ') : '접수 내용 확인 중';
  }

  function personLine() {
    var i = S.intake, p = [];
    if (groupEnabled('share', 'patient')) {
      if (i.org) p.push('소속 ' + i.org);
      if (i.name) p.push('이름 ' + i.name);
    }
    if (i.contact) p.push('접액부위 ' + i.contact);
    if (i.ppe) p.push('보호구 ' + i.ppe);
    if (i.hospital) p.push('병원 ' + i.hospital);
    return p.length ? p.join(' / ') : '—';
  }

  function gradeText() {
    if (S.intake.grade) return S.intake.grade + '등급';
    return S.intake.external ? '미정 (대외신고 필요)' : '미정';
  }

  function buildMsg() {
    var i = S.intake;
    var site = i.site || '사업장';
    var place = ((i.location || '') + ' ' + (i.detail || '')).trim() || '미확인';
    return '<<' + site + ' 구급출동>>\n' +
      '- 일시 : ' + fmtDateKor(i.receivedAt) + ' ' + fmtTimeKorHM(i.receivedAt) + '\n' +
      '- 장소 : ' + place + '\n' +
      '- 내용 : ' + (i.content || autoContent());
  }

  function buildZero() {
    var i = S.intake;
    return [
      '1. 사업장: ' + (i.site || '미정'),
      '2. 위치: ' + (i.location || '미정'),
      '3. 상세위치: ' + (i.detail || '미정'),
      '4. 제목: ' + (i.title || '구급출동'),
      '5. 일시: ' + fmtDateKor(i.receivedAt),
      '6. 시간: ' + fmtTimeHM(i.receivedAt),
      '7. 구분: 인적',
      '8. 등급: ' + gradeText(),
      '9. 구역: ' + (i.area || '사내'),
      '10. 내용: ' + (i.content || autoContent()),
      '11. 냄새유형: ' + (i.smell || '무'),
      '12. 인적사항: ' + personLine(),
      '13. 기타: ' + (i.etc || '—')
    ].join('\n');
  }

  function buildCardSummary(which) {
    var c = S.card;
    var L = [];
    L.push('【구급 환자카드 요약】');
    if (groupEnabled(which, 'incident')) L.push('발생/접수: ' + (c.onset || '미확인') + ' / 접수 ' + fmtDateTimeKor(S.intake.receivedAt || Date.now()));
    if (groupEnabled(which, 'patient')) L.push('환자: ' + (c.sex || '미상') + ' / ' + (c.age ? c.age + '세' : '연령 미확인'));
    if (groupEnabled(which, 'complaint')) {
      var syms = (c.symptoms || []).map(function (x) { return x.name + (x.status === 'absent' ? ' 없음' : ''); });
      L.push('주증상: ' + (syms.length ? syms.join(', ') : '미확인'));
    }
    if (groupEnabled(which, 'vitals')) {
      var v = vitalsSummary();
      L.push('활력징후: ' + (v.length ? v.join(' · ') : '미확인'));
    }
    if (groupEnabled(which, 'consciousness')) L.push('의식: ' + (c.avpu ? c.avpu + (c.gcs ? ' · GCS ' + c.gcs : '') : (c.gcs ? 'GCS ' + c.gcs : '미확인')));
    if (groupEnabled(which, 'triage')) L.push('Pre-KTAS: ' + reportTriageText());
    if (groupEnabled(which, 'transport')) {
      L.push('이송 예정: ' + (c.transport || '미정'));
      L.push('특이사항: ' + (c.memo || '—'));
    }
    return L.join('\n');
  }
  function fmtDateTimeKor(ts) {
    return localDateTimeValue(ts).replace('T', ' ').replace(/-/g, '.').replace(/:/g, ':');
  }

  function snapshotReport() {
    var c = S.card;
    return {
      age: c.age, sex: c.sex, onset: c.onset,
      symptoms: (c.symptoms || []).map(function (x) { return x.name + (x.status === 'absent' ? ' 없음' : ''); }).join(', '),
      sys: c.sys, dia: c.dia, pulse: c.pulse, rr: c.rr, spo2: c.spo2, temp: c.temp, pain: c.pain,
      avpu: c.avpu, gcs: c.gcs, transport: c.transport, memo: c.memo,
      triage: reportTriageText(),
      grade: S.intake.grade, area: S.intake.area,
      site: S.intake.site, location: S.intake.location, detail: S.intake.detail
    };
  }

  var DIFF_LABEL = { age: '연령', sex: '성별', onset: '발생시각', symptoms: '주증상', sys: '수축기', dia: '이완기', pulse: '맥박', rr: '호흡수', spo2: 'SpO₂', temp: '체온', pain: '통증', avpu: '의식', gcs: 'GCS', transport: '이송', memo: '특이사항', triage: 'Pre-KTAS', grade: '0보 등급', area: '구역', site: '사업장', location: '위치', detail: '상세위치' };

  function reportDiffs() {
    if (!S.reportSnap) return [];
    var cur = snapshotReport(), old = S.reportSnap.snapshot, out = [];
    Object.keys(DIFF_LABEL).forEach(function (k) {
      var a = old[k] == null ? '' : String(old[k]);
      var b = cur[k] == null ? '' : String(cur[k]);
      if (a !== b) out.push(DIFF_LABEL[k] + ' ' + (a || '—') + ' → ' + (b || '—'));
    });
    return out;
  }

  function renderReports() {
    if (S.mode !== 'control') return;
    var i = S.intake;
    var setVal = function (sel, v) { var el = $(sel); if (el && document.activeElement !== el) el.value = v == null ? '' : v; };
    setVal('#in-site', i.site); setVal('#in-location', i.location); setVal('#in-detail', i.detail);
    setVal('#in-receivedAt', localDateTimeValue(i.receivedAt)); setVal('#in-title', i.title);
    setVal('#in-smell', i.smell); setVal('#in-type', '인적'); setVal('#in-grade', i.grade); setVal('#in-area', i.area);
    setVal('#in-org', i.org); setVal('#in-name', i.name); setVal('#in-contact', i.contact);
    setVal('#in-ppe', i.ppe); setVal('#in-hospital', i.hospital); setVal('#in-etc', i.etc);
    var ext = $('#in-external'); if (ext) ext.checked = !!i.external;
    if (!i.contentDirty) {
      i.content = autoContent();
      setVal('#in-content', i.content);
    }

    var z = S.reports.zero, m = S.reports.msg;
    var zt = $('#zeroText');
    if (zt && document.activeElement !== zt) {
      if (z.dirty && z.text) zt.value = z.text;
      else if (z.auto !== false && !z.dirty) zt.value = buildZero();
    }
    var mt = $('#msgText');
    if (mt && document.activeElement !== mt) {
      if (m.dirty && m.text) mt.value = m.text;
      else if (m.auto !== false && !m.dirty) mt.value = buildMsg();
    }
    var za = $('#zeroAuto'); if (za) za.checked = z.auto !== false;
    var ma = $('#msgAuto'); if (ma) ma.checked = m.auto !== false;
    var zh = $('#zeroHint');
    if (zh) {
      if (!i.grade && !i.external) zh.textContent = '등급을 선택하거나 ‘대외신고 필요’를 체크해야 복사할 수 있습니다.';
      else if (!i.grade && i.external) zh.textContent = '대외신고 필요 · 등급 미정 초안입니다.';
      else if (z.dirty) zh.textContent = '관제원 수정본 — 자동 갱신을 보류합니다.';
      else zh.textContent = '';
    }
    var zc = $('#zeroCopy');
    if (zc) zc.disabled = !i.grade && !i.external;

    var badge = $('#reportDiffBadge');
    var diffs = reportDiffs();
    if (badge) {
      badge.classList.toggle('hidden', !S.reportSnap);
      badge.textContent = '지난 보고 이후 ' + diffs.length + '건 변경';
      badge.classList.toggle('has', diffs.length > 0);
    }
    var box = $('#reportDiffBox'), list = $('#reportDiffList');
    if (box) box.classList.toggle('hidden', !S.reportSnap || !diffs.length);
    if (list) list.innerHTML = diffs.map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('');
    var meta = $('#reportMeta');
    if (meta) meta.textContent = S.reportSnap ? ('마지막 보고 복사 ' + fmtTime(S.reportSnap.at) + (S.reportSnap.kind === 'msg' ? ' · 사내메신저' : ' · 문자 0보')) : '아직 복사한 보고가 없습니다.';
  }

  function copyReport(kind) {
    if (kind === 'zero' && !S.intake.grade && !S.intake.external) { toast('등급을 선택하거나 대외신고 필요를 체크하세요'); return; }
    var ta = kind === 'zero' ? $('#zeroText') : $('#msgText');
    var dirty = kind === 'zero' ? S.reports.zero.dirty : S.reports.msg.dirty;
    var txt = (ta && dirty) ? ta.value : (kind === 'zero' ? buildZero() : buildMsg());
    if (!txt.trim()) { toast('보고 내용이 없습니다'); return; }
    copyText(txt, kind === 'zero' ? '문자 0보를 복사했습니다' : '사내메신저 문안을 복사했습니다');
    S.reportSnap = { at: Date.now(), kind: kind, snapshot: snapshotReport() };
    renderReports();
    persistReport();
  }

  /* ---------- 다음 질문 1건 ---------- */
  function computeNextQuestion() {
    if (S.recheck.length) return { label: '직접 재확인', text: S.recheck[0].reason, alert: true };
    var c = S.card;
    if (num(c.age) === null) return { label: '다음 질문', text: '환자 나이가 어떻게 되세요?' };
    if (!c.sex) return { label: '다음 질문', text: '환자 성별을 확인해 주세요.' };
    if (!presentSyms(c).length) return { label: '다음 질문', text: '어디가 가장 불편하세요?' };
    if (!c.onset) return { label: '다음 질문', text: '증상은 언제부터 시작됐나요?' };
    var resp = hasSym(c, /숨가쁨|호흡곤란/) || /숨|호흡/.test(c.chief || '');
    if (resp && num(c.spo2) === null) return { label: '다음 질문', text: '산소포화도를 측정해 주세요.' };
    if (num(c.sys) === null) return { label: '다음 질문', text: '혈압을 측정해 주세요.' };
    if (num(c.pulse) === null) return { label: '다음 질문', text: '맥박을 확인해 주세요.' };
    var conv = c.conversation || { state: '' };
    if (conv.state === 'reassess') return { label: '재평가 필요', text: '의식을 다시 확인해 주세요 — “' + String(conv.evidence || '').slice(0, 40) + '”', alert: true };
    if (!c.avpu && num(c.gcs) === null) return { label: '다음 질문', text: conv.state === 'alert' ? '대화로 보아 의식은 명료해 보입니다 — “의식 명료”를 확인해 주세요.' : '환자 의식은 명료한가요?' };
    if (hasSym(c, /흉통|복통|두통|통증/) && c.pain === '') return { label: '다음 질문', text: '통증 정도를 0–10으로 말씀해 주세요.' };
    if (!c.transport) return { label: '다음 질문', text: '이송 병원과 출발 시간을 확인해 주세요.' };
    return { label: '확인 완료', text: '필수 정보가 모두 확인되었습니다.', done: true };
  }

  function renderNextQuestion() {
    var box = $('#nextQBox');
    if (!box) return;
    var q = computeNextQuestion();
    var lab = $('#nextQLabel'), txt = $('#nextQText');
    if (lab) lab.textContent = q.label;
    if (txt) txt.textContent = q.text;
    box.className = 'next-q' + (q.alert ? ' alert' : q.done ? ' done' : '');
  }

  function syncZeroFixedLines(text) {
    var i = S.intake;
    var vals = {
      '1. 사업장:': i.site || '미정',
      '2. 위치:': i.location || '미정',
      '3. 상세위치:': i.detail || '미정',
      '4. 제목:': i.title || '구급출동',
      '5. 일시:': fmtDateKor(i.receivedAt),
      '6. 시간:': fmtTimeHM(i.receivedAt),
      '7. 구분:': '인적',
      '8. 등급:': gradeText(),
      '9. 구역:': i.area || '사내',
      '11. 냄새유형:': i.smell || '무',
      '12. 인적사항:': personLine()
    };
    return String(text).split('\n').map(function (line) {
      for (var k in vals) {
        if (line.indexOf(k) === 0) return k + ' ' + vals[k];
      }
      return line;
    }).join('\n');
  }

  function persistReport() {
    if (S.mode !== 'control') return;
    try {
      localStorage.setItem('ems-report-v2:' + S.room, JSON.stringify({
        intake: S.intake, reports: {
          zero: { dirty: S.reports.zero.dirty, auto: S.reports.zero.auto, text: S.reports.zero.text || '' },
          msg: { dirty: S.reports.msg.dirty, auto: S.reports.msg.auto, text: S.reports.msg.text || '' }
        },
        snap: S.reportSnap
      }));
    } catch (e) { /* ignore */ }
  }

  function loadReport() {
    if (S.mode !== 'control') return;
    try {
      var d = JSON.parse(localStorage.getItem('ems-report-v2:' + S.room) || 'null');
      if (!d) return;
      if (d.intake) Object.assign(S.intake, d.intake);
      if (d.reports) {
        ['zero', 'msg'].forEach(function (k) {
          if (d.reports[k]) {
            S.reports[k].dirty = !!d.reports[k].dirty;
            S.reports[k].auto = d.reports[k].auto !== false;
            S.reports[k].text = d.reports[k].text || '';
          }
        });
      }
      if (d.snap) S.reportSnap = d.snap;
    } catch (e) { /* ignore */ }
  }

  /* ============================================================ 로그 */
  var TYPE_CLASS = { '질문': 'q', '답변': 'a', '복창': 'r', '정정': 'c', '진술': 's', '기타': 'e', '안내': 'n' };
  function spkLabel(sp) { return sp === '미상' ? '화자 미확인' : (sp || '화자 미확인'); }

  function logLineHtml(l) {
    var sys = l.speaker === '시스템';
    var tent = !!l.tentative;
    var cls = sys ? 'sys' : l.speaker === '대원' ? 'crew' : l.speaker === '환자' ? 'patient' : 'unknown';
    var typeBadge = tent
      ? '<span class="ttype tent">임시 인식</span>'
      : '<span class="ttype ' + (TYPE_CLASS[l.type] || 'e') + '">' + esc(l.type || '발화') + '</span>';
    return '<div class="line ' + cls + (l.type === '정정' ? ' correction' : '') + (l.speakerFixed ? ' fixed' : '') + (tent ? ' tentative' : '') + '" data-log="' + esc(l.id) + '">' +
      (sys
        ? '<span class="who">시스템</span>'
        : tent
          ? '<span class="who tent-who" title="확정되지 않은 임시 문장 — 카드·보고 초안에 반영되지 않았습니다">미확정</span>'
          : '<button type="button" class="who" data-flip="' + esc(l.id) + '" title="눌러서 화자 수정 (대원 / 환자 / 화자 미확인)' +
            (l.speakerWhy && l.speakerWhy.length ? ' · 판정: ' + esc(l.speakerWhy.join(', ')) : '') + '">' + esc(spkLabel(l.speaker)) + '</button>') +
      typeBadge +
      '<span class="txt">' + esc(l.text) + '</span>' +
      (tent ? '<span class="tent-note">카드·보고 초안 미반영</span>' : '') +
      '<span class="ack" data-ack="' + esc(l.id) + '">' + (l.ackAt ? '관제 ✓ ' + ((l.ackAt - (l.sentAt || l.ts)) / 1000).toFixed(1) + 's' : '') + '</span>' +
      '<span class="t">' + fmtTime(l.ts) + '</span>' +
      (tent && S.mode === 'tablet'
        ? '<div class="tent-btns"><button type="button" class="tent-ok" data-tent="ok" data-log="' + esc(l.id) + '">확정</button>' +
          '<button type="button" class="tent-del" data-tent="del" data-log="' + esc(l.id) + '">삭제</button></div>'
        : '') +
      (sys || tent ? '' : '<div class="spk-pick" hidden><span class="spk-pick-k">화자 정정</span>' +
        '<button type="button" data-setspk="대원">대원</button>' +
        '<button type="button" data-setspk="환자">환자</button>' +
        '<button type="button" data-setspk="미상">화자 미확인</button></div>') +
      '</div>';
  }

  /* [v2.13] 임시 인식 한 줄을 대원이 확정 — 그때서야 카드 분석·보고 초안에 반영된다 */
  function confirmTentative(id) {
    var l = null;
    for (var i = 0; i < S.logs.length; i++) if (S.logs[i].id === id) { l = S.logs[i]; break; }
    if (!l || !l.tentative) return;
    l.tentative = false;
    l.confirmedAt = Date.now();
    l.confirmBy = '대원 확인';
    l.type = '진술';
    renderAllLogs();
    diagAdd('임시 확정', '“' + l.text + '” — 대원이 확정 · 카드 분석 시작');
    send('log-edit', { id: id, tentative: false, speaker: l.speaker, confirm: true });
    enqueueUtterance(l.text, { ts: l.ts, id: l.id, source: 'stt', speechEndAt: l.speechEndTs || 0, confirmedInterim: true });
    toast('임시 인식 문장을 확정했습니다 — 카드에 반영합니다');
  }

  /* [v2.13] 임시 인식 줄 삭제(확정된 문장은 삭제 버튼 없음 — 기록 보존) */
  function deleteTentative(id) {
    var l = null;
    for (var i = 0; i < S.logs.length; i++) if (S.logs[i].id === id) { l = S.logs[i]; break; }
    if (!l || !l.tentative) return;
    S.logs = S.logs.filter(function (x) { return x.id !== id; });
    renderAllLogs();
    diagAdd('임시 삭제', '“' + l.text + '” — 대원이 삭제');
    send('log-del', { id: id });
    persist();
    toast('임시 인식 문장을 지웠습니다');
  }

  function closePendingPicks() {
    $$('.line.picking').forEach(function (el) {
      el.classList.remove('picking');
      var p = el.querySelector('.spk-pick');
      if (p) p.hidden = true;
    });
  }

  function openLogSpeakerPick(id) {
    /* 태블릿·관제 로그가 같은 id 로 두 번 그려지므로 보이는 쪽 모두 펼친다 */
    var lines = $$('.line').filter(function (el) { return el.getAttribute('data-log') === id; });
    if (!lines.length) return;
    var was = lines.some(function (el) { return el.classList.contains('picking'); });
    closePendingPicks();
    if (was) return;
    lines.forEach(function (el) {
      el.classList.add('picking');
      var p = el.querySelector('.spk-pick');
      if (p) p.hidden = false;
    });
  }

  /* 화자 1탭 정정 — 로그·이력·카드(대화 기반 의식)를 함께 다시 계산한다 */
  function setLogSpeaker(id, next) {
    var l = null;
    for (var i = 0; i < S.logs.length; i++) if (S.logs[i].id === id) { l = S.logs[i]; break; }
    closePendingPicks();
    if (!l) return;
    if (l.speaker === next) { renderAllLogs(); return; }
    var before = l.speaker;
    l.speaker = next;
    l.speakerFixed = true;
    addHistory('speaker', spkLabel(before), spkLabel(next), l.text, 'correction');
    recalcCardFromSpeaker(l, before, next);
    renderAllLogs();
    renderHistory();
    renderTabletCard(['avpu']);
    renderControlCard(['avpu']);
    refreshTriage();
    broadcastCard();
    persist();
    send('log-edit', { id: id, speaker: next });
    toast('화자를 ' + spkLabel(next) + '(으)로 수정했습니다');
  }

  function recalcCardFromSpeaker(l, before, next) {
    var c = S.card, changed = false;
    if (next !== '환자') {
      /* 환자 발화로 잘못 읽혀 들어간 증상·근거를 되돌린다 */
      var keep = c.symptoms.filter(function (s) { return !(s.evidence && s.evidence === l.text && s.status === 'present'); });
      if (keep.length !== c.symptoms.length) { c.symptoms = keep; changed = true; }
      Object.keys(c.evidence).forEach(function (f) { if (c.evidence[f] === l.text) delete c.evidence[f]; });
    } else if (before !== '환자') {
      detectSymptoms(l.text).forEach(function (s) { setSymptom(s.name, s.status, l.text); changed = true; });
    }
    recomputeDialog();
    if (changed) { c.updatedAt = Date.now(); S.cardUpdated = c.updatedAt; }
  }

  function recomputeDialog() {
    var conv = { state: '', evidence: '', ts: 0 };
    var confirmed = null;
    S.logs.forEach(function (l) {
      if (l.speaker === '시스템' || l.tentative) return;   /* [v2.13] 임시 인식은 의식 판정에 쓰지 않는다 */
      var a = assessConsciousness(l.text, l.speaker, l.type, { last: null });
      if (!a) return;
      if (a.state === 'confirmed') { confirmed = a; conv = { state: '', evidence: '', ts: 0 }; }
      else if (a.state === 'reassess') conv = { state: 'reassess', evidence: a.evidence, ts: l.ts };
      else if (a.state === 'alert' && !confirmed && conv.state !== 'reassess') conv = { state: 'alert', evidence: a.evidence, ts: l.ts };
    });
    var c = S.card;
    c.conversation = conv;
    if (confirmed) {
      c.avpu = 'A';
      c.avpuBy = '대원 확인';
      c.avpuEvidence = confirmed.evidence;
      c.avpuStale = conv.state === 'reassess';
    } else if (c.avpuBy === '대원 확인') {
      c.avpu = ''; c.avpuBy = ''; c.avpuEvidence = ''; c.avpuStale = false;
    }
  }

  function appendLogEl(l) {
    ['#tabletLog', '#ctrlLog'].forEach(function (sel) {
      var box = $(sel);
      if (!box) return;
      var empty = box.querySelector('.empty');
      if (empty) empty.remove();
      box.insertAdjacentHTML('beforeend', logLineHtml(l));
      box.scrollTop = box.scrollHeight;
    });
    var cnt = $('#tabletLogCount'); if (cnt) cnt.textContent = String(S.logs.length);
    var c2 = $('#ctrlLogCount'); if (c2) c2.textContent = String(S.logs.length);
  }

  function addLog(entry, opts) {
    opts = opts || {};
    if (!entry || !entry.text) return;
    if (S.seen[entry.id]) return;
    S.seen[entry.id] = 1;
    entry.ts = entry.ts || Date.now();
    entry.type = entry.type || '진술';
    S.logs.push(entry);
    if (S.logs.length > 400) S.logs.shift();
    appendLogEl(entry);
    testOnLog(entry);
    if (opts.broadcast) {
      entry.sentAt = Date.now();   /* [v2.13] 지연 ①(관제 수신 지연)의 기준 — 전송 시점 */
      send('log', {
        id: entry.id, speaker: entry.speaker, type: entry.type, text: entry.text, ts: entry.ts,
        source: entry.source, sentAt: entry.sentAt, tentative: entry.tentative ? 1 : 0,
        speechEndTs: entry.speechEndTs || 0
      });
    }
    persist();
    if (S.mode === 'control') { $('#ctrlLast').textContent = fmtTime(Date.now()); S.lastRx = Date.now(); }
  }

  function renderAllLogs() {
    ['#tabletLog', '#ctrlLog'].forEach(function (sel) {
      var box = $(sel);
      if (!box) return;
      if (!S.logs.length) {
        box.innerHTML = '<div class="empty">' + (sel === '#ctrlLog' ? '태블릿의 발화를 기다리는 중입니다…' : '아직 기록이 없습니다. ‘문진 시작’으로 문진을 시작하세요.') + '</div>';
        return;
      }
      box.innerHTML = S.logs.map(logLineHtml).join('');
      box.scrollTop = box.scrollHeight;
    });
    var c1 = $('#tabletLogCount'); if (c1) c1.textContent = String(S.logs.length);
    var c2 = $('#ctrlLogCount'); if (c2) c2.textContent = String(S.logs.length);
  }

  function clearLogs(localOnly) {
    S.logs = []; S.seen = {};
    renderAllLogs();
    persist();
    if (!localOnly) send('clear', {});
  }

  /* ============================================================ 분석 큐 */
  var analyzeQueue = Promise.resolve();
  var provisionalTimer = null;

  function enqueueUtterance(text, meta) {
    text = String(text || '').trim();
    if (!text) return null;
    /* [v2.13] 기록되는 발화마다 순번을 매긴다(같은 단답 판정용) */
    utterSeq++;
    var seq = utterSeq;
    meta = meta || {};
    if (meta.seq == null) meta.seq = seq;
    analyzeQueue = analyzeQueue.then(function () { return processUtterance(text, meta); }).catch(function (e) {
      console.warn('[분석]', e);
      /* 키 미설정은 오류가 아니라 정상 동작(기본 규칙 모드)이다.
         실제로 이 발화를 반영하지 못했을 때만, 모드에 맞는 문구로 알린다. */
      if (S.ai.key) toast('문맥 분석 중 오류 — 이 발화는 규칙 모드로 기록했습니다');
      else toast('기본 규칙 모드로 기록 중 — 이 발화는 카드에 반영하지 못했습니다');
    });
    return seq;
  }

  async function processUtterance(text, meta) {
    var last = lastLogEntry();
    var res = await analyzeText(text);
    if (meta.speaker) res.speaker = meta.speaker;
    if (meta.type) res.type = meta.type;
    /* [v2.11] '미상'을 억지로 환자로 바꾸지 않는다 — 현장에서 1탭으로 교정한다. */
    if (!res.speaker) res.speaker = classifySpeaker(text, res.type, { last: last }).speaker;
    var id = meta.id || uid();
    var existing = null;
    if (meta.id) {
      for (var li = 0; li < S.logs.length; li++) if (S.logs[li].id === meta.id) { existing = S.logs[li]; break; }
    }
    if (existing) {
      /* [v2.13] ‘임시 인식’을 대원이 확정한 경로 — 같은 줄을 갱신하고 카드 분석을 이어간다 */
      existing.speaker = res.speaker;
      existing.type = res.type;
      existing.source = res.source;
      existing.speakerWhy = res.speakerWhy || null;
      existing.tentative = false;
      existing.viaStt = true;
      existing.confirmedAt = Date.now();
      existing.confirmBy = '대원 확인';
      renderAllLogs();
      testOnLog(existing);
    } else {
      addLog({
        id: id, speaker: res.speaker, type: res.type, text: text, ts: meta.ts || Date.now(),
        source: res.source, viaStt: meta.source === 'stt', speakerWhy: res.speakerWhy || null,
        speechEndTs: meta.speechEndAt || 0
      }, { broadcast: true });
    }
    var changed = applyAnalysis(res, text);
    if (changed) {
      refreshTriage();
      broadcastCard(id);
      renderTabletCard(changed);
      renderControlCard(changed);
      if (meta.provisional) toast('주기 분석으로 카드를 갱신했습니다');
    } else {
      renderTabletCard([]);
      renderControlCard([]);
      if (res.recheck.length) { renderRecheck(); broadcastCard(id); }
    }
    persist();
  }

  function scheduleProvisional() {
    clearInterval(provisionalTimer);
    provisionalTimer = setInterval(function () {
      if (!ses.active) return;
      var txt = (S.liveBuffer || '').trim();
      if (txt.length < 12) return;
      if (S.lastProvisional === txt) return;
      S.lastProvisional = txt;
      /* 음성인식 중간 결과는 로그에 남기지 않고, 규칙으로만 카드에 반영 */
      var res = ruleAnalyze(txt, S.card);
      if (res.type === '질문') return;
      var changed = applyAnalysis(res, txt);
      if (changed) {
        refreshTriage();
        broadcastCard();
        renderTabletCard([]);
        renderControlCard([]);
        persist();
      }
    }, 9000);
  }

  /* ============================================================ 리얼타임 */
  var sb = null, channel = null, subscribed = false, pingTimer = null, reconnectTimer = null;

  function setConn(state) {
    S.conn = state;
    var badge = $('#connBadge');
    if (!badge) return;
    var label = state === 'ok' ? '실시간 연결됨' : state === 'off' ? '연결 끊김' : '연결 중';
    badge.className = 'badge ' + (state === 'ok' ? 'badge-ok' : state === 'off' ? 'badge-off' : 'badge-wait');
    badge.querySelector('span').textContent = label;
    var cc = $('#ctrlConn'); if (cc) { cc.textContent = label; cc.className = state === 'ok' ? 'ok' : ''; }
    var dot = $('#cardSyncDot');
    if (dot) { dot.classList.toggle('sent', state === 'ok'); dot.classList.toggle('err', state === 'off'); }
  }

  function initRealtime() {
    if (!window.supabase || !window.supabase.createClient) { setConn('off'); return; }
    try {
      sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
        realtime: { params: { eventsPerSecond: 20 } },
        auth: { persistSession: false }
      });
    } catch (e) { setConn('off'); return; }
    connect();
    pingTimer = setInterval(function () { if (S.mode === 'control' && subscribed) send('ping', { t: Date.now() }); }, 5000);
  }

  function connect() {
    if (!sb) return;
    if (channel) { try { sb.removeChannel(channel); } catch (e) { /* ignore */ } channel = null; }
    subscribed = false;
    setConn('connecting');
    var name = (CFG.channelPrefix || 'ems-demo-') + S.room;
    channel = sb.channel(name, { config: { broadcast: { self: false, ack: false } } });
    ['log', 'live', 'card', 'rec', 'ping', 'pong', 'request-state', 'state', 'clear', 'hello', 'manual', 'log-edit', 'log-del', 'session', 'stage', 'control-ack'].forEach(function (ev) {
      channel.on('broadcast', { event: ev }, function (msg) { handleEvent(ev, (msg && msg.payload) || {}); });
    });
    channel.subscribe(function (status) {
      if (status === 'SUBSCRIBED') { subscribed = true; setConn('ok'); onSubscribed(); }
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') { subscribed = false; setConn('off'); scheduleReconnect(); }
      else setConn('connecting');
    });
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(function () { if (!subscribed) connect(); }, 2500);
  }

  function send(event, payload) {
    if (!channel || !subscribed) return false;
    try {
      var p = channel.send({ type: 'broadcast', event: event, payload: Object.assign({ from: S.clientId, at: Date.now() }, payload || {}) });
      if (p && p.catch) p.catch(function () {});
      return true;
    } catch (e) { return false; }
  }

  function onSubscribed() {
    if (S.mode === 'tablet') sendState();
    else send('request-state', {});
    send('hello', { mode: S.mode });
  }

  function sessionPublic() {
    return { active: ses.active, seconds: ses.seconds, mic: ses.micState, rec: ses.recState, stt: ses.sttState, sttNote: ses.sttNote, micMode: ses.micMode };
  }

  function sendState() {
    send('card', {
      card: S.card, ts: S.cardUpdated || Date.now(),
      history: S.history.slice(-40), recheck: S.recheck,
      manualLevel: S.manualLevel, triage: S.triage
    });
    send('rec', { rec: S.rec });
    send('session', { session: sessionPublic() });
    var sent = $('#cardSent');
    if (sent) sent.textContent = '관제로 전송 ' + fmtTime(Date.now());
    var tail = S.logs.slice(-40);
    tail.forEach(function (l, i) {
      setTimeout(function () {
        send('log', {
          id: l.id, speaker: l.speaker, type: l.type, text: l.text, ts: l.ts, source: l.source,
          sentAt: l.sentAt || l.ts, tentative: l.tentative ? 1 : 0, speechEndTs: l.speechEndTs || 0
        });
      }, i * 30);
    });
  }

  function applyRemoteState(p) {
    if (p.card) applyCard(normalizeCard(p.card), { ts: p.ts });
    if (Array.isArray(p.history)) S.history = p.history.slice(-120);
    if (Array.isArray(p.recheck)) S.recheck = p.recheck;
    if (p.manualLevel !== undefined) S.manualLevel = p.manualLevel ? Number(p.manualLevel) : null;
    if (p.rec) S.rec = p.rec;
    if (p.triage) { S.triage = p.triage; renderTriage(); }
    else refreshTriage();
    renderTabletCard([]);
    renderControlCard([]);
    updateRecUi();
  }

  function handleEvent(ev, p) {
    if (p.from === S.clientId) return;
    S.lastRx = Date.now();
    if (ev === 'ping') { if (S.mode === 'tablet') send('pong', { t: p.t }); return; }
    if (ev === 'pong') {
      if (typeof p.t === 'number') { S.latency = Date.now() - p.t; var el = $('#ctrlLatency'); if (el) el.textContent = S.latency + ' ms'; }
      return;
    }
    if (ev === 'request-state') { if (S.mode === 'tablet') sendState(); return; }
    if (ev === 'hello') { if (S.mode === 'control') send('request-state', {}); return; }
    if (ev === 'state') { applyRemoteState(p); return; }
    if (ev === 'card') {
      /* [v2.13] 관제가 카드를 실제로 받은 시각을 돌려준다 — 지연 ②(발언 종료→관제 반영) */
      if (S.mode === 'control') send('control-ack', { id: '', kind: 'card', src: p.src || '', ts: p.ts, rxAt: Date.now() });
      applyRemoteState(p);
      var lc = $('#ctrlCardUpdated'); if (lc) lc.textContent = '업데이트 ' + fmtTime(Date.now());
      return;
    }
    if (ev === 'rec') { S.rec = p.rec || S.rec; updateRecUi(); return; }
    if (ev === 'session') { S.remoteSession = p.session; renderRemoteSession(); return; }
    if (ev === 'log') {
      /* [v2.12] 관제가 실제로 받은 시각을 태블릿에 돌려준다 — ‘관제 도착’ 단계 추적.
         이미 화면에 있는 문장이 다시 와도 ack 는 보낸다(태블릿이 ack 를 놓쳤을 때 복구). */
      if (S.mode === 'control') {
        send('control-ack', { id: p.id, kind: 'log', ts: p.ts, sentAt: p.sentAt || 0, rxAt: Date.now() });
        S.rxLog = { id: p.id, at: Date.now(), ts: p.sentAt || p.ts, text: p.text };
        renderCtrlStage();
      }
      if (S.seen[p.id]) return;
      addLog({
        id: p.id || uid(), speaker: p.speaker || '환자', type: p.type || '진술', text: p.text, ts: p.ts,
        source: p.source, tentative: !!p.tentative, sentAt: p.sentAt || 0, speechEndTs: p.speechEndTs || 0
      }, { broadcast: false });
      return;
    }
    if (ev === 'control-ack') {
      if (S.mode !== 'tablet') return;
      var rx = Number(p.rxAt) || Date.now();
      if (p.kind === 'card') {
        var srcL = p.src ? S.logs.filter(function (x) { return x.id === p.src; })[0] : null;
        if (srcL) { srcL.cardAckAt = rx; recordStage2Latency(srcL, rx); }
        return;
      }
      var tgt = null;
      for (var li = 0; li < S.logs.length; li++) if (S.logs[li].id === p.id) { tgt = S.logs[li]; break; }
      if (tgt) { tgt.ackAt = rx; }
      /* [v2.13] 지연 ① — 확정(전송) 시점 → 관제 PC 수신 */
      var lat = Math.max(0, rx - (Number(p.sentAt) || (tgt && tgt.sentAt) || Number(p.ts) || rx));
      diagStat.acks.push(lat);
      if (diagStat.acks.length > 200) diagStat.acks.shift();
      diagAdd('관제 도착', '문진로그 ' + lat + 'ms · “' + String((tgt && tgt.text) || '').slice(0, 40) + '”', { latency: lat });
      $$('[data-ack]').forEach(function (el) {
        if (el.getAttribute('data-ack') === p.id) el.textContent = '관제 ✓ ' + (lat / 1000).toFixed(1) + 's';
      });
      /* 지연 ② — 카드 ack가 300ms 안에 오지 않으면(카드 바뀜 없음) 로그 도착 시각으로 계산 */
      if (tgt) {
        var waitAt = rx;
        setTimeout(function () { if (!tgt.cardAckAt) recordStage2Latency(tgt, waitAt); }, 300);
      }
      diagRefreshSummary();
      renderStage();
      return;
    }
    if (ev === 'stage') {
      if (S.mode !== 'control') return;
      S.remoteStage = p.stage || null;
      renderCtrlStage();
      return;
    }
    if (ev === 'log-edit') {
      var l = S.logs.filter(function (x) { return x.id === p.id; })[0];
      if (l) {
        if (p.tentative === false) { l.tentative = false; l.confirmBy = '대원 확인'; l.confirmedAt = l.confirmedAt || Date.now(); }
        if (p.speaker) { l.speaker = p.speaker; if (!l.tentative) l.speakerFixed = true; }
        renderAllLogs();
        if (!l.tentative) {
          recomputeDialog();
          renderTabletCard(['avpu']);
          renderControlCard(['avpu']);
          refreshTriage();
        }
      }
      return;
    }
    if (ev === 'log-del') {
      S.logs = S.logs.filter(function (x) { return x.id !== p.id; });
      renderAllLogs();
      return;
    }
    if (ev === 'live') { showLive(p.speaker, p.text); return; }
    if (ev === 'clear') { clearLogs(true); return; }
    if (ev === 'manual') {
      S.manualLevel = p.level ? Number(p.level) : null;
      refreshTriage();
      broadcastCard();
      renderTabletCard([]);
      renderControlCard([]);
      return;
    }
  }

  function normalizeCard(c) {
    var n = emptyCard();
    if (!c) return n;
    ['age', 'sex', 'chief', 'onset', 'sys', 'dia', 'pulse', 'rr', 'spo2', 'temp', 'glucose', 'pain', 'avpu', 'gcs', 'transport', 'memo'].forEach(function (k) {
      n[k] = c[k] == null ? '' : String(c[k]);
    });
    n.symptoms = Array.isArray(c.symptoms) ? c.symptoms.slice(0, 20).map(function (s) {
      if (typeof s === 'string') return { name: s, status: 'present', evidence: '' };
      return { name: String(s.name || ''), status: s.status === 'absent' ? 'absent' : 'present', evidence: String(s.evidence || '') };
    }).filter(function (s) { return s.name; }) : [];
    n.evidence = c.evidence && typeof c.evidence === 'object' ? c.evidence : {};
    n.avpuBy = c.avpuBy ? String(c.avpuBy) : '';
    n.avpuEvidence = c.avpuEvidence ? String(c.avpuEvidence) : '';
    n.avpuStale = !!c.avpuStale;
    if (c.conversation && typeof c.conversation === 'object') {
      n.conversation = {
        state: ['alert', 'reassess'].indexOf(c.conversation.state) >= 0 ? c.conversation.state : '',
        evidence: String(c.conversation.evidence || ''),
        ts: c.conversation.ts || 0
      };
    }
    n.updatedAt = c.updatedAt || 0;
    return n;
  }

  function applyCard(next, opts) {
    var prev = S.card;
    var changed = [];
    ['age', 'sex', 'chief', 'onset', 'sys', 'dia', 'pulse', 'rr', 'spo2', 'temp', 'glucose', 'pain', 'avpu', 'gcs', 'transport', 'memo'].forEach(function (k) {
      if (String(next[k] == null ? '' : next[k]) !== String(prev[k] == null ? '' : prev[k])) changed.push(k);
    });
    if (JSON.stringify(next.symptoms) !== JSON.stringify(prev.symptoms)) changed.push('chief');
    S.card = next;
    if (opts && opts.ts) S.cardUpdated = opts.ts;
    if (S.mode === 'tablet') renderTabletCard(changed);
    renderControlCard(changed);
    persist();
    return changed;
  }

  var broadcastTimer = null, cardSrcId = '';
  function broadcastCard(srcLogId) {
    if (srcLogId) cardSrcId = srcLogId;
    clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(function () {
      var src = cardSrcId;
      cardSrcId = '';
      var ok = send('card', {
        card: S.card, ts: S.cardUpdated || Date.now(),
        history: S.history.slice(-40), recheck: S.recheck,
        manualLevel: S.manualLevel, triage: S.triage, src: src
      });
      var sent = $('#cardSent');
      if (sent) sent.textContent = ok ? '관제로 전송 ' + fmtTime(Date.now()) : '연결 대기 중';
    }, 120);
  }

  /* ============================================================ 마이크/녹음 */
  var micStream = null, micPromise = null, audioCtx = null, analyser = null, meterRaf = null, peakVal = 0;
  var METER_BARS = 32;
  var ses = { active: false, startedAt: 0, seconds: 0, timer: null, sttTimer: null, micMode: 'both', micState: 'idle', recState: 'idle', sttState: 'idle', sttNote: '', liveBuffer: '' };

  /* [v2.11] 음성인식·녹음 수명주기 기록 — 현장에서 ‘언제 무엇이 시작/중단됐는지’ 확인용 */
  var trace = [];
  function traceEvent(ev, info) {
    trace.push({ t: Date.now(), ev: ev, info: info == null ? '' : String(info) });
    if (trace.length > 240) trace.shift();
  }

  /* ============================================================ 진단 로그 (v2.12)
     음성 감지(audio/sound/speech) → 임시 인식(interim) → 확정(final/flush) → 관제 도착(control-ack)
     네 단계를 같은 시계(ms)로 남겨, 현장에서 ‘어느 단계에서 말이 빠졌는지’ 바로 찾게 한다.
     - 끊긴 지점: 발화가 시작됐는데 확정 없이 다음 발화가 시작되면 gapSuspects 로 표시한다.
     - 재시작 공백: onend → onstart 사이 ms 를 모아 평균·최대를 요약에 보여 준다. */
  var diagLog = [];
  var DIAG_MAX = 700;
  var diagStat = {
    sessionAt: 0, speech: 0, sound: 0, audio: 0, interims: 0, finals: 0, flushes: 0, drops: 0,
    ends: 0, restarts: [], acks: [], acks2: [], tentatives: 0, shortKept: 0,
    lastEndAt: 0, lastSpeechAt: 0,
    pendingSpeechAt: 0, gapSuspects: 0, lastGap: null
  };
  var diagRenderTimer = null;

  function ms3(t) {
    var d = new Date(t || Date.now());
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + ('00' + d.getMilliseconds()).slice(-3);
  }

  function diagClass(ev) {
    if (/음성|발화|소리|오디오/.test(ev)) return 'voice';
    if (/임시/.test(ev)) return 'interim';
    if (/확정|반영/.test(ev)) return 'final';
    if (/관제/.test(ev)) return 'ack';
    if (/중단|끊김|오류|의심/.test(ev)) return 'warn';
    return 'stt';
  }

  function diagAdd(ev, detail, extra) {
    var e = { t: Date.now(), ev: ev, detail: detail == null ? '' : String(detail) };
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    diagLog.push(e);
    if (diagLog.length > DIAG_MAX) diagLog.shift();
    diagAppend(e);
    return e;
  }

  /* [v2.13] 지연 ② — 발언 종료(speechend) → 관제 PC 카드/로그 반영. 한 문장당 한 번만 기록한다. */
  function recordStage2Latency(logEntry, at) {
    if (!logEntry || logEntry.stage2At) return;
    logEntry.stage2At = at;
    var base = logEntry.speechEndTs || logEntry.ts || at;
    var ms = Math.max(0, at - base);
    diagStat.acks2.push(ms);
    if (diagStat.acks2.length > 200) diagStat.acks2.shift();
    diagAdd('발언→관제 반영', '발언 종료 → 카드·로그 ' + ms + 'ms · “' + String(logEntry.text || '').slice(0, 40) + '”', { stage2: ms });
    diagRefreshSummary();
  }

  function diagAppend(e) {
    var list = $('#diagList');
    if (!list) return;
    var auto = $('#diagAuto');
    var row = '<div class="dg-row dg-' + diagClass(e.ev) + '"><time>' + ms3(e.t) + '</time><b>' + esc(e.ev) + '</b><span>' + esc(e.detail) + '</span></div>';
    list.insertAdjacentHTML('beforeend', row);
    if (list.children.length > DIAG_MAX) list.removeChild(list.firstChild);
    var cnt = $('#diagCount'); if (cnt) cnt.textContent = String(list.children.length);
    if (auto && auto.checked) list.scrollTop = list.scrollHeight;
    clearTimeout(diagRenderTimer);
    diagRenderTimer = setTimeout(diagRefreshSummary, 180);
  }

  function diagRefreshSummary() {
    var box = $('#diagSummary');
    var last = $('#diagGapLast');
    var g = diagStat.restarts;
    var avg = g.length ? Math.round(g.reduce(function (a, b) { return a + b; }, 0) / g.length) : null;
    var max = g.length ? Math.max.apply(null, g) : null;
    var ack = diagStat.acks;
    var aAvg = ack.length ? Math.round(ack.reduce(function (a, b) { return a + b; }, 0) / ack.length) : null;
    var ack2 = diagStat.acks2;
    var bAvg = ack2.length ? Math.round(ack2.reduce(function (a, b) { return a + b; }, 0) / ack2.length) : null;
    var bMax = ack2.length ? Math.max.apply(null, ack2) : null;
    if (last) last.textContent = diagStat.lastGap == null ? '—' : diagStat.lastGap + 'ms';
    if (!box) return;
    var bits = [];
    bits.push('<span>발화 <b>' + diagStat.speech + '</b>회</span>');
    bits.push('<span>임시 <b>' + diagStat.interims + '</b></span>');
    bits.push('<span>확정 <b>' + diagStat.finals + '</b></span>');
    bits.push('<span>재시작 <b>' + g.length + '</b>회' + (avg != null ? ' (평균 <b>' + avg + 'ms</b> / 최대 ' + max + 'ms)' : '') + '</span>');
    /* [v2.13] 지연 2종을 따로 보여 준다 */
    bits.push('<span class="lat1">① 관제 수신 지연 <b>' + ack.length + '</b>건' + (aAvg != null ? ' (평균 <b>' + aAvg + 'ms</b>)' : '') + '</span>');
    bits.push('<span class="lat2">② 발언 종료→관제 반영 <b>' + ack2.length + '</b>건' + (bAvg != null ? ' (평균 <b>' + bAvg + 'ms</b> / 최대 ' + bMax + 'ms)' : '') + '</span>');
    if (diagStat.tentatives) bits.push('<span>임시 인식 보존 <b>' + diagStat.tentatives + '</b></span>');
    if (diagStat.gapSuspects) bits.push('<span class="warn">끊김 의심 <b>' + diagStat.gapSuspects + '</b></span>');
    if (diagStat.drops) bits.push('<span>중복/공백 제거 ' + diagStat.drops + '</span>');
    if (diagStat.shortKept) bits.push('<span>단답 보존 <b>' + diagStat.shortKept + '</b></span>');
    box.innerHTML = bits.join('');
  }

  function diagRenderAll() {
    var list = $('#diagList');
    if (!list) return;
    list.innerHTML = diagLog.map(function (e) {
      return '<div class="dg-row dg-' + diagClass(e.ev) + '"><time>' + ms3(e.t) + '</time><b>' + esc(e.ev) + '</b><span>' + esc(e.detail) + '</span></div>';
    }).join('');
    var cnt = $('#diagCount'); if (cnt) cnt.textContent = String(diagLog.length);
    list.scrollTop = list.scrollHeight;
    diagRefreshSummary();
  }

  function diagExport() {
    var g = diagStat.restarts;
    return {
      build: window.__emsBuild, mode: S.mode, room: S.room, micMode: ses.micMode,
      exportedAt: new Date().toISOString(),
      session: { active: ses.active, startedAt: diagStat.sessionAt ? new Date(diagStat.sessionAt).toISOString() : null, seconds: ses.seconds, stt: ses.sttState, note: ses.sttNote },
      summary: {
        speechStarts: diagStat.speech, interims: diagStat.interims, finals: diagStat.finals, flushes: diagStat.flushes,
        drops: diagStat.drops, restarts: g.length,
        avgRestartGapMs: g.length ? Math.round(g.reduce(function (a, b) { return a + b; }, 0) / g.length) : null,
        maxRestartGapMs: g.length ? Math.max.apply(null, g) : null,
        ackCount: diagStat.acks.length,
        avgAckMs: diagStat.acks.length ? Math.round(diagStat.acks.reduce(function (a, b) { return a + b; }, 0) / diagStat.acks.length) : null,
        stage2Count: diagStat.acks2.length,
        avgStage2Ms: diagStat.acks2.length ? Math.round(diagStat.acks2.reduce(function (a, b) { return a + b; }, 0) / diagStat.acks2.length) : null,
        maxStage2Ms: diagStat.acks2.length ? Math.max.apply(null, diagStat.acks2) : null,
        tentatives: diagStat.tentatives, shortKept: diagStat.shortKept,
        gapSuspects: diagStat.gapSuspects
      },
      entries: diagLog.map(function (e) {
        var o = { t: new Date(e.t).toISOString(), ms: e.t, ev: e.ev, detail: e.detail };
        if (e.gap != null) o.gapMs = e.gap;
        if (e.latency != null) o.latencyMs = e.latency;
        if (e.stage2 != null) o.stage2Ms = e.stage2;
        if (e.tentative) o.tentative = 1;
        return o;
      }),
      logs: S.logs.slice(-120).map(function (l) { return { ts: l.ts, speaker: l.speaker, type: l.type, text: l.text, source: l.source, tentative: !!l.tentative, ackAt: l.ackAt || null, cardAckAt: l.cardAckAt || null, speechEndTs: l.speechEndTs || null }; }),
      test: testExport(),
      errors: (window.__errs || []).slice(-30)
    };
  }

  function diagCopy() {
    copyText(JSON.stringify(diagExport(), null, 2), '진단 로그 JSON을 복사했습니다');
  }

  function diagDownload() {
    try {
      var blob = new Blob([JSON.stringify(diagExport(), null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'ems-diag-' + S.room + '-' + new Date().toISOString().slice(11, 19).replace(/:/g, '') + '.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast('진단 JSON 파일을 저장했습니다');
    } catch (e) { toast('JSON 저장 실패 — 복사 버튼을 쓰세요'); }
  }

  function buildMeter() {
    var box = $('#meterBars');
    if (!box) return;
    box.innerHTML = '';
    for (var i = 0; i < METER_BARS; i++) box.appendChild(document.createElement('span'));
  }

  function setMicUi(on) {
    ses.micState = on ? 'on' : 'off';
    renderSessionStates();
  }

  function startMic() {
    if (micStream) return Promise.resolve(micStream);
    if (micPromise) return micPromise;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      ses.micState = 'unsupported';
      renderSessionStates();
      return Promise.reject(new Error('unsupported'));
    }
    traceEvent('mic.request', ses.micMode);
    micPromise = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
      .then(function (stream) {
        micStream = stream;
        traceEvent('mic.on');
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
        micPromise = null;
        return stream;
      }).catch(function (err) {
        micPromise = null;
        ses.micState = 'denied';
        renderSessionStates();
        if (S.mode === 'tablet') {
          var msg = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
            ? '마이크 권한이 차단되었습니다 — 브라우저 설정에서 허용하거나 녹음 파일을 쓰세요'
            : '마이크를 열 수 없습니다 — 녹음 파일을 쓰세요';
          toast(msg);
        }
        throw err;
      });
    return micPromise;
  }

  function stopMic() {
    micPromise = null;
    if (micStream) { micStream.getTracks().forEach(function (t) { t.stop(); }); micStream = null; }
    if (audioCtx) { try { audioCtx.close(); } catch (e) { /* ignore */ } audioCtx = null; }
    analyser = null;
    cancelAnimationFrame(meterRaf);
    ses.micState = 'idle';
    traceEvent('mic.off');
    renderSessionStates();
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
      var md = $('#meterDb'); if (md) md.textContent = (db <= -59 ? '—' : db.toFixed(0)) + ' dB';
      var st = $('#meterState');
      if (st) {
        if (pct > 10) { st.textContent = '수음 중'; st.className = 'meter-state live'; }
        else { st.textContent = micStream ? '무음' : '대기'; st.className = 'meter-state'; }
      }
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

  var recorder = null, recChunks = [], recStartTs = 0, recTimer = null, recUrl = null, recBlob = null;

  function pickMime() {
    if (!window.MediaRecorder) return null;
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < cands.length; i++) if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    return '';
  }

  function startRecording() {
    if (!window.MediaRecorder) { ses.recState = 'unsupported'; renderSessionStates(); return; }
    startMic().then(function (stream) {
      if (recorder && recorder.state === 'recording') return;
      recChunks = [];
      var mime = pickMime();
      try { recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch (e) { ses.recState = 'error'; renderSessionStates(); return; }
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
      recorder.onstop = finishRecording;
      recorder.start(1000);
      recStartTs = Date.now();
      ses.recState = 'recording';
      traceEvent('rec.start', mime || 'default');
      S.rec = { state: 'recording', seconds: 0, stt: ses.sttState };
      send('rec', { rec: S.rec });
      updateRecUi();
      renderSessionStates();
    }).catch(function () { ses.recState = 'error'; renderSessionStates(); });
  }

  function stopRecording() {
    if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (e) { /* ignore */ } }
  }

  function finishRecording() {
    var type = (recorder && recorder.mimeType) || 'audio/webm';
    recBlob = new Blob(recChunks, { type: type });
    var secs = Math.floor((Date.now() - recStartTs) / 1000);
    if (recUrl) URL.revokeObjectURL(recUrl);
    recUrl = URL.createObjectURL(recBlob);
    var audio = $('#recAudio');
    if (audio) { audio.src = recUrl; audio.classList.remove('hidden'); }
    var ext = type.indexOf('mp4') >= 0 ? 'm4a' : type.indexOf('ogg') >= 0 ? 'ogg' : 'webm';
    var dl = $('#recDownload');
    if (dl) { dl.href = recUrl; dl.download = 'ems-rec-' + S.room + '-' + new Date().toISOString().slice(11, 19).replace(/:/g, '') + '.' + ext; dl.classList.remove('hidden'); }
    var info = $('#recInfo');
    if (info) info.textContent = '녹음 완료 · ' + secs + '초 · ' + Math.round(recBlob.size / 1024) + 'KB (' + ext + ')';
    ses.recState = 'done';
    S.rec = { state: 'done', seconds: secs, stt: ses.sttState };
    traceEvent('rec.done', secs + 's');
    send('rec', { rec: S.rec });
    var wb = $('#whisperBtn');
    if (wb) wb.classList.toggle('hidden', !(recBlob && recBlob.size > 1000 && S.ai.key));
    updateRecUi();
    renderSessionStates();
  }

  function updateRecUi() {
    var el = $('#ctrlRec');
    if (!el) return;
    var r = S.rec || { state: 'idle', seconds: 0 };
    var remote = (S.mode === 'control' && S.remoteSession) ? S.remoteSession : null;
    if (remote) {
      if (remote.rec === 'recording') { el.textContent = '녹음 중 ' + fmtDur(remote.seconds || 0); el.className = 'rec-live'; }
      else if (remote.rec === 'error') { el.textContent = '녹음 실패'; el.className = 'rec-live'; }
      else if (remote.active) { el.textContent = '문진 중'; el.className = ''; }
      else if (r.state === 'done') { el.textContent = '완료 · ' + (r.seconds || 0) + '초'; el.className = 'ok'; }
      else { el.textContent = '대기'; el.className = ''; }
    } else if (r.state === 'recording') { el.textContent = '녹음 중 ' + fmtDur(r.seconds || 0); el.className = 'rec-live'; }
    else if (r.state === 'done') { el.textContent = '완료 · ' + (r.seconds || 0) + '초'; el.className = 'ok'; }
    else { el.textContent = '대기'; el.className = ''; }
    var st = $('#ctrlStt');
    if (st) {
      var s = (S.remoteSession && S.mode === 'control') ? S.remoteSession : sessionPublic();
      var map = { on: '변환 중', restart: '재시작 중', off: '대기', error: '중단', unsupported: '미지원', idle: '대기' };
      var head = '';
      if (s && s.active) head = s.rec === 'recording' ? '녹음 중 · ' : s.rec === 'error' ? '문진 중(녹음 실패) · ' : '문진 중 · ';
      st.textContent = head + (map[s && s.stt] || '대기') + (s && s.stt === 'error' && s.sttNote ? ' (' + String(s.sttNote).slice(0, 40) + ')' : '');
      st.title = (s && s.sttNote) || '';
      st.className = (s && s.stt === 'on') ? 'ok' : (s && (s.stt === 'error' || s.rec === 'error')) ? 'rec-live' : '';
    }
  }

  /* ============================================================ STT
     [2026-12-02 수정] 안드로이드 구급태블릿 실기기 증상: 녹음은 되는데 문진로그가 한 줄도 안 생김.
     원인 — 안드로이드 크롬은 마이크를 한 번에 한 API만 쓸 수 있다. getUserMedia(MediaRecorder·음량계)가
     마이크를 잡고 있으면 SpeechRecognition은 소리를 받지 못해 결과를 하나도 내지 않고 조용히 끝난다
     (예외·오류 표시도 없음 → 화면에는 ‘변환 중’만 남음). 이전 코드는 무음(no-speech)을 오류로 보지 않고
     재시작만 반복해서, 실패가 화면에 전혀 드러나지 않았다.
     수정 — ① 마이크 사용 방식을 micMode 로 나눈다: 'stt'(문자 변환 우선, 마이크를 음성인식에만) /
     'both'(녹음+문자 동시, PC·일부 기기) / 'rec'(녹음만). 안드로이드는 'stt'가 기본.
     ② 인식기 재시작은 매번 새 인스턴스로, 모든 오류 코드를 사유와 함께 표시.
     ③ 감시 타이머로 ‘켜져 있는데 결과가 없는’ 상태를 잡아 사유+‘문자 변환 다시 시작’ 버튼을 띄운다.
     ④ 확정 결과가 오지 않는 기기(안드로이드)를 위해, 멈춘 중간 결과(interim)를 1.5초 뒤 문장으로 확정한다. */
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var MIC_STORE = 'ems-mic-mode-v3';
  var recog = null, lastLiveSent = 0;
  var stt = {
    want: false, running: false, fails: 0, speechSeen: false,
    startAt: 0, lastResultAt: 0, lastSpeechAt: 0, lastEndAt: 0, lastAttemptAt: 0,
    restartTimer: null, interim: '', interimAt: 0, recent: [], noticeAt: 0,
    /* [v2.12] 단계 추적용 */
    endReason: '', instStartAt: 0, instGotResult: false, quickEnds: 0,
    audioOn: false, soundOn: false, speechOn: false,
    audioAt: 0, soundAt: 0, speechAt: 0, speechEndAt: 0,
    stage: 'wait', stageAt: 0, stageText: '', flushTimer: null
  };

  /* ============================================================ 현장 상태 분리 (v2.12)
     목소리 유입(SpeechRecognition audio/sound/speech 이벤트 + both/rec 모드 실제 음량)과
     글자 변환(대기 / 임시 인식 중 / 확정 / 중단)을 따로 보여 준다.
     대원이 “말이 마이크에 들어갔는지”와 “글자로 바뀌었는지”를 한눈에 구분하게 한다. */
  var STAGE_LABEL = { wait: '대기', interim: '임시 인식 중', final: '확정', stopped: '중단' };

  function agoText(ts) {
    if (!ts) return '—';
    var d = Date.now() - ts;
    if (d < 0) d = 0;
    if (d < 1000) return (d / 1000).toFixed(1) + '초 전';
    if (d < 60000) return Math.round(d / 1000) + '초 전';
    return Math.round(d / 60000) + '분 전';
  }

  function setTextStage(st, text) {
    if (stt.stage === st && (text == null || text === stt.stageText)) { renderStage(); return; }
    stt.stage = st;
    stt.stageAt = Date.now();
    if (text != null) stt.stageText = String(text || '');
    renderStage();
  }

  function renderStage() {
    if (!$('#voiceStage')) return;
    var active = ses.active;
    var sttOnly = ses.micMode === 'stt';
    var label = active ? (STAGE_LABEL[stt.stage] || '대기') : '대기';
    /* 음성인식이 멈춰도 마지막으로 확정된 문장이 있으면 ‘중단’으로 덮지 않는다 */
    if (active && ses.sttState === 'error' && stt.stage !== 'final' && stt.stage !== 'interim') label = '중단';
    var ts = $('#vsTextState');
    if (ts) {
      ts.textContent = label;
      ts.className = 'vs-text-state ' + (label === '확정' ? 'ok' : label === '임시 인식 중' ? 'live' : label === '중단' ? 'bad' : '');
    }
    var it = $('#vsInterim');
    if (it) {
      var t = stt.interim || (stt.stage === 'final' && stt.stageText ? stt.stageText : '');
      it.textContent = t ? (stt.interim ? '“' + stt.interim + '”' : '확정 “' + t + '”') : (active ? '—' : '문진을 시작하면 글자 변환이 시작됩니다');
      it.className = 'vs-interim' + (stt.interim ? ' live' : '');
    }
    var fa = $('#vsAudio'), fs = $('#vsSound'), fp = $('#vsSpeech');
    if (fa) { fa.textContent = stt.audioOn ? '감지 중' : (stt.audioAt ? '종료' : '—'); fa.parentNode.className = 'vs-chip' + (stt.audioOn ? ' on' : ''); }
    if (fs) { fs.textContent = stt.soundOn ? '소리 있음' : (stt.soundAt ? '조용' : '—'); fs.parentNode.className = 'vs-chip' + (stt.soundOn ? ' on' : ''); }
    if (fp) { fp.textContent = stt.speechOn ? '말하는 중' : (stt.speechAt ? '발화 ' + agoText(stt.speechAt) : '—'); fp.parentNode.className = 'vs-chip' + (stt.speechOn ? ' on' : ''); }
    var f1 = $('#vsFinalCount'); if (f1) f1.textContent = String(diagStat.finals);
    var f2 = $('#vsInterimCount'); if (f2) f2.textContent = String(diagStat.interims);
    var f3 = $('#vsDropCount'); if (f3) f3.textContent = String(diagStat.drops + diagStat.gapSuspects);
    var lv = $('#vsLevel');
    if (lv) {
      if (sttOnly) lv.textContent = '음량계: 음성인식 전용 모드(녹음 없음)';
      else if (ses.micState === 'on' && analyser) lv.textContent = '음량 ' + Math.round(peakVal) + '%';
      else lv.textContent = '음량 —';
    }
    var lw = $('#vsLastVoice');
    if (lw) lw.textContent = '최근 발화 ' + agoText(stt.speechAt || stt.soundAt || stt.audioAt);
  }

  /* 강제 재시작이 침묵 후 첫 발화를 자르지 않게 — 발화가 방금 시작됐으면 건드리지 않는다 */
  function speechJustStarted(winMs) {
    return stt.speechOn || (stt.lastSpeechAt && Date.now() - stt.lastSpeechAt < (winMs || 2000));
  }

  /* 음성 이벤트 공통 처리 — 단계 표시·진단 로그·관제 단계 전송 */
  function voiceEvent(kind, detail) {
    var now = Date.now();
    if (kind === 'audio.start') { stt.audioOn = true; stt.audioAt = now; diagStat.audio++; diagAdd('음성 감지', '오디오 입력 시작(audiostart)'); }
    else if (kind === 'audio.end') { stt.audioOn = false; diagAdd('음성 감지', '오디오 입력 종료(audioend)'); }
    else if (kind === 'sound.start') { stt.soundOn = true; stt.soundAt = now; diagStat.sound++; diagAdd('음성 감지', '소리 감지(soundstart)' + (ses.micMode !== 'stt' ? ' · 음량 ' + Math.round(peakVal) + '%' : '')); }
    else if (kind === 'sound.end') { stt.soundOn = false; diagAdd('음성 감지', '소리 종료(soundend)'); }
    else if (kind === 'speech.start') {
      stt.speechOn = true; stt.speechAt = now; stt.speechEndAt = 0; diagStat.speech++;
      /* 앞 발화의 임시 결과가 남아 있으면 새 발화가 덮어쓰기 전에 확정한다 */
      if (stt.interim && now - stt.interimAt > 250) sttCommitInterim('다음 발화 시작 전');
      diagStat.pendingSpeechAt = now;
      diagAdd('발화 시작', detail || ('음성인식 speechstart' + (ses.micMode !== 'stt' ? ' · 음량 ' + Math.round(peakVal) + '%' : '')));
    } else if (kind === 'speech.end') {
      stt.speechOn = false; stt.speechEndAt = now;
      diagAdd('발화 끝', 'speechend — 400ms 안에 확정이 없으면 임시 문장을 확정');
      scheduleSpeechendFlush();
    }
    setTextStage(stt.stage, null);
    sendStage(/end/.test(kind));   /* 종료 이벤트는 관제에 반드시 반영(감지 중으로 남지 않게) */
  }

  function scheduleSpeechendFlush() {
    clearTimeout(stt.flushTimer);
    var at = stt.speechEndAt || Date.now();
    stt.flushTimer = setTimeout(function () {
      if (!stt.interim) return;
      if (stt.interimAt > at) return;         /* 그 사이 새 결과가 왔으면 그대로 둔다 */
      if (Date.now() - stt.lastResultAt < 320) return;
      sttCommitInterim('발화 끝 400ms');
    }, 400);
  }

  /* 관제 화면에도 같은 단계를 보낸다(초당 4회 제한) */
  var stageSentAt = 0;
  function sendStage(force) {
    if (S.mode !== 'tablet' || !subscribed) return;
    var now = Date.now();
    if (!force && now - stageSentAt < 250) return;
    stageSentAt = now;
    send('stage', {
      stage: {
        active: ses.active, micMode: ses.micMode, stt: ses.sttState, text: stt.stage,
        audio: stt.audioOn, sound: stt.soundOn, speech: stt.speechOn,
        audioAt: stt.audioAt, soundAt: stt.soundAt, speechAt: stt.speechAt,
        interim: String(stt.interim || '').slice(0, 80), finalAt: stt.stage === 'final' ? stt.stageAt : 0,
        level: ses.micMode === 'stt' ? null : Math.round(peakVal), finals: diagStat.finals, interims: diagStat.interims
      }
    });
  }
  var STT_ERR_TEXT = {
    'not-allowed': '음성인식 권한이 차단되었습니다',
    'service-not-allowed': '음성인식 서비스가 차단되었습니다',
    'audio-capture': '마이크를 다른 기능이 쓰고 있어 음성인식을 시작하지 못했습니다',
    'network': '음성인식 서버에 연결하지 못했습니다(사내망·방화벽)',
    'language-not-supported': '한국어 음성인식을 지원하지 않는 브라우저입니다',
    'bad-grammar': '음성인식 문법 오류',
    'aborted': '음성인식이 중단되었습니다'
  };

  function sttErrText(code) { return STT_ERR_TEXT[code] || ('음성인식 오류(' + (code || '알 수 없음') + ')'); }

  function setSttUi(on) {
    ses.sttState = on ? 'on' : (SR ? 'off' : 'unsupported');
    renderSessionStates();
  }

  function showSttAlert(reason) {
    var box = $('#sttAlert');
    if (!box) return;
    var why = $('#sttAlertWhy');
    if (why) why.textContent = reason || '음성인식이 중단되었습니다';
    box.classList.remove('hidden');
    var only = $('#sttOnlyMode');
    if (only) only.classList.toggle('hidden', ses.micMode === 'stt' || !ses.active);
  }

  function hideSttAlert() {
    var box = $('#sttAlert');
    if (box) box.classList.add('hidden');
  }

  function sttFail(reason, fatal) {
    /* 동시 모드에서 ‘마이크 점유’ 성격의 실패일 때만 녹음을 정리하라는 안내를 덧붙인다.
       권한 차단처럼 녹음과 무관한 실패에까지 점유 문구를 붙이면 현장이 혼동한다. */
    var contention = /audio-capture|다른 기능|점유|12초 동안|시작되지 않습니다/.test(reason);
    if (ses.micMode === 'both' && ses.active && contention && String(reason).indexOf('문자 변환 우선으로 계속') < 0) {
      reason = reason + ' — 녹음이 마이크를 점유하고 있습니다. ‘문자 변환 우선으로 계속’을 누르면 녹음만 정리하고 문진은 그대로 이어집니다.';
    }
    traceEvent('stt.fail', reason);
    diagAdd('중단', reason);
    ses.sttState = 'error';
    ses.sttNote = reason;
    setTextStage('stopped', '');
    if (fatal) { stt.want = false; clearTimeout(stt.restartTimer); }
    renderSessionStates();
    showSttAlert(reason);
    if (ses.active && Date.now() - (stt.noticeAt || 0) > 5000) {
      stt.noticeAt = Date.now();
      sttNotice('문자 변환 중단 — ' + reason);
    }
  }

  /* 시스템 안내도 문진로그에 남겨 태블릿·관제가 같은 상태를 본다 */
  function sttNotice(text) {
    addLog({ id: uid(), speaker: '시스템', type: '안내', text: text, ts: Date.now(), source: 'system' }, { broadcast: true });
  }

  /* 확정 문장을 문진로그로 — 같은 문장이 반복 보고되는 기기(안드로이드 누적형 결과)를 걸러 낸다 */
  var COMMIT_HOW = { final: '확정(isFinal)', flush: '중간확정(1.5초 무변화)', speechend: '발화 끝 확정', end: '인식기 종료 시 확정', next: '다음 발화 전 확정', stop: '문진 종료 시 확정' };

  /* [v2.13] 같은 단답이 ‘새 질문 뒤의 정당한 두 번째 답’인지 구분하기 위한 발화 순번.
     sttCommit·직접 입력·Whisper 등 문진로그에 남는 발화마다 1씩 오른다. */
  var utterSeq = 0;

  /* 문장 종료 기준 시각 — 지연 ②(발언 종료 → 관제 반영)의 출발점 */
  function speechEndBase(now) {
    return (stt.speechEndAt && now - stt.speechEndAt < 6000) ? stt.speechEndAt : now;
  }

  /* 중복 판정 — 직전 같은 단답 뒤에 새 질문·다른 발화가 기록됐으면 버리지 않는다(v2.13) */
  function sttDedupeCheck(t, n, now) {
    for (var i = 0; i < stt.recent.length; i++) {
      var p = stt.recent[i];
      /* 짧은 답변(‘네’·‘아니요’)은 15초 동안 같은 문장을 버리면 정당한 두 번째 답까지 사라진다.
         짧은 문장은 3초만 중복으로 본다. */
      var win = p.n.length <= 3 ? 3000 : 15000;
      if (now - p.at > win) continue;
      if (p.n === n) {
        var between = (p.seq == null) ? 0 : (utterSeq - p.seq);
        if (between <= 0) {
          return { drop: true, detail: '“' + t + '” — ' + ((now - p.at) / 1000).toFixed(1) + '초 전 같은 문장' };
        }
        return {
          drop: false, keptAsNew: true,
          detail: '“' + t + '” — 3초 이내지만 사이에 새 발화 ' + between + '건 · 별도 답변으로 보존'
        };
      }
      if (now - p.at < 6000 && p.n.length > 3 && n.indexOf(p.n) === 0 && n.length - p.n.length < 8) {
        return { drop: true, detail: '“' + t + '” — 앞 문장의 누적 결과' };
      }
    }
    return { drop: false };
  }

  function sttCommit(text, how) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    var n = norm(t);
    if (!n) return;
    var now = Date.now();
    var d = sttDedupeCheck(t, n, now);
    if (d.drop) { diagStat.drops++; diagAdd('중복 제거', d.detail); return; }
    if (d.keptAsNew) { diagStat.shortKept = (diagStat.shortKept || 0) + 1; diagAdd('단답 보존', d.detail); }
    var speakEnd = speechEndBase(now);
    stt.recent.push({ n: n, at: now, seq: utterSeq + 1 });
    if (stt.recent.length > 12) stt.recent.shift();
    var id = uid();
    stt.pending = { id: id, text: t, at: now };
    enqueueUtterance(t, { ts: now, source: 'stt', id: id, sttHow: how || 'final', speechEndAt: speakEnd });
    stt.stageText = t;
    diagStat.finals++;
    if (/speechend|발화 끝/.test(COMMIT_HOW[how] || '')) diagStat.flushes++;
    diagAdd('확정', '“' + t + '” · ' + (COMMIT_HOW[how] || how || 'isFinal'));
    /* 발화가 있었는데 확정이 나왔으면 끊김 의심 해제 */
    diagStat.pendingSpeechAt = 0;
    setTextStage('final', t);
    sendStage(true);
  }

  /* [v2.13] 확정되지 않은 임시 문장 — 로그에만 ‘임시 인식’으로 남긴다.
     카드 분석 파이프라인(enqueueUtterance)을 태우지 않으므로 환자카드·Pre-KTAS·사내 보고 초안(메신저·0보)에
     절대 자동 반영되지 않는다. 현장 대원이 로그에서 한 번 눌러 확정하거나 삭제한다. */
  function sttCommitTentative(text, how) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return null;
    var n = norm(t);
    if (!n) return null;
    var now = Date.now();
    var d = sttDedupeCheck(t, n, now);
    if (d.drop) { diagStat.drops++; diagAdd('중복 제거', d.detail, { tentative: 1 }); return null; }
    var speakEnd = speechEndBase(now);
    utterSeq++;
    stt.recent.push({ n: n, at: now, seq: utterSeq });
    if (stt.recent.length > 12) stt.recent.shift();
    var id = uid();
    addLog({
      id: id, speaker: '미상', type: '진술', text: t, ts: now, source: 'stt', viaStt: true,
      tentative: true, interimHow: how || 'end', speechEndTs: speakEnd
    }, { broadcast: true });
    diagStat.tentatives++;
    diagAdd('임시 보존', '“' + t + '” · ' + (COMMIT_HOW[how] || how || 'end') + ' → 카드·보고 초안 미반영(대원 확정 대기)');
    setTextStage('interim', t);
    sendStage(true);
    showTentativeNote();
    return id;
  }

  function tentativeCount() {
    return S.logs.filter(function (l) { return l.tentative; }).length;
  }

  function showTentativeNote() {
    var n = tentativeCount();
    if (!n) return;
    toast('임시 인식 ' + n + '건 — 카드·보고 초안에는 반영되지 않았습니다. 로그에서 [확정] 또는 [삭제]');
  }

  function sttCommitInterim(how) {
    var t = stt.interim;
    stt.interim = ''; stt.interimAt = 0;
    ses.liveBuffer = '';
    showLive('', '');
    if (!t) { renderStage(); return; }
    /* [v2.13] 인식기가 끝나는 순간(onend)·문진 종료 시점에 남은 문장은 확정이 아니다.
       로그에는 ‘임시 인식’으로 보존하고, 카드·보고 초안에는 넣지 않는다. */
    if (how === 'end' || how === 'stop') { sttCommitTentative(t, how); return; }
    sttCommit(t, how || 'flush');
  }

  /* onresult 본체 — 시험 하네스에서도 같은 경로를 호출한다 */
  function sttHandleResult(e) {
    if (!e || !e.results) return;
    var now = Date.now();
    stt.lastResultAt = now;
    stt.lastSpeechAt = now;
    stt.speechSeen = true;
    stt.instGotResult = true;
    var interim = '', finals = [];
    for (var i = e.resultIndex || 0; i < e.results.length; i++) {
      var res = e.results[i];
      if (!res) continue;
      var txt = (res[0] && res[0].transcript ? res[0].transcript : '').trim();
      if (!txt) continue;
      if (res.isFinal) finals.push(txt); else interim += txt + ' ';
    }
    if (interim) {
      stt.interim = interim.trim();
      stt.interimAt = now;
      diagStat.interims++;
      ses.liveBuffer = stt.interim;
      showLive('', stt.interim);
      diagAdd('임시 인식', '“' + stt.interim + '”');
      setTextStage('interim', stt.interim);
      if (now - lastLiveSent > 150) { lastLiveSent = now; send('live', { speaker: '환자', text: stt.interim.slice(0, 120) }); sendStage(); }
    }
    if (finals.length) {
      stt.interim = ''; stt.interimAt = 0;
      ses.liveBuffer = '';
      showLive('', '');
      finals.forEach(function (t) { sttCommit(t, 'final'); });
    }
    renderStage();
  }

  function sttBegin() {
    if (!SR || !stt.want || stt.running) return;
    stt.lastAttemptAt = Date.now();
    stt.endReason = '';
    stt.instGotResult = false;
    var r;
    try { r = new SR(); } catch (e) { sttFail('음성인식을 만들 수 없습니다 — 브라우저를 새로고침하세요', true); return; }
    recog = r;
    r.lang = 'ko-KR';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    traceEvent('stt.begin');
    r.onstart = function () {
      if (r !== recog) return;
      var now = Date.now();
      stt.running = true;
      stt.fails = 0;
      stt.instStartAt = now;
      ses.sttState = 'on';
      ses.sttNote = '';
      stt.startAt = now;
      stt.lastSpeechAt = now;
      hideSttAlert();
      traceEvent('stt.on');
      /* onend → onstart 사이 실제 재시작 공백(ms)을 기록 — ‘말이 빠지는 구간’의 크기 */
      if (stt.lastEndAt) {
        var gap = now - stt.lastEndAt;
        diagStat.restarts.push(gap);
        if (diagStat.restarts.length > 200) diagStat.restarts.shift();
        diagStat.lastGap = gap;
        diagAdd('STT 재시작', '공백 ' + gap + 'ms' + (stt.quickEnds ? ' · 연속 ' + stt.quickEnds + '회' : ''), { gap: gap });
      }
      if (stt.stage !== 'final') setTextStage('wait', '');
      renderStage();
      renderSessionStates();
      sendStage(true);
    };
    /* 목소리 유입 단계 — 소리/발화가 들어왔는지 화면과 진단에 남긴다 */
    r.onaudiostart = function () { if (r !== recog) return; voiceEvent('audio.start'); };
    r.onaudioend = function () { if (r !== recog) return; voiceEvent('audio.end'); };
    r.onsoundstart = function () { if (r !== recog) return; voiceEvent('sound.start'); };
    r.onsoundend = function () { if (r !== recog) return; voiceEvent('sound.end'); };
    r.onspeechstart = function () { if (r !== recog) return; stt.speechSeen = true; stt.lastSpeechAt = Date.now(); voiceEvent('speech.start'); };
    r.onspeechend = function () { if (r !== recog) return; stt.lastSpeechAt = Date.now(); voiceEvent('speech.end'); };
    r.onresult = function (e) {
      if (r !== recog) return;
      sttHandleResult(e);
    };
    r.onerror = function (e) {
      if (r !== recog) return;
      var code = (e && e.error) || '';
      stt.endReason = code;
      traceEvent('stt.error', code);
      if (code === 'no-speech' || code === 'aborted') return;   /* 무음·중단 — onend 에서 재시작 */
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        sttFail('음성인식 권한이 차단되었습니다 — 주소창 자물쇠에서 마이크를 허용하세요', true);
        return;
      }
      if (code === 'audio-capture') {
        sttFail('마이크를 다른 기능(녹음)이 쓰고 있어 음성인식을 시작하지 못했습니다', false);
        return;
      }
      if (code === 'network') {
        sttFail('음성인식 서버에 연결하지 못했습니다(사내망·방화벽) — 다시 시도합니다', false);
        return;
      }
      sttFail(sttErrText(code), false);
    };
    r.onend = function () {
      if (r !== recog) return;
      stt.running = false;
      stt.lastEndAt = Date.now();
      diagStat.lastEndAt = stt.lastEndAt;
      diagStat.ends++;
      traceEvent('stt.end', stt.endReason || 'normal');
      /* 인식기가 끝나기 전에 받아 둔 임시 문장은 여기서 바로 확정한다(새 인스턴스가 덮어쓰기 전에) */
      if (stt.interim) sttCommitInterim('end');
      clearTimeout(stt.flushTimer);
      /* 짧게 끝나고 결과도 없이 반복되면 재시작 폭주를 막기 위해 간격을 늘린다 */
      var lived = Date.now() - (stt.instStartAt || 0);
      if (lived < 700 && !stt.instGotResult) stt.quickEnds++;
      else stt.quickEnds = 0;
      diagAdd('STT 종료', (stt.endReason || '정상/무음') + ' · ' + lived + 'ms 유지' + (stt.instGotResult ? ' · 결과 있음' : ' · 결과 없음'));
      if (!stt.want) {
        if (ses.sttState !== 'error') setSttUi(false);
        /* 방금 확정된 문장이 있으면 ‘대기’로 되돌려 현장이 확정 여부를 놓치지 않게 한다 */
        if (!stt.stageAt || Date.now() - stt.stageAt > 2000) setTextStage('wait', '');
        return;
      }
      if (ses.sttState !== 'error') {
        ses.sttState = 'restart';
        renderSessionStates();
      }
      clearTimeout(stt.restartTimer);
      var reason = stt.endReason;
      /* 정상 종료(no-speech·aborted·이벤트 없음)는 음성이 끊긴 직후이므로 최소 지연으로 다시 켠다.
         이전에는 250~1050ms 공백이 생겨 침묵 후 첫 발화가 잘렸다. */
      var delay = (!reason || reason === 'no-speech' || reason === 'aborted') ? 40 : 250;
      if (stt.quickEnds >= 3) delay = Math.min(1500, 250 * stt.quickEnds);
      diagAdd('STT 재시작 예정', '+' + delay + 'ms' + (reason ? ' · ' + reason : ' · 정상 종료'));
      stt.restartTimer = setTimeout(sttBegin, delay);
    };
    try { r.start(); } catch (err) {
      stt.running = false;
      stt.fails++;
      diagAdd('STT 시작 실패', (err && err.name) || '오류');
      if (stt.fails > 6) {
        sttFail('음성인식을 시작할 수 없습니다 (' + ((err && err.name) || '오류') + ') — ‘문자 변환 다시 시작’을 누르세요', false);
        stt.fails = 0;
        return;
      }
      clearTimeout(stt.restartTimer);
      stt.restartTimer = setTimeout(sttBegin, 400);
    }
  }

  function startStt() {
    if (!SR) {
      ses.sttState = 'unsupported';
      ses.sttNote = '이 브라우저는 음성인식을 지원하지 않습니다 — 녹음 후 Whisper로 변환하세요';
      diagAdd('음성인식 미지원', ses.sttNote);
      renderSessionStates();
      showSttAlert(ses.sttNote);
      setTextStage('stopped', '');
      return;
    }
    traceEvent('stt.start', ses.micMode);
    stt.want = true;
    stt.fails = 0;
    stt.speechSeen = false;
    stt.interim = ''; stt.interimAt = 0; stt.recent = [];
    stt.lastResultAt = 0;
    stt.startAt = Date.now();
    stt.lastAttemptAt = 0;
    stt.endReason = '';
    stt.quickEnds = 0;
    stt.audioOn = stt.soundOn = stt.speechOn = false;
    stt.audioAt = stt.soundAt = stt.speechAt = stt.speechEndAt = 0;
    stt.stage = 'wait'; stt.stageText = ''; stt.stageAt = Date.now();
    diagAdd('음성인식 시작', micModeLabel(ses.micMode) + (S.mode === 'tablet' ? '' : ' · ' + S.mode));
    renderStage();
    sttBegin();
  }

  function sttRestartNow(silent) {
    clearTimeout(stt.restartTimer);
    var old = recog;
    recog = null;
    stt.running = false;
    if (stt.interim) sttCommitInterim('end');
    if (old) { try { old.abort ? old.abort() : old.stop(); } catch (e) { /* ignore */ } }
    if (!silent) stt.want = true;
    stt.fails = 0;
    stt.instGotResult = false;
    stt.interim = ''; stt.interimAt = 0;
    ses.sttState = SR ? 'off' : 'unsupported';
    sttBegin();
  }

  /* ‘문자 변환 다시 시작’ 버튼 */
  function restartStt() {
    hideSttAlert();
    ses.sttNote = '';
    sttRestartNow();
    renderSessionStates();
  }

  /* [v2.11] ‘문자 변환 우선으로 계속’ — 세션과 기존 로그를 끊지 않고
     녹음(마이크 점유)만 정리한 뒤 stt 모드로 즉시 이어서 문진을 계속한다. */
  function continueSttOnly() {
    hideSttAlert();
    ses.sttNote = '';
    if (!ses.active) {
      setMicMode('stt');
      return;
    }
    if (ses.micMode !== 'stt') {
      ses.micMode = 'stt';
      try { localStorage.setItem(MIC_STORE, 'stt'); } catch (e) { /* ignore */ }
      renderMicMode();
    }
    stopRecording();
    setTimeout(stopMic, 60);
    setTimeout(function () {
      if (!ses.active) return;
      sttRestartNow();
      renderSessionStates();
      send('session', { session: sessionPublic() });
    }, 320);
    traceEvent('stt.continue.sttonly');
    sttNotice('녹음만 정리하고 ‘문자 변환 우선’으로 계속합니다 — 문진 세션과 기존 로그는 그대로입니다.');
    renderSessionStates();
    toast('문자 변환 우선으로 계속합니다');
  }

  function stopStt() {
    stt.want = false;
    stt.running = false;
    clearTimeout(stt.restartTimer);
    clearTimeout(stt.flushTimer);
    var old = recog;
    recog = null;
    if (old) { try { old.abort ? old.abort() : old.stop(); } catch (e) { /* ignore */ } }
    traceEvent('stt.stop');
    diagAdd('음성인식 중지', '사용자/세션 종료');
    stt.interim = ''; stt.interimAt = 0;
    ses.sttState = SR ? 'off' : 'unsupported';
    ses.sttNote = '';
    ses.liveBuffer = '';
    stt.audioOn = stt.soundOn = stt.speechOn = false;
    showLive('', '');
    hideSttAlert();
    setTextStage('wait', '');
    renderSessionStates();
    sendStage(true);
  }

  /* 700ms 감시 — 중간 결과 확정 / 끊긴 인식기 재시작 / ‘결과 없음’ 감지
     [v2.12] 12초 무응답으로 무조건 오류·재시작하던 것을 고침:
       · 소리만 있고 결과가 없으면(마이크 점유 의심)만 사유를 띄운다.
       · 그냥 조용했을 뿐이면 45초까지 기다렸다가 **경고 없이 조용히 재순환**한다.
       · 발화가 방금 시작됐으면(2초 이내) 절대 건드리지 않는다 — 침묵 후 첫 발화를 자르지 않게. */
  function sttTick() {
    if (!ses.active) return;
    /* 임시 결과 확정 — 짧은 답변은 더 빨리 확정해 다음 발화에 덮이지 않게 한다 */
    if (stt.interim && Date.now() - stt.interimAt > interimQuietMs()) sttCommitInterim('flush');
    /* 발화가 있었는데 확정 없이 다음 발화가 시작된 경우 — 끊긴 지점 후보 */
    if (diagStat.pendingSpeechAt && stt.speechOn && Date.now() - diagStat.pendingSpeechAt > 2500 && !stt.interim) {
      diagStat.gapSuspects++;
      diagAdd('끊김 의심', '발화 후 2.5초 안에 확정·임시 결과 없음 — 재시작 공백 또는 인식 누락');
      diagStat.pendingSpeechAt = 0;
    }
    if (!stt.want || ses.sttState === 'error') return;
    var now = Date.now();
    if (!stt.running) {
      /* 시작 신호를 받지 못한 채로 계속 다시 만들지 않도록 3초 간격을 둔다 */
      if (now - stt.lastAttemptAt > 3000) {
        stt.fails++;
        if (stt.fails > 8) sttFail('음성인식이 시작되지 않습니다 — 녹음이 마이크를 쓰고 있다면 ‘문자 변환 우선으로 계속’을 누르세요', true);
        else sttBegin();
      }
      return;
    }
    if (speechJustStarted(2000)) return;   /* 방금 말이 시작됐으면 재시작 금지 */
    var ref = Math.max(stt.lastResultAt, stt.lastSpeechAt, stt.startAt);
    var silentFor = now - ref;
    if (silentFor > 12000) {
      var sound = ses.micState === 'on' ? peakVal : 0;
      if (sound > 10) {
        diagAdd('중단', '마이크 음량은 있는데 12초간 결과 없음 — 녹음 점유 의심');
        sttFail('마이크는 소리를 받고 있는데 음성인식 결과가 없습니다 — 녹음이 마이크를 점유하고 있을 수 있습니다', false);
        sttRestartNow();
      } else if (silentFor > 45000) {
        /* 조용했을 뿐 — 오류로 표시하지 않고 조용히 새 인식기로 바꾼다 */
        diagAdd('STT 재순환', '45초 무음 — 오류 아님, 경고 없이 재시작');
        sttRestartNow(true);
      }
    }
  }

  /* 짧은 답변일수록 빨리 확정: 500ms(1~5자) ~ 1.2초(20자 이상) */
  function interimQuietMs() {
    var n = norm(stt.interim || '').length;
    return clamp(60 * n, 500, 1200);
  }

  var liveTimer = null;
  function showLive(speaker, text) {
    var box = S.mode === 'control' ? $('#ctrlLive') : $('#tabletLive');
    if (!box) return;
    clearTimeout(liveTimer);
    if (!text) { box.innerHTML = ''; return; }
    box.innerHTML = '<b>' + esc(speaker || '음성인식 중') + '</b><span>' + esc(text) + '</span>';
    liveTimer = setTimeout(function () { box.innerHTML = ''; }, 5000);
  }

  /* ============================================================ 세션 */
  function micModeLabel(m) {
    return m === 'stt' ? '문자 변환 우선' : m === 'rec' ? '녹음만' : '녹음+문자 동시';
  }

  function loadMicMode() {
    var saved = null;
    try { saved = localStorage.getItem(MIC_STORE); } catch (e) { /* ignore */ }
    if (saved === 'stt' || saved === 'both' || saved === 'rec') ses.micMode = saved;
    else ses.micMode = platform() === 'android' ? 'stt' : 'both';
  }

  function renderMicMode() {
    $$('.mic-chip').forEach(function (b) {
      var on = b.getAttribute('data-mic') === ses.micMode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var hint = $('#micModeHint');
    if (!hint) return;
    if (ses.micMode === 'stt') hint.textContent = '마이크를 음성인식에만 씁니다 — 녹음 파일은 남지 않습니다. 안드로이드 권장.';
    else if (ses.micMode === 'rec') hint.textContent = '녹음만 합니다 — 문자 변환 없이, API 키가 있으면 종료 후 Whisper로 변환합니다.';
    else hint.textContent = platform() === 'android'
      ? '안드로이드는 녹음과 음성인식이 마이크를 동시에 쓸 수 없어 문자 변환이 안 될 수 있습니다.'
      : '녹음과 음성인식을 동시에 씁니다.';
  }

  function setMicMode(m) {
    var next = (m === 'both' || m === 'rec') ? m : 'stt';
    if (next === ses.micMode) return;
    ses.micMode = next;
    try { localStorage.setItem(MIC_STORE, next); } catch (e) { /* ignore */ }
    renderMicMode();
    if (ses.active) applyInputMode();
    toast('마이크 사용: ' + micModeLabel(next));
  }

  /* 모드를 바꾸면 마이크 점유를 정리하고 새 방식으로 다시 시작한다 */
  function applyInputMode() {
    if (!ses.active) return;
    ses.sttNote = '';
    hideSttAlert();
    if (ses.micMode === 'stt') {
      stopRecording();
      stopMic();
      startStt();
    } else if (ses.micMode === 'rec') {
      stopStt();
      startMic().then(function () { startRecording(); }).catch(function () { /* startMic 가 안내 */ });
    } else {
      startMic().then(function () { startRecording(); }).catch(function () { /* startMic 가 안내 */ });
      if (!stt.running) startStt();
    }
    renderSessionStates();
  }

  function startSession() {
    if (ses.active) return;
    ses.active = true;
    traceEvent('session.start', ses.micMode);
    diagStat.sessionAt = Date.now();
    diagAdd('세션 시작', micModeLabel(ses.micMode) + ' · ' + (S.mode === 'tablet' ? '태블릿' : '관제'));
    ses.startedAt = Date.now();
    ses.seconds = 0;
    ses.sttNote = '';
    ses.liveBuffer = '';
    S.lastProvisional = '';
    hideSttAlert();
    var btn = $('#sessionStart'); if (btn) btn.disabled = true;
    var stop = $('#sessionStop'); if (stop) stop.disabled = false;
    var timer = $('#sessionTimer'); if (timer) timer.classList.add('rec');
    var micFail = function () {
      /* 녹음용 마이크가 막혀도 문자 변환이 돌고 있으면 중단으로 표시하지 않는다 */
      if (stt.running || ses.sttState === 'on') return;
      if (ses.sttState === 'idle' || ses.sttState === 'off') {
        ses.sttState = 'error';
        ses.sttNote = '마이크를 열 수 없습니다 — 녹음 파일을 쓰거나 ‘문자 변환 우선’으로 바꾸세요';
        renderSessionStates();
        showSttAlert(ses.sttNote);
      }
    };
    if (ses.micMode === 'stt') {
      /* 마이크를 녹음이 차지하지 않도록 getUserMedia 를 아예 열지 않는다 */
      startStt();
    } else if (ses.micMode === 'rec') {
      startMic().catch(micFail);
      startRecording();
    } else {
      startMic().catch(micFail);
      startRecording();
      startStt();
      if (platform() === 'android') toast('안드로이드는 녹음과 음성인식을 동시에 못 씁니다 — 문자 변환이 안 되면 ‘문자 변환 우선으로 계속’');
    }
    scheduleProvisional();
    ses.timer = setInterval(function () {
      ses.seconds = Math.floor((Date.now() - ses.startedAt) / 1000);
      var el = $('#sessionTimer');
      if (el) el.textContent = fmtDur(ses.seconds) + ' · 제한 없음';
      if (ses.recState === 'recording' && S.rec) { S.rec.seconds = ses.seconds; }
    }, 500);
    clearInterval(ses.sttTimer);
    ses.sttTimer = setInterval(sttTick, 700);
    renderSessionStates();
    renderStage();
    send('session', { session: sessionPublic() });
  }

  function stopSession() {
    if (!ses.active) return;
    ses.active = false;
    traceEvent('session.stop');
    diagAdd('세션 종료', '문진 종료 · 경과 ' + fmtDur(ses.seconds));
    clearInterval(ses.timer);
    clearInterval(ses.sttTimer);
    clearInterval(provisionalTimer);
    if (stt.interim) sttCommitInterim('stop');   /* 종료 직전까지 말한 중간 결과를 잃지 않게 */
    stopStt();
    stopRecording();
    var btn = $('#sessionStart'); if (btn) btn.disabled = false;
    var stop = $('#sessionStop'); if (stop) stop.disabled = true;
    var timer = $('#sessionTimer'); if (timer) timer.classList.remove('rec');
    setTimeout(function () { stopMic(); }, 400);
    renderSessionStates();
    send('session', { session: sessionPublic() });
    toast('문진을 종료했습니다' + (ses.micMode === 'stt' ? ' — 문자 변환 결과는 문진로그에 남아 있습니다' : ' — 녹음 파일은 아래에서 재생·저장할 수 있습니다'));
  }

  function renderSessionStates() {
    var map = {
      mic: { on: '수음 중', off: '대기', denied: '권한 차단', unsupported: '미지원', idle: '대기' }[ses.micState] || '대기',
      rec: { recording: '녹음 중', done: '완료', error: '실패', unsupported: '미지원', idle: '대기' }[ses.recState] || '대기',
      stt: { on: '변환 중', restart: '재시작 중', off: '대기', error: '중단', unsupported: '미지원', idle: '대기' }[ses.sttState] || '대기'
    };
    var sttOnly = ses.micMode === 'stt';
    var set = function (id, v, cls) {
      var el = $('#' + id); if (!el) return;
      var b = el.querySelector('b'); if (b) b.textContent = v;
      el.className = 'st ' + (cls || '');
    };
    set('stMic', sttOnly ? (ses.active ? '음성인식 전용' : '대기') : map.mic, sttOnly ? (ses.active ? 'ok' : '') : ses.micState === 'on' ? 'ok' : ses.micState === 'denied' ? 'bad' : '');
    set('stRec', sttOnly && ses.active ? '안 함' : map.rec, sttOnly ? '' : ses.recState === 'recording' ? 'live' : ses.recState === 'done' ? 'ok' : ses.recState === 'error' ? 'bad' : '');
    set('stStt', map.stt, ses.sttState === 'on' ? 'ok' : ses.sttState === 'error' ? 'bad' : ses.sttState === 'restart' ? 'live' : '');
    set('stAi', S.ai.busy ? (S.ai.key ? '분석 중' : '기본 규칙 모드로 기록 중') : !S.ai.key ? '기본 규칙 모드' : S.ai.state === 'error' ? '오류 · 규칙' : 'OpenAI', S.ai.busy ? 'live' : S.ai.state === 'error' ? 'bad' : 'ok');
    var note = $('#sessionNote');
    if (note) {
      if (ses.active && ses.sttState === 'error') note.textContent = '문자 변환 중단 (' + (ses.sttNote || '음성인식 오류') + ')' + (ses.recState === 'recording' ? ' — 녹음은 계속되고 있습니다.' : '') + ' 위 사유를 확인하고 ‘문자 변환 다시 시작’을 누르세요.';
      else if (ses.active && sttOnly) note.textContent = '음성인식 전용 모드 — 마이크를 문자 변환에만 씁니다(녹음 파일은 남지 않습니다). 안드로이드는 녹음과 음성인식이 마이크를 동시에 쓸 수 없습니다. 녹음이 필요하면 위 ‘녹음+문자 동시’로 바꾸세요.';
      else if (ses.active && ses.micMode === 'rec' && ses.recState === 'recording') note.textContent = '녹음 전용 모드 — 문자 변환 없이 녹음합니다. API 키가 있으면 종료 후 Whisper로 변환할 수 있습니다.';
      else if (ses.active && ses.recState === 'recording') note.textContent = '녹음 중 · 문자 변환 중 — 문장이 끝날 때마다 카드와 관제가 갱신됩니다. ‘문진 종료’까지 제한 없이 이어집니다.';
      else if (ses.active && (ses.micState === 'denied' || ses.recState === 'error')) note.textContent = '마이크 권한이 차단되어 녹음·문자 변환이 불가합니다 — 녹음 파일 선택, 직접 입력 또는 시연으로 기록할 수 있습니다.';
      else if (ses.active) note.textContent = '문진 중 · 마이크/녹음 상태를 확인하세요. 직접 입력·시연으로도 기록할 수 있습니다.';
      else if (ses.recState === 'done') note.textContent = '문진 종료 · 녹음 완료. API 키가 있으면 Whisper로 전체 문자 변환을 할 수 있습니다.';
      else note.textContent = '‘문진 시작’을 누르면 녹음과 한국어 음성인식이 시작됩니다. 30초 제한 없이 ‘문진 종료’까지 이어집니다.';
    }
    updateRecUi();
    renderStage();
    if (S.mode === 'tablet') {
      clearTimeout(sessionSendTimer);
      sessionSendTimer = setTimeout(function () {
        if (subscribed) send('session', { session: sessionPublic() });
      }, 300);
    }
  }

  var sessionSendTimer = null;

  /* 관제 화면의 4단계(음성 감지 → 임시 → 확정 → 관제 도착) */
  function renderCtrlStage() {
    if (S.mode !== 'control') return;
    var s = S.remoteStage || {};
    var lbl = function (id, v, cls) {
      var el = $('#' + id); if (!el) return;
      el.textContent = v;
      el.className = 'cs-val ' + (cls || '');
    };
    var t = { wait: '대기', interim: '임시 인식 중', final: '확정', stopped: '중단' }[s.text] || '대기';
    lbl('ctrlVsAudio', s.active ? (s.audio ? '감지 중' : (s.audioAt ? '종료' : '—')) : '—', s.audio ? 'on' : '');
    lbl('ctrlVsSound', s.active ? (s.sound ? '소리 있음' : '조용') : '—', s.sound ? 'on' : '');
    lbl('ctrlVsSpeech', s.active ? (s.speech ? '말하는 중' : (s.speechAt ? agoText(s.speechAt) : '—')) : '—', s.speech ? 'on' : '');
    lbl('ctrlVsText', s.active ? t : '대기', t === '확정' ? 'ok' : t === '임시 인식 중' ? 'live' : t === '중단' ? 'bad' : '');
    var it = $('#ctrlVsInterim');
    if (it) it.textContent = s.interim ? '“' + s.interim + '”' : '—';
    var ar = $('#ctrlVsArrive');
    if (ar) {
      var rx = S.rxLog;
      ar.textContent = rx ? (fmtTime(rx.at) + ' · 지연 ' + Math.max(0, rx.at - (rx.ts || rx.at)) + 'ms') : '—';
    }
    var g = $('#ctrlVsGap');
    if (g) g.textContent = diagStat.lastGap == null ? '—' : diagStat.lastGap + ' ms';
  }

  function renderRemoteSession() {
    if (S.mode !== 'control') return;
    var s = S.remoteSession;
    var el = $('#ctrlStt');
    if (el && s) {
      var m = { on: '변환 중', restart: '재시작 중', off: '대기', error: '중단', unsupported: '미지원', idle: '대기' };
      var head = s.active ? (s.rec === 'recording' ? '녹음 중 · ' : s.micMode === 'stt' ? '문진 중 · ' : '문진 중 · ') : '';
      el.textContent = head + (m[s.stt] || '대기') + (s.stt === 'error' && s.sttNote ? ' (' + String(s.sttNote).slice(0, 40) + ')' : '');
      el.title = s.sttNote || '';
      el.className = s.stt === 'on' ? 'ok' : s.stt === 'error' ? 'rec-live' : '';
    }
  }

  /* ============================================================ Whisper */
  async function transcribeBlob(blob, name) {
    if (!S.ai.key) { toast('OpenAI API 키를 설정하면 Whisper로 변환할 수 있습니다'); return null; }
    var fd = new FormData();
    fd.append('file', blob, name || 'audio.webm');
    fd.append('model', 'whisper-1');
    fd.append('language', 'ko');
    var res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + S.ai.key },
      body: fd
    });
    if (!res.ok) {
      var t = ''; try { t = await res.text(); } catch (e) { /* ignore */ }
      throw new Error('Whisper HTTP ' + res.status + ' ' + t.slice(0, 140));
    }
    var j = await res.json();
    return String((j && j.text) || '').trim();
  }

  function showWhisper(text, label) {
    S.whisper = text;
    var info = $('#fileWhisperInfo');
    if (info) info.textContent = label + ' · ' + text.length + '자';
    var note = $('#sessionNote');
    if (note) note.textContent = label + ' 완료 — ' + text.slice(0, 160) + (text.length > 160 ? '…' : '');
    toast(label + ' 완료 — 문진에 반영합니다');
  }

  function splitSentences(t) {
    return String(t).replace(/([.?!])\s+/g, '$1\n').split(/\n+/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 1; });
  }

  function isDuplicateText(t) {
    var n = norm(t);
    return S.logs.some(function (l) {
      var m = norm(l.text);
      return m === n || (m.length > 8 && (m.indexOf(n) >= 0 || n.indexOf(m) >= 0));
    });
  }

  async function applyWhisperTranscript(text, label) {
    var parts = splitSentences(text);
    var added = 0;
    for (var i = 0; i < parts.length; i++) {
      if (isDuplicateText(parts[i])) continue;
      await new Promise(function (resolve) { enqueueUtterance(parts[i], {}); setTimeout(resolve, 300); });
      added++;
    }
    toast(label + ' · ' + added + '문장을 문진에 반영했습니다');
  }

  async function whisperRecording() {
    if (!recBlob) { toast('녹음 파일이 없습니다'); return; }
    var info = $('#recInfo');
    if (info) info.textContent = 'Whisper 변환 중…';
    try {
      var t = await transcribeBlob(recBlob, 'ems-rec-' + S.room + '.webm');
      if (!t) { toast('변환된 문장이 없습니다'); return; }
      showWhisper(t, 'Whisper 녹음 변환');
      await applyWhisperTranscript(t, 'Whisper');
    } catch (e) {
      toast('Whisper 변환 실패: ' + (e.message || e));
      if (info) info.textContent = 'Whisper 변환 실패 — ' + (e.message || e);
    }
  }

  async function whisperFile(file) {
    if (!file) { toast('파일을 먼저 선택하세요'); return; }
    var info = $('#fileWhisperInfo');
    if (info) info.textContent = 'Whisper 변환 중…';
    try {
      var t = await transcribeBlob(file, file.name || 'audio');
      if (!t) { toast('변환된 문장이 없습니다'); return; }
      showWhisper(t, 'Whisper 파일 변환');
      await applyWhisperTranscript(t, 'Whisper');
    } catch (e) {
      if (info) info.textContent = 'Whisper 변환 실패 — ' + (e.message || e);
      toast('Whisper 변환 실패: ' + (e.message || e));
    }
  }

  /* ============================================================ 데모/시험 */
  var DEMO = [
    { text: '예순세 살이고 숨이 가빠요', speaker: '환자' },
    { text: '가슴이 아프세요?', speaker: '대원' },
    { text: '아니요, 가슴은 안 아픈데 숨이 가빠요', speaker: '환자' },
    { text: '10분 전부터 시작됐어요', speaker: '환자' },
    { text: '63세시고, 숨이 가쁘셔서 신고하신 거죠?', speaker: '대원' },
    { text: '네', speaker: '환자' },
    { text: '혈압 150에 95, 산소포화도 93% 확인', speaker: '대원' },
    { text: '아 63세가 아니라 64세래요', speaker: '환자' }
  ];

  /* [v2.11] 화자를 넘기지 않고 자동 판별을 시험하는 시나리오 */
  var DEMO_V211 = [
    '가슴이 아프세요?',
    '아니요.',
    '근데 아까부터 숨이 좀 차요.',
    '가슴은 안 아프고 숨이 차다는 말씀이시죠?',
    '환자 의식 명료합니다',
    '부르면 잠깐 눈을 떴다가 다시 잠듭니다',
    '환자 의식 명료합니다'
  ];

  function renderDemoButtons() {
    var box = $('#demoBtns');
    if (box) {
      box.innerHTML = DEMO.map(function (d, i) {
        return '<button type="button" class="btn" data-idx="' + i + '"><b>' + (i + 1) + ' · ' + esc(d.speaker) + '</b>' + esc(d.text) + '</button>';
      }).join('');
    }
    var box2 = $('#demoBtns211');
    if (box2) {
      box2.innerHTML = DEMO_V211.map(function (t, i) {
        return '<button type="button" class="btn" data-idx211="' + i + '"><b>' + (i + 1) + ' · 자동 판별</b>' + esc(t) + '</button>';
      }).join('');
    }
  }

  function runDemo(i) {
    var d = DEMO[i];
    if (!d) return;
    enqueueUtterance(d.text, { speaker: d.speaker });
  }

  function runDemo211(i) {
    var t = DEMO_V211[i];
    if (!t) return;
    enqueueUtterance(t, {});
  }

  var autoRunning = false;
  function runDemoAuto(list, pick, btnSel, doneMsg) {
    if (autoRunning) return;
    autoRunning = true;
    var btn = $(btnSel);
    if (btn) btn.disabled = true;
    var i = 0;
    var next = function () {
      if (i >= list.length) {
        autoRunning = false;
        if (btn) btn.disabled = false;
        toast(doneMsg);
        return;
      }
      pick(i++);
      setTimeout(next, 1900);
    };
    next();
  }

  /* ============================================================ 10문장 시험 모드 (v2.12)
     실기기 시험에서 모드별로 ‘관제에 몇 문장이 떴는지, 어떤 문장이 빠졌는지, 숫자·부정이
     카드에 반영됐는지, 녹음이 남았는지’를 한 화면에서 확인·복사한다.
     · 자동 대조: 각 대본 줄의 필수 키워드가 문진로그(음성 유입분)에 있는지로 판정.
     · 수동 대조: 대원이 ‘직접 확인’을 체크한 줄만 수신으로 인정. */
  var TEST_SCRIPT = [
    { n: 1, text: '가슴이 아프세요?', tag: '질문', must: [['가슴'], ['아프세요', '아프신가요', '아프십니까', '아픈가요']] },
    { n: 2, text: '아니요.', tag: '부정 단답', short: ['아니요', '아뇨', '아니', '아니에요', '아닙니다', '아니예요'] },
    { n: 3, text: '10분 전부터 숨이 좀 차요.', tag: '숫자·증상', must: [['10분', '십분', '열분'], ['숨']] },
    { n: 4, text: '63세예요.', tag: '숫자(나이)', must: [['63세', '63살', '예순세']], not: ['아니라', '아니고', '아니에요'] },
    { n: 5, text: '혈압 150에 95, 산소포화도 93이에요.', tag: '활력징후', must: [['150'], ['95'], ['93']] },
    { n: 6, text: '가슴은 안 아프고 숨만 차다는 말씀이시죠?', tag: '복창', must: [['가슴'], ['안 아프', '안아프', '아프지 않'], ['숨']] },
    { n: 7, text: '네.', tag: '긍정 단답', short: ['네', '예', '응', '맞아요', '맞습니다', '그래요'] },
    { n: 8, text: '부르면 잠깐 눈을 떴다가 다시 잠들어요.', tag: '의식 관찰', any: ['부르면', '눈을 떴다가', '눈을 뜨', '혼미', '기면', '몽롱'] },
    { n: 9, text: '아 63세가 아니라 64세래요.', tag: '정정', must: [['63세', '63살'], ['64세', '64살']] },
    { n: 10, text: '지금은 좀 괜찮아요.', tag: '추가 진술', must: [['괜찮', '좋아', '나아']] }
  ];

  var testRun = {
    run: false, startedAt: 0, endedAt: 0, mode: '', baseline: null,
    logs: [], manual: {}, manualMode: false, report: null, lastRenderAt: 0
  };

  function testNorm(t) { return norm(t); }

  function testLineHit(item, text) {
    var n = testNorm(text);
    if (!n) return false;
    if (item.not && item.not.some(function (w) { return n.indexOf(testNorm(w)) >= 0; })) return false;
    if (item.short) return item.short.some(function (w) { return n === testNorm(w); });
    if (item.any) return item.any.some(function (w) { return n.indexOf(testNorm(w)) >= 0; });
    if (item.must) return item.must.every(function (group) { return group.some(function (w) { return n.indexOf(testNorm(w)) >= 0; }); });
    /* 키워드가 없으면 문자 2-gram 유사도로 보조 판정 */
    return testScore(item.text, text) >= 0.62;
  }

  function testScore(a, b) {
    var x = testNorm(a), y = testNorm(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    var grams = {};
    for (var i = 0; i < x.length - 1; i++) grams[x.substr(i, 2)] = 1;
    var keys = Object.keys(grams);
    if (!keys.length) return x === y ? 1 : 0;
    var hit = 0;
    keys.forEach(function (g) { if (y.indexOf(g) >= 0) hit++; });
    return hit / keys.length;
  }

  var testRenderTimer = null;
  function testOnLog(entry) {
    if (!testRun.run || S.mode !== 'tablet') return;
    if (!entry || entry.speaker === '시스템' || !entry.viaStt) return;
    /* [v2.13] 임시 인식(미확정)은 시험 리포트의 ‘맞은 문장’으로 세지 않는다 */
    if (entry.tentative) return;
    testRun.logs.push({ id: entry.id, text: entry.text, ts: entry.ts, type: entry.type, speaker: entry.speaker });
    clearTimeout(testRenderTimer);
    testRenderTimer = setTimeout(function () { testRender(); }, 350);
  }

  function testRows() {
    var used = {};
    return TEST_SCRIPT.map(function (item) {
      var best = null;
      testRun.logs.forEach(function (l, i) {
        if (used[i]) return;
        if (!testLineHit(item, l.text)) return;
        var sc = testScore(item.text, l.text);
        if (!best || sc > best.score) best = { i: i, log: l, score: sc };
      });
      if (best) used[best.i] = 1;
      var manual = !!testRun.manual[item.n];
      var status = manual ? 'manual' : best ? 'auto' : 'missing';
      return { item: item, hit: best ? best.log : null, score: best ? best.score : 0, manual: manual, status: status };
    });
  }

  function testSym(name) {
    var s = (S.card.symptoms || []).filter(function (x) { return x.name === name; })[0];
    return s ? s.status : '';
  }

  function testChestState() {
    var s = testSym('흉통/가슴 답답함');
    return s === 'absent' ? '없음' : s === 'present' ? '있음' : '미확인';
  }

  function testStats() {
    var b = testRun.baseline || {};
    var rest = diagStat.restarts.slice(b.restarts || 0);
    var acks = diagStat.acks.slice(b.acks || 0);
    var acks2 = diagStat.acks2.slice(b.acks2 || 0);
    return {
      logsTotal: b.logs != null ? Math.max(0, S.logs.length - b.logs) : S.logs.length,
      sttLogs: testRun.logs.length,
      speech: diagStat.speech - (b.speech || 0),
      finals: diagStat.finals - (b.finals || 0),
      restarts: rest.length,
      avgGap: rest.length ? Math.round(rest.reduce(function (a, c) { return a + c; }, 0) / rest.length) : null,
      maxGap: rest.length ? Math.max.apply(null, rest) : null,
      acks: acks.length,
      avgAck: acks.length ? Math.round(acks.reduce(function (a, c) { return a + c; }, 0) / acks.length) : null,
      /* [v2.13] 지연 ② — 발언 종료 → 관제 카드·로그 반영 */
      acks2: acks2.length,
      avgStage2: acks2.length ? Math.round(acks2.reduce(function (a, c) { return a + c; }, 0) / acks2.length) : null,
      maxStage2: acks2.length ? Math.max.apply(null, acks2) : null,
      tentatives: (diagStat.tentatives || 0) - (b.tentatives || 0),
      drops: diagStat.drops - (b.drops || 0),
      gapSuspects: diagStat.gapSuspects - (b.gapSuspects || 0)
    };
  }

  function testCompute() {
    var rows = testRows();
    var matched = rows.filter(function (r) { return r.status !== 'missing'; }).length;
    var missing = rows.filter(function (r) { return r.status === 'missing'; }).map(function (r) { return r.item; });
    var negRow = rows[1] || null;
    var negHit = negRow && negRow.status !== 'missing';
    var chest = testChestState();
    var readbackHit = rows[5] && rows[5].status !== 'missing';
    var negVerdict = negHit && chest === '없음' ? '일치'
      : negHit && chest === '미확인' ? '부정 수신·카드 미반영'
        : !negHit && chest === '미확인' ? '미확인 유지(정상)'
          : !negHit && chest === '없음' && readbackHit ? '복창·긍정으로 확인(단답 누락)'
            : '확인 필요';
    var recOn = ses.micMode !== 'stt';
    var checks = [
      {
        label: '부정 답변 “아니요”', expected: '흉통 없음으로 기록',
        actual: (negHit ? '수신됨 · 흉통 ' : '미수신 · 흉통 ') + chest,
        verdict: negVerdict
      },
      { label: '나이', expected: '64세(정정 반영)', actual: S.card.age ? S.card.age + '세' : '미확인', verdict: String(S.card.age) === '64' ? '일치' : !S.card.age ? '미확인' : '불일치' },
      { label: '경과', expected: '10분 전', actual: S.card.onset || '미확인', verdict: /10\s*분/.test(S.card.onset || '') ? '일치' : '미확인' },
      { label: '혈압', expected: '150 / 95', actual: (S.card.sys || '—') + ' / ' + (S.card.dia || '—'), verdict: String(S.card.sys) === '150' && String(S.card.dia) === '95' ? '일치' : '확인 필요' },
      { label: '산소포화도', expected: '93%', actual: S.card.spo2 ? S.card.spo2 + '%' : '미확인', verdict: String(S.card.spo2) === '93' ? '일치' : '미확인' },
      { label: '의식', expected: '재평가 필요(잠들었다가 깸)', actual: (S.card.conversation && S.card.conversation.state === 'reassess') ? '재평가 필요' : S.card.avpu ? 'AVPU ' + S.card.avpu : '미확인', verdict: (S.card.conversation && S.card.conversation.state === 'reassess') ? '일치' : '확인 필요' },
      { label: '짧은 답변 2건(“아니요”·“네”)', expected: '2건 모두 문진로그', actual: [rows[1], rows[6]].filter(function (r) { return r && r.status !== 'missing'; }).length + ' / 2', verdict: [rows[1], rows[6]].every(function (r) { return r && r.status !== 'missing'; }) ? '일치' : '누락 있음' }
    ];
    var stats = testStats();
    return {
      build: window.__emsBuild, mode: ses.micMode, modeLabel: micModeLabel(ses.micMode),
      startedAt: testRun.startedAt, endedAt: testRun.endedAt || Date.now(),
      elapsed: Math.max(0, Math.round(((testRun.endedAt || Date.now()) - testRun.startedAt) / 1000)),
      manualMode: testRun.manualMode,
      expected: TEST_SCRIPT.length, matched: matched, missing: missing,
      rows: rows, checks: checks, stats: stats,
      chest: chest, negHit: !!negHit,
      rec: {
        exists: !!(recBlob && recBlob.size > 0), mode: ses.micMode,
        state: ses.recState, seconds: (S.rec && S.rec.seconds) || 0,
        kb: recBlob ? Math.round(recBlob.size / 1024) : 0, playable: !!recUrl,
        note: !recOn ? '문자 변환 우선 모드 — 설계상 녹음 파일 없음'
          : recBlob ? '녹음 파일 있음 · 재생 가능'
            : ses.recState === 'recording' ? '녹음 중 — 문진 종료 후 파일 생성' : '녹음 파일 없음'
      }
    };
  }

  function testReportText(r) {
    r = r || testCompute();
    var L = [];
    L.push('[구급문진 v2.13 · 10문장 시험 리포트]');
    L.push('일시 ' + fmtTime(r.startedAt) + '~' + fmtTime(r.endedAt) + ' (' + r.elapsed + '초) · 모드 ' + r.modeLabel + (r.manualMode ? ' · 수동 대조' : ' · 자동 대조'));
    L.push('');
    L.push('① 관제에 뜬 문장: ' + r.matched + ' / ' + r.expected + '  (음성 문진로그 ' + r.stats.sttLogs + '건 / 전체 로그 ' + r.stats.logsTotal + '건)');
    L.push('② 빠진 문장: ' + (r.missing.length ? r.missing.map(function (m) { return '#' + m.n + ' ' + m.text; }).join(' / ') : '없음'));
    L.push('③ 숫자·부정 표현 확인:');
    r.checks.forEach(function (c) { L.push('   - ' + c.label + ': 기대 ' + c.expected + ' / 실제 ' + c.actual + ' → ' + c.verdict); });
    L.push('④ 녹음: ' + r.rec.note + (r.rec.exists ? ' (' + r.rec.seconds + '초, ' + r.rec.kb + 'KB, 재생 ' + (r.rec.playable ? '가능' : '불가') + ')' : ''));
    L.push('');
    L.push('단계: 발화 ' + r.stats.speech + '회 · 확정 ' + r.stats.finals + ' · 재시작 ' + r.stats.restarts + '회' + (r.stats.avgGap != null ? ' (평균 ' + r.stats.avgGap + 'ms / 최대 ' + r.stats.maxGap + 'ms)' : ''));
    L.push('지연 ① 관제 수신(확정→관제 도착): ' + r.stats.acks + '건' + (r.stats.avgAck != null ? ' · 평균 ' + r.stats.avgAck + 'ms' : ''));
    L.push('지연 ② 발언 종료→관제카드 반영: ' + r.stats.acks2 + '건' + (r.stats.avgStage2 != null ? ' · 평균 ' + r.stats.avgStage2 + 'ms / 최대 ' + r.stats.maxStage2 + 'ms' : ''));
    L.push('임시 인식(미확정 보존) ' + r.stats.tentatives + '건 · 끊김 의심 ' + r.stats.gapSuspects + ' · 중복/공백 제거 ' + r.stats.drops + ' · 콘솔 오류 ' + ((window.__errs || []).length) + '건');
    return L.join('\n');
  }

  function testExport() {
    if (!testRun.startedAt) return null;
    var r = testRun.report || testCompute();
    return {
      mode: r.mode, modeLabel: r.modeLabel, startedAt: new Date(r.startedAt).toISOString(), endedAt: new Date(r.endedAt).toISOString(),
      matched: r.matched, expected: r.expected, manualMode: r.manualMode,
      missing: r.missing.map(function (m) { return m.n + '. ' + m.text; }),
      checks: r.checks, stats: r.stats, rec: r.rec,
      latency: { controlReceiveMs: r.stats.avgAck, speechEndToCardMs: r.stats.avgStage2, speechEndToCardMaxMs: r.stats.maxStage2, samples: { stage1: r.stats.acks, stage2: r.stats.acks2 } },
      rows: r.rows.map(function (x) { return { n: x.item.n, text: x.item.text, status: x.status, heard: x.hit ? x.hit.text : null, score: Math.round(x.score * 100) / 100 }; })
    };
  }

  function testRowHtml(r) {
    var st = r.status;
    var badge = st === 'auto' ? '자동 일치' : st === 'manual' ? '직접 확인' : '누락';
    var heard = r.hit ? ' · “' + esc(r.hit.text) + '”' : '';
    return '<div class="ts-row ' + st + '">' +
      '<span class="ts-n">' + r.item.n + '</span>' +
      '<div class="ts-main"><b>' + esc(r.item.text) + '</b><small>' + esc(r.item.tag) + '</small></div>' +
      '<span class="ts-badge ' + st + '">' + badge + heard + '</span>' +
      '<label class="ts-manual"><input type="checkbox" data-test-manual="' + r.item.n + '"' + (r.manual ? ' checked' : '') + '> 직접 확인</label>' +
      '</div>';
  }

  function testRender() {
    var box = $('#testScript');
    var rep = $('#testReport');
    var cnt = $('#testCount');
    var stt = $('#testState');
    if (!box) return;
    var rows = testRows();
    var ok = rows.filter(function (r) { return r.status !== 'missing'; }).length;
    if (cnt) cnt.textContent = ok + ' / ' + TEST_SCRIPT.length;
    if (stt) {
      stt.textContent = testRun.run ? '시험 중 · ' + micModeLabel(ses.micMode) : (testRun.report ? '리포트 있음 · ' + testRun.report.matched + '/' + testRun.report.expected : '대기');
      stt.className = 'hint ' + (testRun.run ? 'live' : '');
    }
    box.innerHTML = rows.map(testRowHtml).join('');
    if (testRun.report && !testRun.run) {
      var r = testRun.report;
      var checks = r.checks.map(function (c) {
        var cls = c.verdict === '일치' ? 'ok' : /미확인|확인 필요|누락/.test(c.verdict) ? 'warn' : 'bad';
        return '<div class="tr-chk ' + cls + '"><span>' + esc(c.label) + '</span><em>' + esc(c.expected) + '</em><b>' + esc(c.actual) + '</b><i>' + esc(c.verdict) + '</i></div>';
      }).join('');
      rep.innerHTML =
        '<div class="tr-head"><b>① 관제에 뜬 문장 ' + r.matched + ' / ' + r.expected + '</b><span>음성 로그 ' + r.stats.sttLogs + '건 · 전체 ' + r.stats.logsTotal + '건</span></div>' +
        '<div class="tr-miss"><b>② 빠진 문장</b> ' + (r.missing.length ? r.missing.map(function (m) { return '<span class="tr-miss-item">#' + m.n + ' ' + esc(m.text) + '</span>'; }).join(' ') : '<span class="ok">없음</span>') + '</div>' +
        '<div class="tr-checks"><b>③ 숫자·부정 표현</b>' + checks + '</div>' +
        '<div class="tr-rec"><b>④ 녹음</b> ' + esc(r.rec.note) + (r.rec.exists ? ' · ' + r.rec.seconds + '초 · ' + r.rec.kb + 'KB · 재생 ' + (r.rec.playable ? '가능' : '불가') : '') + '</div>' +
        '<div class="tr-stage">발화 ' + r.stats.speech + ' · 확정 ' + r.stats.finals + ' · 재시작 ' + r.stats.restarts + (r.stats.avgGap != null ? ' (평균 ' + r.stats.avgGap + 'ms / 최대 ' + r.stats.maxGap + 'ms)' : '') + ' · 끊김 의심 ' + r.stats.gapSuspects + '</div>' +
        '<div class="tr-lat">' +
          '<span class="lat1">① <b>관제 수신 지연</b> ' + r.stats.acks + '건' + (r.stats.avgAck != null ? ' · 평균 <b>' + r.stats.avgAck + 'ms</b>' : ' · —') + '</span>' +
          '<span class="lat2">② <b>발언 종료 → 관제카드 반영</b> ' + r.stats.acks2 + '건' + (r.stats.avgStage2 != null ? ' · 평균 <b>' + r.stats.avgStage2 + 'ms</b> / 최대 ' + r.stats.maxStage2 + 'ms' : ' · —') + '</span>' +
          (r.stats.tentatives ? '<span class="tent">임시 인식 ' + r.stats.tentatives + '건</span>' : '') +
        '</div>';
    } else {
      rep.innerHTML = '';
    }
  }

  function testStart() {
    if (testRun.run) return;
    testRun.run = true;
    testRun.startedAt = Date.now();
    testRun.endedAt = 0;
    testRun.mode = ses.micMode;
    testRun.logs = [];
    testRun.manual = {};
    testRun.report = null;
    testRun.baseline = {
      logs: S.logs.length, finals: diagStat.finals, speech: diagStat.speech,
      restarts: diagStat.restarts.length, acks: diagStat.acks.length,
      acks2: diagStat.acks2.length, tentatives: diagStat.tentatives || 0,
      drops: diagStat.drops, gapSuspects: diagStat.gapSuspects
    };
    diagAdd('시험 시작', '10문장 · ' + micModeLabel(ses.micMode));
    var panel = $('#testPanel'); if (panel) panel.open = true;
    if (!ses.active) startSession();
    testRender();
    toast('10문장 시험을 시작했습니다 — 대본을 읽어 주세요');
  }

  function testStop() {
    if (!testRun.run) { toast('진행 중인 시험이 없습니다'); return; }
    testRun.run = false;
    testRun.endedAt = Date.now();
    if (stt.interim) sttCommitInterim('stop');
    testRun.report = testCompute();
    diagAdd('시험 종료', testRun.report.matched + '/' + testRun.report.expected + ' · 빠진 ' + testRun.report.missing.length);
    testRender();
    toast('시험 리포트를 만들었습니다 — ' + testRun.report.matched + '/' + testRun.report.expected);
  }

  function testCopy() {
    var r = testRun.report || testCompute();
    if (!testRun.startedAt) { toast('먼저 시험을 시작하세요'); return; }
    copyText(testReportText(r), '시험 리포트를 복사했습니다');
  }

  function testToggleManual(n, on) {
    testRun.manual[n] = !!on;
    testRun.manualMode = Object.keys(testRun.manual).some(function (k) { return testRun.manual[k]; });
    if (testRun.report && !testRun.run) testRun.report = testCompute();
    testRender();
  }

  /* ============================================================ 설정/방 */
  function setRoom(room) {
    room = String(room || '').replace(/\D/g, '').slice(0, 4);
    if (room.length !== 4) { toast('방 코드는 숫자 4자리입니다'); var ri = $('#roomInput'); if (ri) ri.value = S.room; return; }
    if (room === S.room && subscribed) { updateUrl(); return; }
    S.room = room;
    var ri2 = $('#roomInput'); if (ri2) ri2.value = room;
    var pr = $('#pairRoom'); if (pr) pr.textContent = room;
    var cr = $('#ctrlRoom'); if (cr) cr.textContent = room;
    $$('.room-slot').forEach(function (el) { el.textContent = room; });
    S.logs = []; S.seen = {};
    S.history = []; S.recheck = []; S.manualLevel = null; S.aiHints = [];
    S.card = emptyCard(); S.cardUpdated = 0;
    renderAllLogs();
    loadPersist();
    loadReport();
    renderTabletCard([]);
    renderControlCard([]);
    refreshTriage();
    updateUrl();
    connect();
    toast('방 ' + room + '으로 연결합니다');
  }

  function persist() {
    if (S.mode !== 'tablet') return;
    try {
      localStorage.setItem('ems-v2:' + S.room, JSON.stringify({
        card: S.card, logs: S.logs.slice(-100), history: S.history.slice(-80), recheck: S.recheck,
        manualLevel: S.manualLevel, cardUpdated: S.cardUpdated, savedAt: Date.now()
      }));
    } catch (e) { /* ignore */ }
  }

  function loadPersist() {
    if (S.mode !== 'tablet') return;
    try {
      var raw = localStorage.getItem('ems-v2:' + S.room);
      if (!raw) return;
      var d = JSON.parse(raw);
      if (!d) return;
      if (d.card) { S.card = normalizeCard(d.card); S.cardUpdated = d.cardUpdated || 0; }
      if (Array.isArray(d.logs)) {
        S.logs = []; S.seen = {};
        d.logs.forEach(function (l) { if (l && l.id && l.text) { S.logs.push(l); S.seen[l.id] = 1; } });
      }
      if (Array.isArray(d.history)) S.history = d.history;
      if (Array.isArray(d.recheck)) S.recheck = d.recheck;
      S.manualLevel = d.manualLevel || null;
    } catch (e) { /* ignore */ }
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
      } else throw new Error('no qr');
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
    } else {
      renderTabletCard([]);
      renderAllLogs();
    }
    refreshTriage();
    renderReports();
    renderStage();
    renderCtrlStage();
    testRender();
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
    $('#roomRand').addEventListener('click', function () { setRoom(String(Math.floor(1000 + Math.random() * 9000))); });

    $('#copyCtrl').addEventListener('click', function () { copyText(pageUrl('control'), '관제 PC 링크를 복사했습니다'); });
    $('#copyTablet').addEventListener('click', function () { copyText(pageUrl('tablet'), '태블릿 링크를 복사했습니다'); });
    $('#copyTablet2').addEventListener('click', function () { copyText(pageUrl('tablet'), '태블릿 링크를 복사했습니다'); });
    $('#qrCtrl').addEventListener('click', function () { openQr('관제 PC 접속 QR · 방 ' + S.room, pageUrl('control')); });
    $('#qrTablet').addEventListener('click', function () { openQr('태블릿 접속 QR · 방 ' + S.room, pageUrl('tablet')); });
    $('#qrTablet2').addEventListener('click', function () { openQr('태블릿 접속 QR · 방 ' + S.room, pageUrl('tablet')); });
    $('#qrClose').addEventListener('click', function () { $('#qrModal').classList.add('hidden'); });
    $('#qrModal').addEventListener('click', function (e) { if (e.target === this) this.classList.add('hidden'); });
    $('#qrCopy').addEventListener('click', function () { copyText(qrUrlText, '링크를 복사했습니다'); });

    $('#settingsBtn').addEventListener('click', showSettings);
    $('#aiModeBadge').addEventListener('click', showSettings);
    $('#settingsClose').addEventListener('click', hideSettings);
    $('#settingsModal').addEventListener('click', function (e) { if (e.target === this) hideSettings(); });
    $('#keySave').addEventListener('click', saveKey);
    $('#keyDelete').addEventListener('click', deleteKey);
    $('#keyTest').addEventListener('click', testKey);
    $('#keyToggle').addEventListener('click', function () {
      var inp = $('#apiKeyInput');
      inp.type = inp.type === 'password' ? 'text' : 'password';
      this.textContent = inp.type === 'password' ? '보기' : '숨기기';
    });
    $('#keyReplace').addEventListener('click', function () {
      $('#keySavedRow').classList.add('hidden');
      $('#apiKeyInput').focus();
    });
    $('#modelSelect').addEventListener('change', function () {
      S.ai.model = this.value;
      try { localStorage.setItem(MODEL_STORE, this.value); } catch (e) { /* ignore */ }
      toast('모델: ' + this.value);
    });

    // 세션
    $('#sessionStart').addEventListener('click', startSession);
    $('#sessionStop').addEventListener('click', stopSession);
    $('#whisperBtn').addEventListener('click', whisperRecording);

    // 마이크 사용 방식 / 문자 변환 다시 시작
    $$('.mic-chip').forEach(function (b) {
      b.addEventListener('click', function () { setMicMode(b.getAttribute('data-mic')); });
    });
    var retry = $('#sttRetry');
    if (retry) retry.addEventListener('click', function () {
      if (!ses.active) { toast('먼저 ‘문진 시작’을 누르세요'); return; }
      restartStt();
      toast('문자 변환을 다시 시작했습니다');
    });
    var only = $('#sttOnlyMode');
    if (only) only.addEventListener('click', continueSttOnly);

    $('#fileInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      S.file = f;
      var url = URL.createObjectURL(f);
      $('#filePlayWrap').classList.remove('hidden');
      $('#fileAudio').src = url;
      $('#fileName').textContent = f.name + ' · ' + Math.round(f.size / 1024) + 'KB';
      $('#fileAudio').play().catch(function () {});
      var info = $('#fileWhisperInfo');
      if (info) info.textContent = S.ai.key ? '이 파일을 Whisper로 문자 변환할 수 있습니다.' : 'API 키가 없으면 문자 변환 없이 재생만 됩니다.';
    });
    $('#fileWhisper').addEventListener('click', function () { whisperFile(S.file); });

    $('#manualInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('#manualSend').click(); });
    $('#manualSend').addEventListener('click', function () {
      var v = $('#manualInput').value.trim();
      if (!v) return;
      enqueueUtterance(v, {});
      $('#manualInput').value = '';
    });

    var dbtns = $('#demoBtns');
    if (dbtns) dbtns.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-idx]');
      if (!b) return;
      runDemo(+b.dataset.idx);
    });
    var dbtns2 = $('#demoBtns211');
    if (dbtns2) dbtns2.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-idx211]');
      if (!b) return;
      runDemo211(+b.dataset.idx211);
    });
    $('#demoAuto').addEventListener('click', function () {
      runDemoAuto(DEMO, runDemo, '#demoAuto', 'v2 시연 완료 — 관제 PC를 확인하세요');
    });
    var da211 = $('#demoAuto211');
    if (da211) da211.addEventListener('click', function () {
      runDemoAuto(DEMO_V211, runDemo211, '#demoAuto211', 'v2.11 시나리오 완료 — 화자·의식 표시를 확인하세요');
    });

    $('#logClear').addEventListener('click', function () { clearLogs(false); toast('로그를 비웠습니다'); });

    // 로그 화자 수정 · 임시 인식 확정/삭제
    document.addEventListener('click', function (e) {
      var tb = e.target.closest('button[data-tent]');
      if (tb) {
        var tid = tb.getAttribute('data-log');
        if (tb.getAttribute('data-tent') === 'ok') confirmTentative(tid);
        else deleteTentative(tid);
        return;
      }
      var b = e.target.closest('button[data-flip]');
      if (b) { openLogSpeakerPick(b.getAttribute('data-flip')); return; }
      var pick = e.target.closest('button[data-setspk]');
      if (pick) {
        var row = pick.closest('.line');
        if (row) setLogSpeaker(row.getAttribute('data-log'), pick.getAttribute('data-setspk'));
        return;
      }
      if (!e.target.closest('.spk-pick')) closePendingPicks();
      var rx = e.target.closest('button[data-recheck]');
      if (rx) {
        S.recheck = S.recheck.filter(function (r) { return r.id !== rx.getAttribute('data-recheck'); });
        renderRecheck();
        broadcastCard();
      }
      var sym = e.target.closest('button[data-sym]');
      if (sym) {
        var name = sym.getAttribute('data-sym');
        S.card.symptoms = S.card.symptoms.filter(function (s) { return s.name !== name; });
        S.card.updatedAt = Date.now(); S.cardUpdated = S.card.updatedAt;
        renderTabletCard([]); renderControlCard([]);
        refreshTriage(); broadcastCard(); persist();
      }
    });

    // 카드 입력
    var fieldMap = { '#f-age': 'age', '#f-sex': 'sex', '#f-onset': 'onset', '#f-sys': 'sys', '#f-dia': 'dia', '#f-pulse': 'pulse', '#f-rr': 'rr', '#f-spo2': 'spo2', '#f-temp': 'temp', '#f-glucose': 'glucose', '#f-pain': 'pain', '#f-avpu': 'avpu', '#f-gcs': 'gcs', '#f-transport': 'transport' };
    var manualStarts = {};
    function commitManual(k) {
      if (manualStarts[k] === undefined) return;
      if (String(manualStarts[k]) !== String(S.card[k])) {
        addHistory(k, manualStarts[k], S.card[k], '대원 직접 입력', 'manual');
        renderHistory();
        renderControlCard([]);
      }
      delete manualStarts[k];
    }
    Object.keys(fieldMap).forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      var k = fieldMap[sel];
      el.addEventListener('focus', function () { manualStarts[k] = S.card[k]; });
      el.addEventListener('input', function () {
        if (!validValue(k, el.value)) { if (el.value !== '') toast('값 범위를 확인하세요'); }
        if (String(S.card[k]) !== String(el.value)) {
          S.card[k] = el.value;
          S.card.updatedAt = Date.now(); S.cardUpdated = S.card.updatedAt;
          if (k !== 'transport') refreshTriage();
          broadcastCard(); renderControlCard([]); persist();
        }
      });
      el.addEventListener('change', function () { S.card[k] = el.value; commitManual(k); persist(); });
      el.addEventListener('blur', function () { commitManual(k); });
    });
    var memoStart = null;
    $('#f-memo').addEventListener('focus', function () { memoStart = S.card.memo; });
    $('#f-memo').addEventListener('input', function () {
      S.card.memo = this.value;
      S.card.updatedAt = Date.now(); S.cardUpdated = S.card.updatedAt;
      broadcastCard(); renderControlCard([]); persist();
    });
    $('#f-memo').addEventListener('blur', function () {
      if (memoStart !== null && String(memoStart) !== String(S.card.memo)) {
        addHistory('memo', memoStart, S.card.memo, '대원 직접 입력', 'manual');
        renderHistory(); renderControlCard([]);
      }
      memoStart = null;
      persist();
    });
    $('#symptomInput').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var v = this.value.trim();
      if (!v) return;
      setSymptom(v, 'present', '대원 직접 입력');
      S.card.updatedAt = Date.now(); S.cardUpdated = S.card.updatedAt;
      this.value = '';
      renderTabletCard([]); renderControlCard([]); refreshTriage(); broadcastCard(); persist();
    });

    $('#cardReset').addEventListener('click', function () {
      if (!confirm('이 방의 환자카드·로그·이력을 모두 지우고 새 환자로 시작할까요?')) return;
      S.card = emptyCard(); S.history = []; S.recheck = []; S.manualLevel = null; S.aiHints = [];
      S.cardUpdated = Date.now();
      applyCard(S.card, { ts: S.cardUpdated });
      refreshTriage(); broadcastCard(); persist();
      toast('새 환자로 초기화했습니다');
    });

    // 수동 확정
    function applyManual(level) {
      S.manualLevel = level ? Number(level) : null;
      refreshTriage();
      send('manual', { level: S.manualLevel, by: S.mode });
      broadcastCard();
      renderTabletCard([]); renderControlCard([]);
      toast(S.manualLevel ? levelTitle(S.manualLevel) + '(으)로 수동 확정했습니다' : '수동 확정을 해제했습니다');
    }
    $('#manualApply').addEventListener('click', function () { applyManual($('#manualLevel').value); });
    $('#manualClear').addEventListener('click', function () { applyManual(null); });
    $('#ctrlManualApply').addEventListener('click', function () { applyManual($('#ctrlManualLevel').value); });
    $('#ctrlManualClear').addEventListener('click', function () { applyManual(null); });

    // 관제
    $('#ctrlCopyLog').addEventListener('click', function () {
      var text = S.logs.map(function (l) { return '[' + fmtTime(l.ts) + '] ' + l.speaker + '/' + (l.tentative ? '임시 인식(미확정)' : l.type) + ': ' + l.text; }).join('\n');
      if (!text) return toast('복사할 로그가 없습니다');
      copyText(text, '문진 로그를 복사했습니다');
    });
    $('#ctrlCsv').addEventListener('click', function () {
      if (!S.logs.length) return toast('저장할 로그가 없습니다');
      var rows = [['시각', '화자', '유형', '발화']];
      S.logs.forEach(function (l) { rows.push([fmtTime(l.ts), l.speaker, l.type || '', l.text]); });
      var csv = '\ufeff' + rows.map(function (r) { return r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(','); }).join('\r\n');
      var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'ems-log-' + S.room + '-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    });
    $('#ctrlClear').addEventListener('click', function () { clearLogs(false); });
    $('#ctrlCardCopy').addEventListener('click', function () {
      copyText(buildCardSummary('store'), '환자카드를 복사했습니다');
    });
    $('#ctrlFull').addEventListener('click', function () {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () {});
    });

    // ---- 사내 보고: 접수 입력 ----
    function intakeChanged() {
      if (S.reports.zero.dirty && S.reports.zero.text) S.reports.zero.text = syncZeroFixedLines(S.reports.zero.text);
      renderReports();
      persistReport();
    }
    var intakeMap = { '#in-site': 'site', '#in-location': 'location', '#in-detail': 'detail', '#in-title': 'title', '#in-smell': 'smell', '#in-grade': 'grade', '#in-area': 'area', '#in-org': 'org', '#in-name': 'name', '#in-contact': 'contact', '#in-ppe': 'ppe', '#in-hospital': 'hospital', '#in-etc': 'etc' };
    Object.keys(intakeMap).forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      el.addEventListener('input', function () { S.intake[intakeMap[sel]] = el.value; intakeChanged(); });
      el.addEventListener('change', function () { S.intake[intakeMap[sel]] = el.value; intakeChanged(); });
    });
    $('#in-receivedAt').addEventListener('change', function () {
      var d = new Date(this.value);
      if (!isNaN(d.getTime())) { S.intake.receivedAt = d.getTime(); intakeChanged(); }
    });
    $('#in-now').addEventListener('click', function () {
      S.intake.receivedAt = Date.now();
      intakeChanged();
      toast('접수 시각을 지금으로 고정했습니다');
    });
    $('#in-content').addEventListener('input', function () {
      S.intake.content = this.value;
      S.intake.contentDirty = true;
      intakeChanged();
    });
    $('#in-contentReset').addEventListener('click', function () {
      S.intake.contentDirty = false;
      S.intake.content = autoContent();
      intakeChanged();
      toast('카드 내용으로 다시 채웠습니다');
    });
    $('#in-external').addEventListener('change', function () {
      S.intake.external = this.checked;
      intakeChanged();
    });

    // ---- 보고서 탭 ----
    $$('.rtab').forEach(function (b) {
      b.addEventListener('click', function () {
        $$('.rtab').forEach(function (x) { x.classList.toggle('active', x === b); });
        var tab = b.getAttribute('data-rtab');
        $('#pane-zero').classList.toggle('hidden', tab !== 'zero');
        $('#pane-msg').classList.toggle('hidden', tab !== 'msg');
      });
    });

    // ---- 문자 0보 ----
    $('#zeroCopy').addEventListener('click', function () { copyReport('zero'); });
    $('#zeroReset').addEventListener('click', function () { S.reports.zero.dirty = false; S.reports.zero.text = ''; renderReports(); persistReport(); toast('0보 초안을 카드 기준으로 되돌렸습니다'); });
    $('#zeroText').addEventListener('input', function () {
      S.reports.zero.dirty = true;
      S.reports.zero.text = this.value;
      renderReports(); persistReport();
    });
    $('#zeroAuto').addEventListener('change', function () {
      S.reports.zero.auto = this.checked;
      if (this.checked) { S.reports.zero.dirty = false; S.reports.zero.text = ''; }
      renderReports(); persistReport();
    });

    // ---- 사내메신저 ----
    $('#msgCopy').addEventListener('click', function () { copyReport('msg'); });
    $('#msgReset').addEventListener('click', function () { S.reports.msg.dirty = false; S.reports.msg.text = ''; renderReports(); persistReport(); toast('메신저 초안을 접수 내용 기준으로 되돌렸습니다'); });
    $('#msgText').addEventListener('input', function () {
      S.reports.msg.dirty = true;
      S.reports.msg.text = this.value;
      renderReports(); persistReport();
    });
    $('#msgAuto').addEventListener('change', function () {
      S.reports.msg.auto = this.checked;
      if (this.checked) { S.reports.msg.dirty = false; S.reports.msg.text = ''; }
      renderReports(); persistReport();
    });

    $$('input[data-group]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var g = cb.getAttribute('data-group');
        var k = cb.getAttribute('data-key');
        if (!S.reportGroups[g]) S.reportGroups[g] = {};
        S.reportGroups[g][k] = cb.checked;
        saveGroups();
        renderReports();
        persistReport();
      });
    });

    window.addEventListener('online', function () { if (!subscribed) connect(); });
    window.addEventListener('offline', function () { setConn('off'); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && !subscribed) connect();
      if (document.visibilityState === 'visible' && S.mode === 'control') send('request-state', {});
    });

    bindV212();
  }

  /* v2.12 UI — 진단 로그 · 10문장 시험 · 관제 단계 */
  function bindV212() {
    var dc = $('#diagCopy'); if (dc) dc.addEventListener('click', diagCopy);
    var dd = $('#diagDownload'); if (dd) dd.addEventListener('click', diagDownload);
    var dcl = $('#diagClear'); if (dcl) dcl.addEventListener('click', function () {
      diagLog = [];
      diagStat.restarts = []; diagStat.acks = []; diagStat.acks2 = []; diagStat.lastGap = null;
      diagStat.finals = 0; diagStat.interims = 0; diagStat.speech = 0; diagStat.drops = 0; diagStat.gapSuspects = 0;
      diagRenderAll();
      renderStage();
      toast('진단 로그를 비웠습니다');
    });
    var ts = $('#testStart'); if (ts) ts.addEventListener('click', testStart);
    var te = $('#testStop'); if (te) te.addEventListener('click', testStop);
    var tc = $('#testCopy'); if (tc) tc.addEventListener('click', testCopy);
    var tj = $('#testJson'); if (tj) tj.addEventListener('click', testDownload);
    var box = $('#testScript');
    if (box) box.addEventListener('change', function (e) {
      var cb = e.target.closest('input[data-test-manual]');
      if (!cb) return;
      testToggleManual(Number(cb.getAttribute('data-test-manual')), cb.checked);
    });
  }

  function testDownload() {
    if (!testRun.startedAt) { toast('먼저 시험을 시작하세요'); return; }
    var r = testRun.report || testCompute();
    try {
      var blob = new Blob([JSON.stringify({ text: testReportText(r), data: testExport() }, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'ems-test-' + r.mode + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '') + '.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast('시험 리포트 JSON을 저장했습니다');
    } catch (e) { toast('JSON 저장 실패 — 복사 버튼을 쓰세요'); }
  }

  /* ============================================================ PWA */
  var installEvt = null;
  function isStandalone() {
    try {
      if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
      if (window.matchMedia && window.matchMedia('(display-mode: fullscreen)').matches) return true;
    } catch (e) { /* ignore */ }
    return window.navigator.standalone === true;
  }
  function platform() {
    var ua = navigator.userAgent || '';
    var touch = navigator.maxTouchPoints || 0;
    if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
    if (/Macintosh/.test(ua) && touch > 1) return 'ios';
    if (/Android/.test(ua)) return 'android';
    if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return 'desktop';
    return 'other';
  }
  function refreshInstallBtn() {
    var btn = $('#installBtn');
    if (!btn) return;
    var show = !isStandalone();
    btn.hidden = !show;
    btn.classList.toggle('hidden', !show);
    if (!show) return;
    if (installEvt) btn.textContent = '📲 앱 설치';
    else if (platform() === 'ios') btn.textContent = '📲 홈 화면에 추가';
    else btn.textContent = '📲 앱 설치';
  }
  function installGuideHtml(p, canPrompt) {
    if (canPrompt) return '<p><b>지금 설치</b>를 누르면 바로 앱으로 설치됩니다.</p><p>설치하면 주소창 없이 전체화면으로 열립니다.</p>';
    if (p === 'ios') return '<p><b>Safari</b>로 열어야 설치할 수 있습니다.</p><ol><li><span class="kbd">공유</span> 버튼</li><li><b>홈 화면에 추가</b></li><li><b>추가</b></li></ol>';
    if (p === 'android') return '<p><b>Chrome</b> 기준입니다.</p><ol><li><span class="kbd">⋮</span> 메뉴</li><li><b>앱 설치</b> / <b>홈 화면에 추가</b></li><li><b>설치</b></li></ol>';
    if (p === 'desktop') return '<p>Chrome·Edge 기준입니다.</p><ol><li>주소창 오른쪽 <b>설치 아이콘</b></li><li>또는 <span class="kbd">⋮</span> → <b>저장 및 공유</b> → <b>페이지를 앱으로 설치</b></li></ol>';
    return '<p>브라우저 메뉴에서 <b>홈 화면에 추가</b>·<b>앱 설치</b>를 찾아보세요.</p>';
  }
  function openInstallGuide() {
    var sheet = $('#installSheet');
    if (!sheet) return;
    $('#installBody').innerHTML = installGuideHtml(platform(), !!installEvt);
    $('#installNow').classList.toggle('hidden', !installEvt);
    sheet.classList.remove('hidden');
  }
  function closeInstallGuide() { var s = $('#installSheet'); if (s) s.classList.add('hidden'); }
  function runInstallPrompt() {
    if (!installEvt) { openInstallGuide(); return; }
    var evt = installEvt; installEvt = null; closeInstallGuide();
    try { evt.prompt(); } catch (e) { openInstallGuide(); return; }
    var done = function (res) { toast(res && res.outcome === 'accepted' ? '앱을 설치했습니다' : '설치를 취소했습니다'); refreshInstallBtn(); };
    if (evt.userChoice && evt.userChoice.then) evt.userChoice.then(done, done); else done(null);
  }
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installEvt = e; refreshInstallBtn(); });
  window.addEventListener('appinstalled', function () { installEvt = null; closeInstallGuide(); toast('앱을 설치했습니다'); refreshInstallBtn(); });

  function registerSw() {
    if (!('serviceWorker' in navigator)) return;
    var https = location.protocol === 'https:';
    var local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!https && !local) return;
    navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then(function (reg) {
      var had = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (had) toast('앱이 새 버전으로 업데이트되었습니다');
        had = true;
      });
      reg.addEventListener('updatefound', function () {
        var sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', function () {
          if (sw.state === 'installed' && reg.active) toast('새 버전이 준비되었습니다 — 새로고침하면 적용됩니다');
        });
      });
    }).catch(function (err) { console.warn('[PWA] 서비스워커 등록 실패:', err && err.message ? err.message : err); });
  }
  function initPwa() {
    refreshInstallBtn();
    var btn = $('#installBtn'); if (btn) btn.addEventListener('click', function () { installEvt ? runInstallPrompt() : openInstallGuide(); });
    var now = $('#installNow'); if (now) now.addEventListener('click', runInstallPrompt);
    var close = $('#installClose'); if (close) close.addEventListener('click', closeInstallGuide);
    var sheet = $('#installSheet'); if (sheet) sheet.addEventListener('click', function (e) { if (e.target === sheet) closeInstallGuide(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeInstallGuide(); hideSettings(); }
    });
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
    /* 음성/글자 단계의 ‘n초 전’ 표시 갱신 */
    if (S.mode === 'tablet' && ses.active) renderStage();
    if (S.mode === 'control' && S.remoteStage) renderCtrlStage();
  }

  /* ============================================================ 시험 하네스 */
  function installTestHarness() {
    window.__emsTest = {
      state: function () {
        return {
          mode: S.mode, room: S.room, card: S.card, history: S.history, recheck: S.recheck,
          triage: S.triage, manualLevel: S.manualLevel, logs: S.logs.length,
          ai: { key: !!S.ai.key, state: S.ai.state }, data: S.data && S.data.counts,
          session: sessionPublic(), errors: window.__errs
        };
      },
      simulateConversation: async function (script, intervalMs) {
        var list = script || DEMO.map(function (d) { return d.text; });
        var wait = intervalMs || 9000;
        for (var i = 0; i < list.length; i++) {
          enqueueUtterance(list[i], {});
          if (i < list.length - 1) await new Promise(function (r) { setTimeout(r, wait); });
        }
      },
      feed: function (text, meta) { enqueueUtterance(text, meta || {}); },
      startSession: startSession,
      stopSession: stopSession,
      micMode: function (m) { if (m) setMicMode(m); return ses.micMode; },
      stt: function () { return { state: ses.sttState, note: ses.sttNote, want: stt.want, running: stt.running, interim: stt.interim, fails: stt.fails, mode: ses.micMode }; },
      restartStt: restartStt,
      continueSttOnly: continueSttOnly,
      sttTrace: function () { return trace.slice(-80); },
      /* [v2.12] 단계·진단·10문장 시험 훅 (원격 브라우저 모의 검증용) */
      stage: function () {
        return {
          micMode: ses.micMode, stt: ses.sttState, text: stt.stage, stageText: stt.stageText,
          interim: stt.interim, audio: stt.audioOn, sound: stt.soundOn, speech: stt.speechOn,
          audioAt: stt.audioAt, soundAt: stt.soundAt, speechAt: stt.speechAt,
          finals: diagStat.finals, interims: diagStat.interims, drops: diagStat.drops,
          restarts: diagStat.restarts.length, lastGap: diagStat.lastGap, acks: diagStat.acks.length
        };
      },
      voiceEvent: function (kind) { voiceEvent(kind || 'speech.start'); return window.__emsTest.stage(); },
      diag: function () { return diagLog.slice(-120); },
      diagExport: diagExport,
      diagClear: function () { diagLog = []; diagStat.restarts = []; diagStat.acks = []; diagStat.acks2 = []; diagStat.lastGap = null; diagRenderAll(); },
      testStart: testStart,
      testStop: testStop,
      testReport: function () { return testRun.report || (testRun.startedAt ? testCompute() : null); },
      testText: function () { return testReportText(testRun.report || testCompute()); },
      testRows: testRows,
      testManual: testToggleManual,
      testFeedAll: async function (gap) {
        for (var i = 0; i < TEST_SCRIPT.length; i++) {
          var t = TEST_SCRIPT[i];
          var line = t.text;
          /* 하네스는 대본 문장을 그대로 넣어 자동 대조 경로를 확인한다 */
          enqueueUtterance(line, { source: 'stt' });
          await new Promise(function (r) { setTimeout(r, gap || 60); });
        }
        await new Promise(function (r) { setTimeout(r, 400); });
        return testRows();
      },
      /* 관제 화면에서 control-ack를 보내는 경로를 모의 확인할 때 */
      ackLog: function (id, ts) { handleEvent('control-ack', { id: id, ts: ts || Date.now(), rxAt: Date.now(), kind: 'log' }); return diagStat.acks.length; },
      logs: function () {
        return S.logs.map(function (l) { return { id: l.id, speaker: l.speaker, type: l.type, text: l.text, fixed: !!l.speakerFixed, tentative: !!l.tentative }; });
      },
      conscious: function () {
        return { avpu: S.card.avpu, by: S.card.avpuBy, stale: !!S.card.avpuStale, conv: S.card.conversation };
      },
      report: function () { return { msg: buildMsg(), zero: buildZero() }; },
      triage: function () { return S.triage; },
      setSpeaker: setLogSpeaker,
      /* 동시 모드 실패 재현 — 실제 onerror 경로와 같은 함수를 호출한다 */
      simulateSttFailure: function (code, fatal) {
        stt.want = true;
        stt.running = false;
        sttFail(sttErrText(code || 'audio-capture'), !!fatal);
        return { state: ses.sttState, note: ses.sttNote, alert: !$('#sttAlert').classList.contains('hidden') };
      },
      /* 모의 SpeechRecognition 결과 주입 — 실제 마이크 없이 onresult 경로를 검증할 때만 쓴다 */
      sttInject: function (text, isFinal) {
        var alt = [{ transcript: text, confidence: 1 }];
        alt.isFinal = !!isFinal;
        sttHandleResult({ resultIndex: 0, results: [alt] });
        return { interim: stt.interim, logs: S.logs.length };
      },
      /* [v2.13] 확정 경로·onend 잔여 임시 경로 주입 (실제 인식기 없이 같은 함수를 탄다) */
      sttCommit: function (text, how) { sttCommit(text, how || 'final'); return { logs: S.logs.length, finals: diagStat.finals }; },
      sttInterim: function (text) { stt.interim = String(text || ''); stt.interimAt = Date.now(); ses.liveBuffer = stt.interim; return stt.interim; },
      sttOnend: function (text) {
        /* r.onend 안의 ‘남은 임시 문장 확정’ 줄과 같은 경로 */
        if (text != null) { stt.interim = String(text); stt.interimAt = Date.now(); }
        if (stt.interim) sttCommitInterim('end');
        return { logs: S.logs.length, tentatives: tentativeCount() };
      },
      timings: function () {
        return {
          acks: diagStat.acks.slice(), acks2: diagStat.acks2.slice(),
          avgAck: diagStat.acks.length ? Math.round(diagStat.acks.reduce(function (a, b) { return a + b; }, 0) / diagStat.acks.length) : null,
          avgStage2: diagStat.acks2.length ? Math.round(diagStat.acks2.reduce(function (a, b) { return a + b; }, 0) / diagStat.acks2.length) : null,
          maxStage2: diagStat.acks2.length ? Math.max.apply(null, diagStat.acks2) : null
        };
      },
      tentatives: function () {
        return S.logs.filter(function (l) { return l.tentative; }).map(function (l) { return { id: l.id, text: l.text, how: l.interimHow }; });
      },
      confirmTentative: function (id) { confirmTentative(id); return { tentatives: tentativeCount(), logs: S.logs.length }; },
      deleteTentative: function (id) { deleteTentative(id); return { tentatives: tentativeCount(), logs: S.logs.length }; },
      speechEnd: function (ts) { stt.speechEndAt = ts || Date.now(); return stt.speechEndAt; },
      shortKept: function () { return diagStat.shortKept; }
    };
  }

  /* ============================================================ init */
  function init() {
    loadSettings();
    loadMicMode();
    renderMicMode();
    var pr = $('#pairRoom'); if (pr) pr.textContent = S.room;
    var cr = $('#ctrlRoom'); if (cr) cr.textContent = S.room;
    $$('.room-slot').forEach(function (el) { el.textContent = S.room; });
    buildMeter();
    renderDemoButtons();
    bindUi();
    loadPersist();
    loadReport();
    applyMode(S.mode);
    renderTabletCard([]);
    renderControlCard([]);
    renderAllLogs();
    refreshTriage();
    renderReports();
    renderSessionStates();
    renderStage();
    renderCtrlStage();
    diagRenderAll();
    testRender();
    updateAiUi();
    setConn('connecting');
    initRealtime();
    initPwa();
    loadData();
    setInterval(tick, 1000);
    if (S.mode === 'tablet') {
      var info = $('#fileWhisperInfo');
      if (info) info.textContent = 'API 키가 없으면 문자 변환 없이 재생만 됩니다.';
    }
    installTestHarness();
    var ms = $('#modelSelect'); if (ms) ms.value = S.ai.model;
    $$('input[data-group]').forEach(function (cb) {
      var g = cb.getAttribute('data-group'), k = cb.getAttribute('data-key');
      if (S.reportGroups[g] && S.reportGroups[g][k] !== undefined) cb.checked = S.reportGroups[g][k];
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
