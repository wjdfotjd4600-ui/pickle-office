# 별도 실시간 STT 후보 검토 — 단일 스트림(녹음 + 문자 동시) 구조 (v2.12)

> 작성 2026-12-02 · 대상: 구급문진 PWA(`ems/`) v2.12 · 요금·사양은 **2026-12-02 확인값**이며 변동될 수 있습니다. 결제 전에 각 사 요금 페이지와 계약 조건을 다시 확인하세요.

## 0. 결론 요약

| 순위 | 후보 | 한 줄 판단 | 10분 문진 1건 비용(추정) |
|---|---|---|---|
| 1 | **RTZR(리턴제로) 스트리밍 STT** | 국내 사업자·한국어 특화·시간당 1,000원으로 저렴. 사내망·개인정보 검토가 가장 수월 | 약 **167원** (VAT 별도) |
| 2 | **NAVER Cloud CLOVA Speech (스트리밍)** | 국내 리전(한국)·한국어 강점. 스트리밍 단가는 콘솔 요금 계산기로 확인 필요 | 약 **200원** (15초 5원 기준, VAT 별도) |
| 3 | **Google Cloud Speech-to-Text v2 (Streaming)** | 인식 품질·문서·SDK 성숙. 다만 **국내 리전 없음**(한국어는 도쿄·싱가포르·US/EU) → 해외 전송 | 약 **224원** ($0.016/분) |
| 4 | **OpenAI Realtime transcription (`gpt-live-transcribe`)** | 구현 단순·레이턴시 튜닝 용이. 미국 처리, 국내 리전 없음 | 약 **238원** ($0.017/분) |
| 5 | **Deepgram Nova-3 Streaming** | 저렴·스트리밍 성숙. 독립 벤치마크에서 **한국어 정확도가 상대적으로 낮게** 보고됨. 국내/아시아 리전 없음 | 약 **67원** ($0.0048/분) |

- **권고**: 1차 POC는 **RTZR 스트리밍**, 2차는 **CLOVA Speech 스트리밍**으로 같은 10문장 대본을 A/B 비교. 두 곳 모두 국내 사업자라 사내 보안 검토와 지연시간에서 유리합니다.
- 국내 상주가 필요 없다면 **Google STT v2**가 기능·문서 측면에서 가장 무난합니다. **Deepgram은 가격이 가장 낮지만 한국어 정확도 리스크**가 있어, POC에서 반드시 실측해야 합니다.
- 어떤 후보든 **브라우저에서 API 키를 직접 넣는 방식은 공개 GitHub Pages 특성상 불가**합니다. **중계 서버(키 보관 + WebSocket 프록시)** 가 필요합니다(§5).

---

## 1. 왜 별도 STT가 필요한가 (현 구조의 한계)

1. **Web Speech API는 외부 `MediaStream`을 받을 수 없다.** `SpeechRecognition`은 브라우저·OS의 음성 서비스에 마이크를 직접 연결하는 API로, `getUserMedia`로 만든 스트림을 주입하는 파라미터가 표준에 없습니다. 따라서 “한 번 연 마이크 스트림”을 녹음(MediaRecorder)과 음성인식에 동시에 쓰는 구조를 Web Speech API로는 만들 수 없습니다.
2. **안드로이드 크롬은 마이크를 한 API에만 준다.** `getUserMedia`가 마이크를 잡고 있으면 `SpeechRecognition`은 소리를 받지 못하고 조용히 끝납니다(v2.10에서 확인). 그래서 지금은 ‘문자 변환 우선’과 ‘녹음+문자 동시’를 나눠 쓰고, 동시 모드 실패 시 ‘문자 변환 우선으로 계속’으로 전환합니다.
3. **녹음과 실시간 문자 변환을 동시에** 하려면, 마이크를 **한 번만** 열고 그 스트림을 ① `MediaRecorder`(파일 저장)와 ② **PCM 추출(AudioWorklet)** → WebSocket(STT 서비스) 두 갈래로 나눠야 합니다. 이 구조에서는 마이크 점유 충돌이 원천적으로 사라집니다.
4. 기존 **‘문자 변환 우선으로 계속’ 버튼은 그대로 유지**합니다. 별도 STT는 새 모드(예: `micMode:'stream'`)로 추가하고, 실패하면 기존 Web Speech 경로로 되돌릴 수 있게 합니다.

### 단일 스트림 구조(권장)

```
getUserMedia({audio})  ──▶ MediaStream
   ├─ MediaRecorder(stream)                 → webm/opus 파일(재생·저장·Whisper 백업)
   └─ AudioContext + AudioWorkletNode        → Float32 → Int16 PCM 16kHz mono
          └─ 20~40ms 프레임 → WebSocket(WSS) → STT 서비스
                 └─ partial / final transcript → 기존 sttHandleResult() 경로로 주입
```

- 샘플레이트: 16 kHz mono(대부분 서비스 권장). 브라우저 AudioContext는 48 kHz이므로 Worklet에서 다운샘플.
- 전송: 20~40 ms 프레임(320~640 샘플) 또는 100 ms 묶음. `binaryType='arraybuffer'`.
- 문장 확정: 서비스의 endpointing(무음 500~800 ms) + 클라이언트 에너지 기반 VAD 보조. 확정 결과는 기존 `sttCommit()`으로 흘려보내 **v2.12 진단 로그·10문장 시험 리포트를 그대로 재사용**합니다.
- 재연결: 세션 토큰 만료·네트워크 끊김 시 지수 백오프로 재연결하고, 끊긴 구간은 녹음 파일로 사후 보완.

---

## 2. 후보별 비교표

| 항목 | RTZR (Sommers/Whisper 스트리밍) | CLOVA Speech (스트리밍) | Google STT v2 Streaming | OpenAI Realtime (`gpt-live-transcribe`) | Deepgram Nova-3 Streaming |
|---|---|---|---|---|---|
| 한국어 강점 | 한국어 전용 엔진. 자사 표기 오류율 4.66%(한국어 통화 음성), 국내 1,500만 시간 학습 | 한국어 특화(NEST). 자사 “경쟁사 대비 5% 이상 정확” 표기(구 자료) | 한국어 지원(모델 `long`/`short`/`chirp_2/3`). 품질 안정적이나 도메인 튜닝은 약함 | GPT-4o 계열, 다국어 강함. 도메인 용어는 프롬프트/키워드로 보완 | Nova-3 한국어 정식 지원(2026-08 개선). 독립 벤치마크에서 한국어 CER 11.6%로 상대적 열위 보고 |
| 스트리밍 방식 | WebSocket(양방향) | WebSocket/REST(스트리밍 인식) | gRPC/REST `StreamingRecognize`(WebSocket 아님) | WebSocket/WebRTC | WebSocket |
| 공개 단가 | **1,000원/시간** (T1, 월 1,000시간까지, VAT 별도) | 15초당 **5원**(장문 인식 기준, VAT 별도) → 20원/분 | **$0.016/분**(Standard, 월 50만 분까지) | **$0.017/분** | **$0.0048/분**(Nova-3 단일언어, PAYG 프로모) |
| 10분 문진 1건 | 약 167원 | 약 200원 | 약 224원(≈$0.16) | 약 238원(≈$0.17) | 약 67원(≈$0.048) |
| 1시간 | 1,000원 | 1,200원 | 약 1,344원(≈$0.96) | 약 1,428원(≈$1.02) | 약 403원(≈$0.288) |
| 최소 과금 | 10초/세션 | 15초 단위 올림 | 1초 단위 | 분 단위 | 초 단위(무음도 과금, 블록 올림 없음) |
| 무료 체험 | 가입 시 600분 | 월 20분(Free 도메인) | 월 60분(V1 기준, V2 크레딧 정책 확인) | 별도 크레딧 정책 | $200 크레딧 |
| 음성 처리 위치 | **국내 사업자(서울)**. 공개 문서에 리전 명시는 없어 **계약 시 보관·처리 위치 확인 필요** | **한국 리전**(NCloud 지원 리전 “한국”, VPC/Classic) | 한국어 지원 리전: `asia-northeast1`(도쿄), `asia-southeast1`(싱가포르), `global`, `us`, `eu` 등. **`asia-northeast3`(서울) 없음**. 데이터 상주는 US/EU 리전 엔드포인트만 보장 | **미국**(기본) · EU 상주 옵션 일부. 국내 리전 없음 | 글로벌 엔드포인트는 **미국** 처리(2027-01-31 이후 미국 외 라우팅 가능). 리전: US/EU/AU/IN — **아시아 없음** |
| 브라우저 직접 연결 | 키 노출 → **불가**(중계 필요) | 키 노출 → **불가**(중계 필요) | 서비스 계정 토큰 필요 → **중계 필수** | 키 노출 → **불가**(중계 필요) | 키 노출 → **불가**(중계 필요) |
| 사내 보안망 적합성 | ★★★☆ 국내 사업자·ISO 27001, 온프레미스 옵션 | ★★★☆ 국내 리전·VPC, 사내 계약 용이 | ★★☆☆ 해외(도쿄/싱가포르/US) 전송, 방화벽 허용 필요 | ★★☆☆ 미국 전송, API 키·조직 정책 검토 | ★☆☆☆ 미국 전송, 한국어 품질 리스크 |
| 온프레미스 | **Enterprise On-Prem 제공** | VPC 내 구성(별도 협의) | 없음 | 없음 | Dedicated/Self-hosted(별도 계약) |

> 요금은 부가세·환율(1 USD ≈ 1,400원 가정)에 따라 달라집니다. RTZR·CLOVA는 VAT 별도.

---

## 3. 후보별 상세

### 3.1 RTZR(리턴제로) — 1순위 권고
- **강점**: 한국어 자유발화·통화 음성에 특화. 자사 벤치마크 한국어 오류율 4.66%, 2024년 공개 비교에서도 리턴제로 CER 6.18%로 가장 낮았습니다. 스트리밍·배치 모두 시간당 1,000원(T1)으로 저렴하고, 가입 시 600분 무료.
- **기능**: 화자분리, 문장부호, 숫자/영어 변환, 키워드 부스팅(‘산소포화도’, ‘수축기’ 같은 용어 등록에 유리), 단어 타임스탬프.
- **주의**: 공개 문서에 **데이터 보관 리전이 명시되어 있지 않습니다.** 국내 사업자(서울)이고 ISO 27001 인증(콜라보 서비스 기준, 2024-12~2027-12)을 보유하지만, 구급 문진은 민감정보이므로 **계약서·DPA에서 처리·보관 위치와 보유 기간을 명시**해야 합니다.
- **연동**: WebSocket 스트리밍. `client_id`/`client_secret`으로 토큰 발급 → 중계 서버에서 토큰만 브라우저에 단기 발급하는 방식이 안전.

### 3.2 NAVER Cloud CLOVA Speech — 2순위
- **강점**: 리전이 **한국**으로 명시되어 있어 국내 상주 요구에 가장 맞습니다. 한국어 인식 품질이 안정적이고, 키워드 부스팅·화자분리 지원.
- **요금**: 장문 인식 기준 15초당 5원(20원/분, 1,200원/시간). **스트리밍 인식의 정확한 단가는 공개 페이지에 숫자로 나오지 않고 콘솔 요금 계산기에서 확인**해야 합니다(2026-11 기준). Free 플랜 월 20분.
- **주의**: 도메인·플랜 구조(Free/Basic)와 Object Storage 연동이 필요할 수 있어 초기 설정이 다소 번거롭습니다. VPC 사설 구성은 별도 협의.

### 3.3 Google Cloud Speech-to-Text v2 — 품질·문서 무난
- **강점**: `long`/`short`/`chirp_2`/`chirp_3` 등 한국어 모델 선택지, 자동 문장부호, 단어 신뢰도, 모델 적응(model adaptation) 지원. 문서·SDK·샘플이 가장 풍부.
- **주의 1 — 국내 리전 없음**: 2026-12 문서의 한국어 지원 리전은 `asia-northeast1`, `asia-southeast1`, `global`, `us`, `eu`, `europe-west4` 등이며 **서울(`asia-northeast3`)은 없습니다.** 오디오는 도쿄·싱가포르 또는 미국으로 나갑니다.
- **주의 2 — 데이터 상주**: 상주 보장은 **US/EU 리전 엔드포인트**에 한정됩니다. 국내 상주가 필요하면 이 후보는 제외됩니다.
- **연동**: 브라우저에서 직접 쓰려면 서비스 계정 토큰이 필요해 **중계 서버 필수**(gRPC/WebSocket 브리지).

### 3.4 OpenAI Realtime transcription — 구현 단순
- **강점**: `gpt-live-transcribe`(또는 `gpt-realtime-whisper`)로 WebSocket 스트리밍, 지연-정확도 튜닝(`delay: minimal/low/medium/high`), 키워드 힌트. 기존 OpenAI 키·조직을 그대로 쓸 수 있어 도입이 빠릅니다.
- **요금**: 분당 $0.017(시간당 약 $1.02). 파일 변환은 `gpt-4o-transcribe` $0.006/분, Whisper $0.006/분 — **종료 후 전체 변환은 기존 Whisper 경로 유지가 저렴**합니다.
- **주의**: 미국 처리, 국내 리전 없음. 의료 정보를 해외 LLM 사업자에게 보내는 것에 대한 사내 검토가 필요합니다.

### 3.5 Deepgram Nova-3 — 최저가, 한국어 리스크
- **강점**: 분당 $0.0048로 가장 저렴, WebSocket 스트리밍 성숙, 무음 과금 없음(초 단위), $200 크레딧.
- **주의**: 한국어는 Nova-3에서 정식 지원되지만 **독립 벤치마크에서 상대적 열위**가 보고됩니다(예: Speko 2026-08 한국어 CER 11.6% vs GPT-4o Transcribe 4.9%, Soniox 4.2%). VoicePing 2026-09 벤치마크에서도 한국어 WER 44.8%로 조사 대상 중 낮은 편이었습니다. 벤치마크마다 데이터·측정법이 달라 단정할 수 없으나, **현장 소음·마스크·빠른 말투** 조건에서 실측이 필요합니다.
- **데이터 위치**: 글로벌 엔드포인트는 현재 미국 처리이나 2027-01-31 이후 미국 외 라우팅 가능. 리전은 US/EU/AU/IN만 제공(아시아 없음). `mip_opt_out=true`로 보관을 막을 수 있습니다.

---

## 4. 비용 시나리오 (10분 문진 기준)

가정: 1회 문진 10분, 환율 1 USD = 1,400원, VAT 별도.

| 후보 | 1건 | 100건/월 | 1,000건/월 |
|---|---|---|---|
| RTZR | 167원 | 16,700원 | 167,000원 |
| CLOVA Speech | 200원 | 20,000원 | 200,000원 |
| Google STT v2 | 224원 | 22,400원 | 224,000원 |
| OpenAI realtime | 238원 | 23,800원 | 238,000원 |
| Deepgram Nova-3 | 67원 | 6,700원 | 67,000원 |

- 문진 시간이 평균 5분이면 위 금액의 절반, 20분이면 두 배입니다.
- 별도로 **중계 서버** 비용(월 수천~수만 원: Cloudflare Workers/Supabase Edge Functions 소액, 사내 VM이면 고정비)과 **녹음 파일 저장** 비용이 추가됩니다.
- RTZR은 월 1,000시간 초과 시 구간 할인(500원/시간), CLOVA는 계정 단위 요금제, Google은 월 50만 분 초과 시 단가 인하가 있습니다.

---

## 5. 키 보호·중계 서버 설계 (모든 후보 공통)

이 앱은 **공개 GitHub Pages**에 배포되므로 브라우저에 장기 API 키를 넣을 수 없습니다. 다음 중 하나가 필요합니다.

1. **경량 중계(권장)**: Cloudflare Worker / Supabase Edge Function / 사내 Node 1대
   - 브라우저 ↔ 중계: WSS(443) + 세션 토큰(짧은 만료, 방 코드·세션 ID에 묶음)
   - 중계 ↔ STT: 공급자 WebSocket, 키는 서버 환경변수에만 보관
   - 오디오는 **전달 후 저장하지 않음**(메모리 버퍼만). 진단 로그에도 원음 저장 금지.
2. **공급자 단기 토큰**: RTZR·Google처럼 단기 토큰 발급이 가능한 경우, 중계는 토큰 발급만 담당하고 오디오는 브라우저 ↔ 공급자 직접 연결. 키 노출은 없지만 **클라이언트 IP가 공급자에게 노출**되고 CORS·방화벽 이슈가 남습니다.
3. **사내 온프레미스**: RTZR Enterprise On-Prem / CLOVA VPC 구성. 외부 전송이 없어 보안상 가장 안전하지만 초기 구축·GPU 운영 비용이 큽니다.

### 사내 보안망 체크리스트
- [ ] 허용해야 할 목적지: `*.rtzr.ai`(WSS), `*.ncloud.com`(WSS), `speech.googleapis.com`(gRPC/443), `api.openai.com`(WSS), `api.deepgram.com`(WSS) 중 선택
- [ ] 아웃바운드 443만 열면 되는지, 프록시 TLS 검사 장비가 WSS를 방해하지 않는지
- [ ] 개인정보(환자 음성·문진) 국외 이전 여부와 법적 근거(국외이전 고지·동의) — 국내 사업자 선택 시 회피 가능
- [ ] 계약서에 처리·보관 위치, 보유 기간, 재학습(모델 개선) 사용 금지 조항 명시
- [ ] 중계 서버 접근 로그에 음성·전사문이 남지 않는지
- [ ] 장애 시 기존 Web Speech 경로(‘문자 변환 우선’)로 자동 폴백되는지

---

## 6. POC 계획 (v2.13 후보)

1. **동일 조건 비교**: v2.12의 **10문장 시험 리포트**를 그대로 사용해 모드별 `수신 문장 수 / 빠진 문장 / 숫자·부정 반영 / 녹음 유무 / 재시작 공백 / 관제 도착 지연`을 기록.
2. **대상**: RTZR 스트리밍, CLOVA Speech 스트리밍 (+ 필요 시 Google STT v2).
3. **조건**: 실제 구급태블릿 1대, 조용한 실내 + 소음 환경(사이렌·도로 소음 재생), 평소 목소리·마스크 착용, 10문장 3회 반복.
4. **합격 기준(제안)**: 10문장 중 9문장 이상 수신, `"아니요"`·`"네"` 100% 수신, 관제 도착 지연 중앙값 1초 이내, 10분 세션 중 재연결 0회.
5. **산출물**: 모드별 시험 리포트 JSON + 진단 로그 JSON + 녹음 파일 샘플 3건.

---

## 7. 참고 자료 (2026-12-02 확인)

- Deepgram Pricing — https://deepgram.com/pricing (Nova-3 streaming $0.0048/분, 2026-12 프로모)
- Deepgram Regional Endpoints / Your Data — https://developers.deepgram.com/reference/regional-endpoints · https://developers.deepgram.com/trust-security/your-data
- Deepgram Nova-3 Korean 지원 — https://deepgram.com/blog/deepgram-expands-nova-3-with-11-new-languages-across-europe-and-asia
- OpenAI API Pricing — https://developers.openai.com/api/docs/pricing (`gpt-live-transcribe` $0.017/분)
- OpenAI Realtime transcription — https://developers.openai.com/api/docs/guides/realtime-transcription
- Google Cloud Speech-to-Text Pricing — https://cloud.google.com/speech-to-text/pricing (V2 Standard $0.016/분)
- Google STT 지원 언어·리전 — https://docs.cloud.google.com/speech-to-text/docs/speech-to-text-supported-languages (한국어: asia-northeast1/asia-southeast1/global/us/eu 등)
- Google STT 리전 엔드포인트(US/EU 상주) — https://cloud.google.com/speech-to-text/docs/endpoints
- RTZR STT 요금 — https://developers.rtzr.ai/docs/pricing/ (1,000원/시간, 600분 무료, 10초 최소 과금)
- RTZR STT 소개 — https://www.rtzr.ai/stt
- CLOVA Speech 사용 준비(리전 한국·요금 안내) — https://guide.ncloud-docs.com/docs/clovaspeech-spec
- CLOVA Speech 상품 페이지 — https://www.ncloud.com/product/aiService/clovaSpeech
- 한국어 STT 벤치마크(참고) — https://speko.com/benchmarks/stt-multilingual/ko · https://voiceping.net/en/blog/research-voiceping-asr-model-v01-benchmark/
- 리턴제로 ISO 27001 인증서 — https://callabo.ai/callabo/security/certificate.pdf

> 벤치마크 수치는 데이터셋·측정 방법이 서로 달라 직접 비교할 수 없습니다. 위 표의 순위는 **가격·국내 상주·한국어 특화도**를 함께 본 판단이며, 최종 선택은 §6의 실기기 10문장 시험 결과로 결정하는 것을 권합니다.
