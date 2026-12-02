# 구급문진 STT 후보 검토 — 계획보고서 기준 비용·개발 우선순위 (v2.12)

> 작성 2026-12-02 · 대상: 구급문진 PWA(`ems/`) v2.12 · 요금·정책은 **2026-12-02 확인값**이며 변동될 수 있습니다. 결제 전에 각 사 요금 페이지와 계약 조건을 다시 확인하세요.
>
> §0~§3은 정래성 님이 전달한 **계획보고서 기준**(연간 출동 1,000건, 5분·10분 문진, 환율 1,400원/USD)을 그대로 반영한 부분입니다. §4~§5는 **개발·평가 우선순위**, §6 이하는 후보 상세와 연동 설계입니다.

## 0. 계획보고서 기준 요약

### 0.1 전제

| 항목 | 기준 |
|---|---|
| 연간 출동 건수 | **1,000건** |
| 건당 음성 전송 시간 | **5분 / 10분** 두 가지로 산정 |
| 예산 환율 | **1,400원/USD** |
| 환자카드·보고 초안 작성용 AI | **건당 3원** (연 1,000건 = 3,000원) |
| 비용 범위 | **음성인식(STT) + 문맥 분석 API 사용료** |
| 범위 제외(별도 표시) | **서버(중계)·녹음 보관·부가세** |

### 0.2 보고서 기준 예산

- **Google Cloud STT V2 기준 연 12만~23만 원** — 5분 문진 115,000원, 10분 문진 227,000원.
- **5분·10분 문진이 절반씩이면 연 17만 1천 원** (115,000 + 227,000 ÷ 2 = 171,000원).
- 위 금액은 **음성인식과 문맥 분석 API 사용료**이며, **서버·녹음 보관·부가세는 별도**입니다.
  - 참고: 171,000원은 STT 사용료의 평균값입니다. 문맥 분석 AI(건당 3원)를 같은 기준으로 더하면 연 3,000원이 붙어 약 **17만 4천 원**이 됩니다. 보고서에는 기준값 **17만 1천 원**으로 적고, 산출 근거를 각주로 남기는 것을 권합니다.
- **추가 옵션**: Deepgram의 **음성 기반 화자 구분(diarization)** 을 쓰면 **연 1만 4천~2만 8천 원 추가** (5분 14,000원 / 10분 28,000원).

### 0.3 한 줄 결론

- 예산은 **연 12만~23만 원** 선에서 잡을 수 있고, 후보 간 차이는 10분 문진 기준 66,000~241,000원으로 **최대 3.7배**입니다.
- 개발은 **단어별 실시간 자막이 아니라 ‘발언이 끝날 때마다 반영하는 방식’** 을 먼저 비교합니다(§4). 환자가 “아니요”라고 답한 직후, 대원이 다음 질문을 하는 동안 관제카드에 ‘흉통 없음’이 뜨는 것이 목표입니다.
- 서비스 선정 전에는 **같은 구급태블릿·같은 가상 대본·평소 목소리**로 §5의 **4대 항목**을 시험합니다.

---

## 1. 비교 후보 4곳 — 계획보고서 기준 비용표

| 후보 | 반영 방식 | 5분 문진 1건 | 연 1,000건(5분) | 10분 문진 1건 | 연 1,000건(10분) |
|---|---|---|---|---|---|
| **OpenAI GPT-Transcribe** | 발언이 끝날 때마다 반영(커밋된 턴 단위) | 약 35원 | **34,500원** | 66원 | **66,000원** |
| **Deepgram Nova-3** | 한국어 단일 언어, **할인 전 단가** | 약 57원 | **56,900원** | 약 111원 | **110,800원** |
| **Google Cloud STT V2** | 표준 요금(Standard) | 115원 | **115,000원** | 227원 | **227,000원** |
| **OpenAI GPT-Live-Transcribe** | 말하는 도중부터 반영(스트리밍 델타) | 122원 | **122,000원** | 241원 | **241,000원** |

- 산정식: 공개 단가(USD/분) × 문진 시간 × 1,400원 × 1,000건. 원 단위는 올림해 **보수적으로** 잡았습니다(§3에서 공개 단가와 대조).
- **Deepgram은 할인 전(정가) 단가**로 계산했습니다. 현재 프로모 단가를 쓰면 비용은 약 40% 낮아지지만, 예산은 프로모가 끝나도 유지되는 정가 기준이 안전합니다.
- **Google Cloud STT V2**가 보고서 기준 예산(연 12만~23만 원)의 산정 기준입니다.
- 5분·10분을 절반씩 운용하면: Google **171,000원**, OpenAI GPT-Transcribe **50,250원**, Deepgram **83,850원**, OpenAI GPT-Live-Transcribe **181,500원**.

## 2. 후보별 음성·텍스트 처리·저장 국가

| 후보 | 음성 처리 위치 | 기본 저장·보관 | 상주·미보관 옵션 | 근거 | 확실성 |
|---|---|---|---|---|---|
| **openai GPT-Transcribe** (`gpt-transcribe`) | **미국**(글로벌 엔드포인트). 한국 리전 없음 | API 데이터는 모델 학습에 사용하지 않음(2023-03-01 이후). `/v1/realtime/transcription_sessions`는 남용 모니터링 로그 최대 30일·앱 상태 보관 없음, `/v1/audio/transcriptions`는 남용 로그도 없음 | **ZDR(Zero Data Retention)** 승인 시 고객 콘텐츠 미보관. 프로젝트별 **데이터 상주**는 US·EU(EEA+스위스)·AU·IN·JP 선택 가능하나 **한국 없음** | OpenAI Data controls · Data residency | 처리 위치 **확인됨(미국)** / AU·IN·JP 리전의 **음성 엔드포인트** 지원 여부는 **확인 필요**(문서상 US·EU 리전에 `/v1/realtime/transcription_sessions`·`/v1/audio/transcriptions` 명시) |
| **Deepgram Nova-3** | 글로벌 엔드포인트 = **현재 미국** 처리. 2027-01-31 이후 미국 외 인프라로 라우팅될 수 있음 | 기본은 모델 개선 프로그램(MIP) 참여 → **오디오·전사문 보관**. 계정·청구 메타데이터는 모든 엔드포인트에서 미국 처리 | `mip_opt_out=true` → 처리 후 **미보관**. 리전 엔드포인트는 **US·EU·AU·IN만(아시아 없음)**, 완전 상주는 **리전 + mip_opt_out 둘 다** 필요 | Deepgram Your data · Pricing | **확인됨** |
| **Google Cloud STT V2** | 한국어 지원 리전: `asia-northeast1`(도쿄)·`asia-southeast1`(싱가포르)·`global`·`us`·`eu` 등. **서울(`asia-northeast3`) 없음** | 요청을 보낸 리전에서 처리. **상주 보장은 `us`/`eu` 리전 엔드포인트 사용 시에만**(데이터 at-rest·in-use가 미국 또는 유럽 내) | 상주가 필요하면 `us-speech.googleapis.com`/`eu-speech.googleapis.com` 사용. 국내 상주 요구에는 대응 불가 | Google STT 지원 언어·리전 / 리전 엔드포인트 | 리전 목록·한국어 지원 **확인됨** / 그 외 리전의 보관 기간·재학습 여부는 **확인 필요** |
| **OpenAI GPT-Live-Transcribe** (`gpt-live-transcribe`) | **미국**(글로벌 엔드포인트). 한국 리전 없음 | 학습 미사용. `/v1/realtime`은 남용 모니터링 로그 **최대 30일**(콘텐츠 포함 가능)·앱 상태 보관 없음 | **ZDR** 승인 시 미보관. 데이터 상주 옵션은 위와 동일(한국 없음) | OpenAI Data controls · Data residency | **확인됨** |

**구급 문진에 적용할 때 유의점**

- 네 후보 모두 **국내 리전이 없습니다.** 환자 음성·건강정보를 해외로 보내는 것이므로, 사내 검토에는 **국외 이전 고지·동의, 계약서(DPA)의 처리·보관 위치와 보유 기간, 모델 재학습 사용 금지** 조항이 필요합니다.
- “저장하지 않는다”와 “처리하지 않는다”는 다릅니다. ZDR·`mip_opt_out`은 **보관**을 막는 장치이고, 오디오가 **미국에서 처리되는 것**은 그대로입니다.
- **확인 필요 항목**(계약·도입 심의 때 각 사에 직접 확인):
  1. OpenAI 데이터 상주 프로젝트에서 `gpt-transcribe`/`gpt-live-transcribe` 음성 처리까지 리전 내에서 이뤄지는지(EU·JP 등), 10% 상주 할증이 적용되는지.
  2. Google STT V2를 도쿄·싱가포르 리전으로 쓸 때의 보관 기간·로그 정책(상주 보장은 US/EU만).
  3. Deepgram 리전 엔드포인트에서 한국어 Nova-3 스트리밍과 화자 구분이 모두 지원되는지(리전별 기능 제한 있음).
  4. 세 사업자 모두 **HIPAA BAA·국내 개인정보 처리 위탁** 요건을 우리 쪽 계약 형태로 수용하는지.

## 3. 단가 근거와 재계산 대조 (2026-12-02)

| 후보 | 공개 단가 | 5분 환산 | 보고서 값 | 10분 환산 | 보고서 값 | 비고 |
|---|---|---|---|---|---|---|
| OpenAI `gpt-transcribe` | **$0.0045/분** | 31.5원 | 약 35원 | 63.0원 | 66원 | 파일·Realtime 커밋 턴 모두 지원 |
| Deepgram Nova-3 모노링구얼 스트리밍 | 정가 **$0.0077/분** (프로모 $0.0048) | 53.9원 | 약 57원 | 107.8원 | 약 111원 | 초 단위 과금, 무음 올림 없음 |
| Google Cloud STT V2 Standard | **$0.016/분** (월 50만 분까지) | 112원 | 115원 | 224원 | 227원 | 50만 분 초과 시 $0.01/분 |
| OpenAI `gpt-live-transcribe` | **$0.017/분** | 119원 | 122원 | 238원 | 241원 | 스트리밍 델타, 턴 감지(VAD) 미지원 |
| Deepgram 화자 구분 add-on | **$0.0020/분**(스트리밍) | 5,000분 = 14,000원 | 연 1만 4천 원 | 10,000분 = 28,000원 | 연 2만 8천 원 | 1,000건 기준 연간 추가액, 사전 녹음은 무료 포함 |

- 보고서 값은 공개 단가 단순 환산보다 **1~11% 높게(올림)** 잡혀 있습니다. 예산 보고서에는 이 보수적 값이 적절하고, 실제 청구는 사용량 기준으로 그보다 낮게 나옵니다.
- 연간 사용량은 1,000건 × 10분 = **연 10,000분**으로, 네 후보 모두 할인 구간(Google 50만 분, Deepgram Growth $4,000/년)에 한참 못 미칩니다. **대량 할인은 기대하지 않는 것이 맞습니다.**
- `gpt-4o-transcribe`·`gpt-4o-mini-transcribe`·`whisper-1` 등 기존 전사 모델은 **2027-02-26 종료 예정**입니다. 신규 개발은 `gpt-transcribe`(발언 단위)·`gpt-live-transcribe`(스트리밍)로 잡아야 합니다.
- 부가세·환율 변동은 별도입니다. 환율이 1,500원이 되면 표의 원화 금액이 약 7% 올라갑니다.

## 4. 개발 우선순위 — ‘발언이 끝날 때마다 반영’ 먼저

**목표 장면**: 환자 “아니요” → 대원이 다음 질문을 시작하는 사이에 관제카드에 **흉통 없음**이 표시된다.

| 순위 | 방식 | 구현 | 이번 비교 |
|---|---|---|---|
| **1 (우선)** | **Turn/Utterance-based** — 발언이 끝날 때 확정해 반영 | 무음 500~800ms 또는 대원의 다음 질문 시작 시점에 직전 발언을 확정 → 후보별 final 결과 → 기존 `sttCommit()` → 관제 브로드캐스트 | **4개 후보 모두 이 방식으로 비교** |
| 2 (후순위) | 스트리밍 단어 자막 — 말하는 도중부터 | `gpt-live-transcribe` 델타, Deepgram interim, Google interim results | 필요할 때만 추가 비교 |

- **단어별 실시간 자막을 우선하지 않는 이유**: 관제 화면의 목적은 자막이 아니라 **카드 값**입니다. 발언 단위 반영이 되면 10분 문진 기준 66원(`gpt-transcribe`)으로 끝날 일을, 단어 단위 스트리밍은 241원(`gpt-live-transcribe`)으로 **3.7배** 비용을 들여 처리하게 됩니다. 오인식을 말하는 도중에 잡아야 하는 요구가 확인되면 그때 2순위로 올립니다.
- OpenAI의 두 후보는 같은 계열 모델에서 **턴 단위(`gpt-transcribe`, $0.0045/분)** 와 **스트리밍(`gpt-live-transcribe`, $0.017/분)** 으로 갈리므로, “같은 회사·다른 방식”의 순수 비교가 가능합니다.
- v2.12에는 이미 **음성 종료 이벤트를 관제에 즉시 반영**하는 경로가 있으므로, 후보를 바꿔도 앱 구조는 그대로 씁니다.
- 후보별로 비교할 때도 **모드(턴 단위/스트리밍)를 고정**하고 5분·10분 두 길이로만 나눠 측정합니다.

## 5. 선정 전 4대 시험 기준 (동일 조건)

**조건**: 같은 구급태블릿 1대, 같은 가상 대본(10문장), 평소 목소리·마스크, 실제 현장과 비슷한 소음. 4개 후보를 같은 조건에서 각 3회 반복합니다.

| # | 비교 항목 | 측정 방법 | 합격 기준(제안) | 기록 |
|---|---|---|---|---|
| ① | **짧은 답변 누락** (“아니요”·“네”·“몰라요”) | 단독 발화 3회씩 넣고 카드 값 확인 | **100% 반영** | 카드 값, 근거 문장, 누락 횟수 |
| ② | **숫자 오인식** (나이·혈압·맥박·SpO₂·발병 시각) | 대본에 숫자 6개 고정, 원문과 대조 | **오인식 0건**(정정 발화 시 `63세 → 64세` 이력 표시 확인) | 원문 / 인식값 / 정정 여부 |
| ③ | **발언 종료 → 관제카드 반영 지연** | 발화 종료 시각과 관제 카드 표시 시각의 차이 | **중앙값 1초 이내**(v2.12 규칙 모드 실측 약 160ms) | p50 / p95 / 최대 |
| ④ | **녹음 파일에 대원·환자 목소리 모두 포함** | 녹음 파일 재생, 두 화자 발화 구간 확인 | **두 목소리 모두**, 문진 전체 길이 유지 | 파일 길이, 누락 구간, 동시 발화 구간 |

- 시험 결과는 v2.12의 **10문장 시험 리포트 JSON** 형식을 그대로 써서 후보·모드별로 쌓고, ①②③④ 네 항목만 열로 추가합니다.
- 4개 후보 중 ①②를 통과하지 못하면 그 후보는 비용과 무관하게 탈락시킵니다. ③④는 통과 후 **비용·국외 이전 조건과 함께** 최종 판단합니다.

---

## 6. 참고 — 국내 사업자 후보(RTZR·CLOVA) 포함 6곳 비교

국외 이전이 사내 규정상 어려우면 아래 두 곳을 같은 4대 시험으로 함께 봅니다. 비용은 Google과 비슷하거나 낮고, 국내 사업자라 보안 검토가 수월합니다.

| 항목 | RTZR (리턴제로) | CLOVA Speech (스트리밍) | Google STT v2 | OpenAI `gpt-live-transcribe` | Deepgram Nova-3 | OpenAI `gpt-transcribe` |
|---|---|---|---|---|---|---|
| 스트리밍 방식 | WebSocket(양방향) | WebSocket/REST | gRPC/REST `StreamingRecognize` | WebSocket/WebRTC | WebSocket | Realtime 커밋 턴 / 파일 |
| 공개 단가 | 1,000원/시간(VAT 별도) | 15초당 5원(장문 기준) → 20원/분 | $0.016/분 | $0.017/분 | $0.0077/분(정가) | $0.0045/분 |
| 10분 문진 1건 | 약 167원 | 약 200원 | 약 224~227원 | 약 238~241원 | 약 108~111원 | 약 63~66원 |
| 화자 구분 | 지원 | 지원 | 지원(리전별) | 미지원(별도 모델) | 스트리밍 add-on $0.002/분 | 미지원(별도 모델) |
| 음성 처리 위치 | 국내 사업자(서울), 리전 명시 없음 | **한국 리전** | 도쿄·싱가포르·US·EU(서울 없음) | 미국 | 미국(리전 US·EU·AU·IN) | 미국 |
| 사내망 적합성 | ★★★☆ | ★★★☆ | ★★☆☆ | ★★☆☆ | ★☆☆☆ | ★★☆☆ |
| 온프레미스 | Enterprise On-Prem | VPC(별도 협의) | 없음 | 없음 | Dedicated/Self-hosted | 없음 |

- **RTZR**: 한국어 자유발화·통화 음성 특화, 가입 시 600분 무료, 가입 후 10초 최소 과금. 공개 문서에 **보관 리전이 명시되어 있지 않아** 계약서·DPA에서 처리·보관 위치와 보유 기간을 명시해야 합니다.
- **CLOVA Speech**: 리전이 **한국**으로 명시되어 국내 상주 요구에 가장 맞습니다. 스트리밍 인식의 정확한 단가는 콘솔 요금 계산기에서 확인해야 합니다(2026-11 기준 공개 페이지에 숫자 없음).
- 두 곳 모두 **브라우저에 키를 넣을 수 없어 중계 서버가 필요**합니다(§8).

## 7. 왜 별도 STT가 필요한가 (현 구조의 한계)

1. **Web Speech API는 외부 `MediaStream`을 받을 수 없습니다.** `SpeechRecognition`은 브라우저·OS 음성 서비스에 마이크를 직접 연결하는 API로, `getUserMedia` 스트림을 주입하는 파라미터가 표준에 없습니다. “한 번 연 마이크 스트림”을 녹음과 음성인식에 동시에 쓰는 구조를 만들 수 없습니다.
2. **안드로이드 크롬은 마이크를 한 API에만 줍니다.** `getUserMedia`가 마이크를 잡고 있으면 `SpeechRecognition`은 소리를 받지 못하고 조용히 끝납니다(v2.10에서 확인). 그래서 지금은 ‘문자 변환 우선’과 ‘녹음+문자 동시’를 나눠 쓰고, 동시 모드 실패 시 ‘문자 변환 우선으로 계속’으로 전환합니다.
3. **녹음과 실시간 문자 변환을 동시에** 하려면 마이크를 **한 번만** 열고 그 스트림을 ① `MediaRecorder`(파일 저장)와 ② **PCM 추출(AudioWorklet)** → WebSocket 두 갈래로 나눠야 합니다. 이 구조에서는 마이크 점유 충돌이 원천적으로 사라집니다.
4. 기존 **‘문자 변환 우선으로 계속’ 버튼은 그대로 유지**하고, 별도 STT는 새 모드(예: `micMode:'stream'`)로 추가해 실패 시 기존 Web Speech 경로로 되돌립니다.

```
getUserMedia({audio})  ──▶ MediaStream
   ├─ MediaRecorder(stream)                 → webm/opus 파일(재생·저장·백업)
   └─ AudioContext + AudioWorkletNode        → Float32 → Int16 PCM 16kHz mono
          └─ 20~40ms 프레임 → WebSocket(WSS) → STT 서비스
                 └─ final(발언 단위) transcript → 기존 sttCommit() → 관제 반영
```

- 샘플레이트 16 kHz mono, 브라우저 AudioContext(48 kHz)는 Worklet에서 다운샘플.
- **발언 확정**은 서비스 endpointing(무음 500~800ms)과 클라이언트 에너지 기반 VAD를 함께 씁니다. 확정 결과만 `sttCommit()`으로 흘려보내 **v2.12 진단 로그·10문장 시험 리포트를 그대로 재사용**합니다.
- 재연결: 세션 토큰 만료·네트워크 끊김 시 지수 백오프로 재연결하고, 끊긴 구간은 녹음 파일로 사후 보완합니다.

## 8. 키 보호·중계 서버 설계 (모든 후보 공통)

이 앱은 **공개 GitHub Pages**에 배포되므로 브라우저에 장기 API 키를 넣을 수 없습니다.

1. **경량 중계(권장)**: Cloudflare Worker / Supabase Edge Function / 사내 Node 1대
   - 브라우저 ↔ 중계: WSS(443) + 세션 토큰(짧은 만료, 방 코드·세션 ID에 묶음)
   - 중계 ↔ STT: 공급자 WebSocket, 키는 서버 환경변수에만 보관
   - 오디오는 **전달 후 저장하지 않음**(메모리 버퍼만), 진단 로그에도 원음 저장 금지
2. **공급자 단기 토큰**: OpenAI `client_secrets`, RTZR·Google 단기 토큰처럼 중계는 발급만 담당하고 오디오는 브라우저 ↔ 공급자 직접 연결. 키 노출은 없지만 **클라이언트 IP가 공급자에게 노출**되고 CORS·방화벽 이슈가 남습니다.
3. **사내 온프레미스**: RTZR Enterprise On-Prem / CLOVA VPC. 외부 전송이 없어 가장 안전하지만 초기 구축·GPU 운영 비용이 큽니다.

### 사내 보안망 체크리스트
- [ ] 허용 목적지: `api.openai.com`(WSS), `api.deepgram.com`(WSS), `speech.googleapis.com`(gRPC/443), `*.rtzr.ai`(WSS), `*.ncloud.com`(WSS) 중 선택
- [ ] 아웃바운드 443만 열면 되는지, 프록시 TLS 검사 장비가 WSS를 방해하지 않는지
- [ ] 개인정보(환자 음성·문진) **국외 이전 여부와 법적 근거**(국외이전 고지·동의) — 국내 사업자 선택 시 회피 가능
- [ ] 계약서에 처리·보관 위치, 보유 기간, 재학습(모델 개선) 사용 금지 조항 명시
- [ ] 중계 서버 접근 로그에 음성·전사문이 남지 않는지
- [ ] 장애 시 기존 Web Speech 경로(‘문자 변환 우선’)로 자동 폴백되는지

## 9. POC 계획 (v2.13 후보)

1. **동일 조건 비교**: §5의 4대 항목 + v2.12의 10문장 시험 리포트(`수신 문장 수 / 빠진 문장 / 숫자·부정 반영 / 녹음 유무 / 재시작 공백 / 관제 도착 지연`).
2. **대상**: `gpt-transcribe`(턴 단위), Deepgram Nova-3(턴 단위), Google STT v2(턴 단위), `gpt-live-transcribe`(스트리밍) — 국내 상주가 필요하면 RTZR·CLOVA 추가.
3. **조건**: 실제 구급태블릿 1대, 조용한 실내 + 소음 환경(사이렌·도로 소음 재생), 평소 목소리·마스크 착용, 10문장 3회 반복.
4. **합격 기준(제안)**: 10문장 중 9문장 이상 수신, **“아니요”·“네” 100% 수신**, 관제 도착 지연 중앙값 1초 이내, 10분 세션 중 재연결 0회.
5. **산출물**: 후보·모드별 시험 리포트 JSON + 진단 로그 JSON + 녹음 파일 샘플 3건.

## 10. 참고 자료 (2026-12-02 확인)

- OpenAI API Pricing(전사 모델 $0.0045·$0.017/분) — https://developers.openai.com/api/docs/pricing
- OpenAI GPT-Transcribe 모델 — https://developers.openai.com/api/docs/models/gpt-transcribe
- OpenAI GPT-Live-Transcribe 모델 — https://developers.openai.com/api/docs/models/gpt-live-transcribe
- OpenAI Realtime transcription(커밋 턴) — https://developers.openai.com/api/docs/guides/realtime-transcription
- OpenAI 전사 워크플로 선택 — https://developers.openai.com/api/docs/guides/transcription
- OpenAI Data controls(학습 미사용·남용 로그·ZDR) — https://developers.openai.com/api/docs/guides/your-data
- OpenAI Data residency(US·EU·AU·IN·JP) — https://developers.openai.com/api/docs/guides/data-residency
- Deepgram Pricing(Nova-3 정가 $0.0077·프로모 $0.0048·화자 구분 $0.002/분) — https://deepgram.com/pricing
- Deepgram Your data(글로벌=미국, 리전, MIP·mip_opt_out) — https://developers.deepgram.com/trust-security/your-data
- Deepgram Regional Endpoints — https://developers.deepgram.com/reference/regional-endpoints
- Google Cloud Speech-to-Text Pricing(V2 Standard $0.016/분) — https://cloud.google.com/speech-to-text/pricing
- Google STT 지원 언어·리전 — https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages
- Google STT 리전 엔드포인트(US/EU 상주) — https://cloud.google.com/speech-to-text/docs/endpoints
- RTZR STT 요금 — https://developers.rtzr.ai/docs/pricing/
- RTZR STT 소개 — https://www.rtzr.ai/stt
- CLOVA Speech 사용 준비(리전 한국·요금) — https://guide.ncloud-docs.com/docs/clovaspeech-spec
- CLOVA Speech 상품 페이지 — https://www.ncloud.com/product/aiService/clovaSpeech
- 한국어 STT 벤치마크(참고) — https://speko.com/benchmarks/stt-multilingual/ko · https://voiceping.net/en/blog/research-voiceping-asr-model-v01-benchmark/
- 리턴제로 ISO 27001 인증서 — https://callabo.ai/callabo/security/certificate.pdf

> 벤치마크 수치는 데이터셋·측정 방법이 서로 달라 직접 비교할 수 없습니다. 최종 선택은 §5의 실기기 4대 항목 시험 결과로 결정하는 것을 권합니다.
