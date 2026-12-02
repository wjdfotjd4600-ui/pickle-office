# 구급문진 PWA v2.11 — 녹음·문자 동시 모드 진단 (코드 기준)

이 문서는 **두 마이크 사용 모드에서 음성인식이 언제 시작되고 언제 멈추는지**를 실제 코드 순서로 정리한 것입니다. (파일: `app.js`, 2026-12-02 v2.11 기준)

- 모드 구분: `문자 변환 우선` = `micMode:'stt'` / `녹음+문자 동시` = `micMode:'both'` / `녹음만` = `micMode:'rec'`
- 기본값: 안드로이드 = `stt`, 그 외 = `both` (`loadMicMode()`)
- 현장에서 확인할 때: 브라우저 콘솔에서 `__emsTest.sttTrace()` 를 실행하면 `session.start → mic.request → mic.on → rec.start → stt.start → stt.begin → stt.on → (stt.error) → stt.end …` 가 시각과 함께 나옵니다.

---

## 1. `문진 시작` 직후 호출 순서

### 1-A. `녹음+문자 동시` (`both`) — `startSession()` app.js:2709
| 순서 | 호출 | 실제 동작 | 비고 |
|---|---|---|---|
| 1 | `ses.active = true` · 타이머 시작 | 세션 시작, 700ms `sttTick` 감시 시작 | |
| 2 | `startMic()` :2148 | `getUserMedia({audio})` **요청**(비동기). 성공 시 AudioContext·analyser(음량계) 연결, `mic.on` | **마이크를 이 시점에 잡는다** |
| 3 | `startRecording()` :2248 | `startMic().then(stream => new MediaRecorder(stream).start(1000))` | 2번 Promise 완료 후 녹음 시작 |
| 4 | `startStt()` :2531 → `sttBegin()` :2450 | `new SpeechRecognition()` + `r.start()`. `stt.begin` 기록, `onstart` 오면 `stt.on`·상태 `on` | **2번의 getUserMedia가 끝나기 전에 실행될 수 있다** |
| 5 | `r.onresult` :2421 | 확정 결과 → `sttCommit()` → 문진로그/카드 | 중간 결과는 1.5초 정지 시 확정 |

핵심: `startStt()`는 `startMic()`의 Promise를 **기다리지 않고** 같은 tick에서 호출됩니다. 안드로이드 크롬은 마이크를 한 API에만 주므로, 2번에서 연 `getUserMedia` 스트림(녹음·음량계)이 마이크를 점유한 상태에서 4번 음성인식이 시작됩니다.

### 1-B. `문자 변환 우선` (`stt`) — 같은 `startSession()`
| 순서 | 호출 | 실제 동작 | 비고 |
|---|---|---|---|
| 1 | `ses.active = true` | 세션 시작 | |
| 2 | `startStt()` → `sttBegin()` | 음성인식만 시작 | **`getUserMedia`를 아예 호출하지 않는다** |
| 3 | — | 녹음·음량계 없음 (`stRec` = ‘안 함’, meter ‘대기’) | 안드로이드 권장 |

### 1-C. `녹음만` (`rec`)
`startMic()` → `startRecording()` 만 하고 `stopStt()`로 음성인식을 끕니다.

---

## 2. 멈추는 조건과 순서

| 상황 | 코드 | 결과 |
|---|---|---|
| 사용자가 `문진 종료` | `stopSession()` :2757 | ① 남은 중간 결과 확정(`sttCommitInterim`) ② `stopStt()` :2599 (`want=false`, `abort`, `stt.end/stop`) ③ `stopRecording()` (파일 확정) ④ 400ms 뒤 `stopMic()` |
| 음성인식이 스스로 종료 | `onend` :2450 | `stt.end` → `stt.want`면 250~1200ms 뒤 **새 인스턴스**로 `sttBegin()` 재시작 |
| 음성인식 오류 | `onerror` :2450 | `not-allowed`/`service-not-allowed` = 중단(fatal), `audio-capture`/`network` = 사유 표시 후 재시도, `no-speech`/`aborted` = 재시작 |
| 감시 타이머 | `sttTick()` :2617 (700ms) | ① 중간 결과 1.5초 정지 → 문장 확정 ② 실행 중인데 **12초 결과 없음** → 사유 표시. 이때 음량계가 10% 이상이면 **마이크 점유 충돌**로 판단 ③ 시작 신호 없이 3초 경과 → 재시작, 8회 초과 → 중단 |
| 모드 변경 | `setMicMode()` :2680 → `applyInputMode()` :2691 | `stt`: 녹음·마이크 정리 후 음성인식 재시작 / `rec`: 음성인식 중지 후 녹음 / `both`: 녹음 + (안 돌고 있으면) 음성인식 |
| **동시 모드 실패 후 ‘문자 변환 우선으로 계속’** | `continueSttOnly()` :2573 | 세션·로그 유지. `stopRecording()` → 60ms 뒤 `stopMic()` → 320ms 뒤 `sttRestartNow()` 로 음성인식만 재시작. 시스템 안내를 문진로그에 남김 |

---

## 3. 안드로이드 Chrome에서 동시 동작이 안 되는 이유 (코드 관점)

1. 안드로이드 크롬은 마이크를 한 번에 한 API만 점유합니다(`getUserMedia` ↔ `SpeechRecognition` 배타).
2. `both` 모드의 호출 순서상 `getUserMedia`(녹음·음량계)가 먼저 마이크를 열고, `SpeechRecognition`이 그 뒤에 시작됩니다.
3. 음성인식은 소리를 받지 못해 결과를 하나도 내지 않고 끝나거나 `audio-capture` 오류를 냅니다.
4. v2.10 이전에는 이 실패가 화면에 드러나지 않았습니다. v2.10부터는 `audio-capture`·12초 무응답 감시로 **사유와 버튼**이 표시됩니다.
5. v2.11에서는 그 버튼이 **‘문자 변환 우선으로 계속’** 이며, 녹음만 정리하고 세션을 끊지 않은 채 음성인식으로 전환합니다.

> PC 크롬은 `both`가 실제로 동작할 수 있지만, 이번 검증은 원격 브라우저의 모의 결과 주입으로 확인한 것이며 **실제 태블릿 마이크의 인식률·동시 점유 여부는 실기기 확인이 필요**합니다.

---

## 4. 화자·의식 판정 위치 (참고)

| 기능 | 함수 | 위치 |
|---|---|---|
| 발언 종류 판정 | `classifyType()` | app.js:343 |
| 화자 판정(점수·근거) | `classifySpeaker()` | app.js:395 |
| 의식 3단계 판정 | `assessConsciousness()` | app.js:454 |
| 카드 반영 | `applyConsciousness()` | app.js:787 |
| 로그 3지선다 정정 UI | `logLineHtml()` / `setLogSpeaker()` | app.js:1713 / 1752 |
| 화자 정정 후 재계산 | `recomputeDialog()` | app.js:1788 |
