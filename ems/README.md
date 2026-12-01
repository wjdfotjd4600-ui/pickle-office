# 🚑 구급 문진 · 관제 실시간 시연

사내 소방대 구급대원용 **로그인 없는 독립 웹앱**입니다. 태블릿에서 문진(음성/수동/시연)하면 관제 PC에 환자카드와 문진 로그가 실시간으로 뜹니다.

- **앱 주소**: https://wjdfotjd4600-ui.github.io/pickle-office/ems/
- **태블릿(현장 대원)**: `?mode=tablet&room=1190` → https://wjdfotjd4600-ui.github.io/pickle-office/ems/?mode=tablet&room=1190
- **관제 PC(수신 모니터)**: `?mode=control&room=1190` → https://wjdfotjd4600-ui.github.io/pickle-office/ems/?mode=control&room=1190

> 저장소: `wjdfotjd4600-ui/pickle-office` 의 **`ems/` 폴더**. (Pickle의 GitHub 앱 토큰에는 저장소 생성 권한이 없어 `ems-triage-demo` 새 저장소 대신 기존 Pages 사이트 하위 경로로 올렸습니다. 전용 저장소로 옮기려면 아래 7번 참고.)

로그인 없이 바로 열립니다. 홈 화면에 **앱으로 설치**해 쓰면 주소창 없이 전체화면으로 실행됩니다(아래 0번). Chrome(태블릿·PC)·Safari(iPhone) 기준으로 만들었습니다.

---

## 0. 앱으로 설치해서 쓰기 (권장)

앱 주소를 한 번 열고, 상단 오른쪽 **📲 앱 설치** 버튼을 누릅니다.

- **태블릿·안드로이드 Chrome**: 버튼을 누르면 설치 창이 뜹니다 → **설치**. (버튼이 안 뜨면 `⋮` 메뉴 → **앱 설치 / 홈 화면에 추가**)
- **관제 PC (Chrome·Edge)**: 주소창 오른쪽 설치 아이콘 또는 `⋮` → **저장 및 공유** → **페이지를 앱으로 설치**
- **아이폰·아이패드**: 반드시 **Safari**로 열고 **공유(⬆) → 홈 화면에 추가 → 추가**. (Chrome·카카오톡 안에서는 설치 불가)

설치하면 홈 화면/바탕화면의 **구급문진** 아이콘으로 바로 실행되고, 상태표시줄만 남은 전체화면으로 뜨며, 한 번 연 뒤에는 인터넷이 끊겨도 마지막 화면이 열립니다. (Supabase 실시간 연동은 인터넷이 필요합니다.)

> 이미 앱으로 실행 중이면 **📲 앱 설치** 버튼은 자동으로 숨겨집니다.

---

## 1. 두 기기 붙이기 (방 코드)

1. 태블릿에서 `https://wjdfotjd4600-ui.github.io/pickle-office/ems/?mode=tablet&room=1190` 접속
2. 관제 PC에서 `https://wjdfotjd4600-ui.github.io/pickle-office/ems/?mode=control&room=1190` 접속
3. 상단 **방 코드**가 양쪽 모두 `1190`인지 확인 (바꾸려면 4자리 입력 후 `연결`)
4. 태블릿의 **관제 PC 링크 복사 / 관제 QR** 로 PC에 주소를 옮기면 편합니다.
5. 우측 상단 배지가 **실시간 연결됨**(초록)이면 준비 완료.

> 방 코드가 다르면 서로 보이지 않습니다. 시연 중 방을 바꾸면 이전 로그는 비워집니다.

## 2. 태블릿 화면 사용법

### ① 마이크 수음 시험
- **마이크 켜기** → 권한 허용 → 막대가 말소리에 반응하는지 확인 (dB·최대 레벨 표시)
- **● 녹음** → 최대 30초, 자동 종료. **■ 중지** 후 `▶` 로 즉시 다시 듣기, **녹음 파일 저장**으로 로컬 다운로드
- 사내 기기에서 마이크가 막히면: **녹음 파일 선택해서 듣기**에 휴대폰/PC의 녹음 파일을 넣어 재생

### ② 실시간 한국어 음성인식
- **환자 / 대원** 중 화자를 고르고 **음성인식 시작** (ko-KR, interim 자막 지원)
- 음성인식이 안 되는 브라우저·사내망이면 안내 문구가 뜹니다. 이때는 **직접 입력** 또는 **빠른 시연 문진** 사용
- **빠른 시연 문진** 4단계(환자→대원→환자→대원)를 누르거나 **▶ 4단계 자동 진행**으로 1.9초 간격 재생

### ③ 환자카드 자동 추출
발화에서 아래를 한국어 규칙으로 뽑아 즉시 채웁니다. 전부 손으로 고칠 수 있습니다.

| 항목 | 인식 예 |
| --- | --- |
| 나이 | `63세`, `예순세 살`, `서른다섯 살` |
| 주증상 | 숨가쁨/호흡곤란, 흉통/가슴 답답함, 의식 저하, 출혈/외상, 발열, 어지럼, 구토/복통, 마비, 경련, 알레르기 |
| 발병 경과 | `10분 전`, `십분 전부터`, `2시간 전`, `방금`, `새벽부터` |
| 활력징후 | `혈압 150에 95`, `150/95`, `맥박 98`, `산소포화도 93%`, `체온 38.2도` |
| 중증도 | 위 데이터로 자동 산정(위급/중증/중간/경증) · 직접 지정하면 유지 |

카드의 `초기화` 로 새 환자로 넘어갑니다. 입력값은 같은 방 코드로 새로고침해도 유지됩니다.

## 3. 관제 PC 화면

- 좌측: **관제 환자카드** — 태블릿 값이 바뀔 때 해당 칸이 파랗게 깜빡입니다.
- 우측: **실시간 문진 로그** — 발화가 들어오는 즉시 추가, 아래에 음성인식 중간 자막 표시
- 하단: **녹음 상태**(녹음 중/완료), 마지막 수신, 지연(ms), 연결 상태
- **로그 복사 / CSV 저장**으로 시연 기록을 남길 수 있고, **카드 복사**로 환자카드 요약을 복사합니다.

## 4. 동작 구조

> ⚠ **시연용 앱입니다.** Supabase Broadcast 채널은 방 코드를 아는 사람이면 누구나 볼 수 있는 공개 채널입니다. 실제 환자 이름·주민번호·연락처 같은 개인정보는 입력하지 말고, 시연용 가상 환자 정보로만 테스트하세요. 종이 환자카드를 메모지 삼아 쓰지 마세요.

- 정적 페이지(GitHub Pages) + **Supabase Realtime Broadcast** 채널 `ems-demo-<방코드>`
- DB 테이블을 만들지 않고 Broadcast 이벤트만 사용합니다. (프로젝트: `pickle-office`)
- 이벤트: `log`, `live`, `card`, `rec`, `ping`/`pong`(지연), `request-state`/`state`(재접속 시 동기화)
- 태블릿이 늦게 열려도 `request-state`로 최근 로그 40건과 현재 카드를 다시 받습니다.
- 라이브러리는 저장소에 포함(`vendor/`)되어 있어 사내망에서 CDN 차단과 무관합니다. 단 `*.supabase.co` 접속은 필요합니다.
- 음성인식(Web Speech API)은 Chrome에서 **Google 음성 서버**를 사용하므로 사내망에서 차단될 수 있습니다. 그 경우 수동 입력·시연 버튼이 그대로 동작합니다.
- **설치형 웹앱(PWA)**: `manifest.webmanifest` + `sw.js`. Network-first라 다음 접속에는 바로 최신본이 뜨고, 오프라인일 때는 캐시본으로 열립니다. Supabase(외부 도메인) 요청은 서비스워커가 가로채지 않습니다.

## 5. 파일

| 파일 | 역할 |
| --- | --- |
| `index.html` | 화면 구조 (태블릿/관제) |
| `styles.css` | 스타일 (관제 모드는 다크) |
| `app.js` | 파서·STT·녹음·Realtime·PWA 설치 |
| `config.js` | Supabase URL / anon key / 기본 방 코드 |
| `manifest.webmanifest` | PWA 매니페스트 (앱 이름·아이콘·standalone) |
| `sw.js` | Service Worker (Network-first, 오프라인 폴백) |
| `icons/` | 앱 아이콘 192·512·apple-touch(180) |
| `vendor/` | supabase-js, qrcode-generator |

## 6. 로컬 실행

정적 파일이라 아무 서버로 열면 됩니다. 마이크는 `https` 또는 `localhost`에서만 동작합니다.

```bash
python3 -m http.server 8080
# http://localhost:8080/?mode=tablet&room=1190
```

## 7. 전용 저장소(`ems-triage-demo`)로 옮기기

GitHub 웹에서 `wjdfotjd4600-ui/ems-triage-demo` (Public) 저장소를 만든 뒤:

```bash
cd work/ems-triage-demo          # 이 앱의 독립 소스 폴더
 git remote add origin https://github.com/wjdfotjd4600-ui/ems-triage-demo.git
git push -u origin main
gh api -X POST repos/wjdfotjd4600-ui/ems-triage-demo/pages \
  -f 'source[branch]=main' -f 'source[path]=/'
```

그러면 주소가 `https://wjdfotjd4600-ui.github.io/ems-triage-demo/` 로 바뀝니다. (지금 주소도 그대로 동작합니다.)
