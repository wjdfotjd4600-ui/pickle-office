// Supabase Edge Function · ems-ai
// 구급 문진 앱(ems)에서 OpenAI 호출을 대신 수행하는 프록시입니다.
// 브라우저에 API 키를 두지 않고, 서버(Deno.env)에 저장된 OPENAI_API_KEY로 호출합니다.
//
// ※ 2026-12-02 기준 **미배포 · 앱에서 호출하지 않음**:
//    래성 님 결정으로 OpenAI 키 연결을 보류하고 기본 규칙 모드로 시험하기로 했습니다.
//    앱은 ⚙ 설정에 직접 넣은 키가 있을 때만 OpenAI를 호출하므로, 이 함수가 없어도 동작에 영향이 없습니다.
//    나중에 키를 서버에 두고 쓰기로 하면 아래 순서로 배포하면 됩니다.
// 배포:
//   supabase functions deploy ems-ai --project-ref ikndiebodblfrfozteeb
//   supabase secrets set OPENAI_API_KEY=sk-... --project-ref ikndiebodblfrfozteeb
//
// 요청(mode):
//   { "mode": "health" }                                  → { ok, configured, models, transcribe }
//   { "mode": "analyze", "messages": [...], "model"? }     → { ok, content, model }
//   { "mode": "transcribe", "audio_base64": "...", "mime"? } | multipart/form-data(file)
//                                                        → { ok, text }
// 키 값은 어떤 경우에도 응답에 담지 않습니다.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

const ALLOWED_MODELS = ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"];
const DEFAULT_MODEL = "gpt-4o-mini";
const WHISPER_MODEL = "whisper-1";
const MAX_AUDIO_BYTES = 24 * 1024 * 1024; // Whisper 업로드 한도(25MB) 아래
const MAX_MESSAGES = 24;
const MAX_CHARS = 24000;

type Msg = { role: string; content: string };

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method === "GET") return health();
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const ctype = (req.headers.get("content-type") || "").toLowerCase();
  const key = (Deno.env.get("OPENAI_API_KEY") || "").trim();

  try {
    if (ctype.startsWith("multipart/form-data")) return await handleMultipart(req, key);

    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400);
    }

    const mode = String(body.mode || "health");
    if (mode === "health") return health();
    if (!key) return json({ ok: false, error: "openai_key_missing", configured: false }, 503);

    if (mode === "analyze") return await handleAnalyze(body, key);
    if (mode === "transcribe") return await handleTranscribeJson(body, key);

    return json({ ok: false, error: "unknown_mode" }, 400);
  } catch (e) {
    return json({ ok: false, error: "server_error", detail: String(e).slice(0, 300) }, 500);
  }
});

function health(): Response {
  const key = (Deno.env.get("OPENAI_API_KEY") || "").trim();
  return json({
    ok: true,
    configured: Boolean(key),
    models: ALLOWED_MODELS,
    default_model: DEFAULT_MODEL,
    transcribe_model: WHISPER_MODEL,
    analyze: Boolean(key),
    transcribe: Boolean(key),
    time: new Date().toISOString(),
  }, 200);
}

async function handleAnalyze(body: Record<string, unknown>, key: string): Promise<Response> {
  const raw = Array.isArray(body.messages) ? body.messages as Msg[] : null;
  if (!raw || !raw.length) return json({ ok: false, error: "empty_messages" }, 400);

  let total = 0;
  const messages: Msg[] = [];
  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || typeof m.content !== "string") continue;
    const role = ["system", "user", "assistant"].includes(String(m.role)) ? String(m.role) : "user";
    const content = m.content.slice(0, MAX_CHARS);
    total += content.length;
    if (total > MAX_CHARS) break;
    messages.push({ role, content });
  }
  if (!messages.length) return json({ ok: false, error: "empty_messages" }, 400);

  const model = ALLOWED_MODELS.includes(String(body.model)) ? String(body.model) : DEFAULT_MODEL;

  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: typeof body.temperature === "number" ? body.temperature : 0.1,
      max_tokens: typeof body.max_tokens === "number" ? Math.min(body.max_tokens, 2000) : 900,
      response_format: { type: "json_object" },
      messages,
    }),
  });

  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    return json({ ok: false, error: "openai_error", status: r.status, detail: detail.slice(0, 500) }, 502);
  }

  const data = await r.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) return json({ ok: false, error: "empty_answer" }, 502);
  return json({ ok: true, content, model: data?.model ?? model }, 200);
}

async function handleTranscribeJson(body: Record<string, unknown>, key: string): Promise<Response> {
  const b64 = typeof body.audio_base64 === "string" ? body.audio_base64 : "";
  if (!b64) return json({ ok: false, error: "empty_audio" }, 400);

  let bytes: Uint8Array;
  try {
    const bin = atob(b64.replace(/^data:[^,]*,/, ""));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return json({ ok: false, error: "invalid_audio_base64" }, 400);
  }
  if (!bytes.length) return json({ ok: false, error: "empty_audio" }, 400);
  if (bytes.length > MAX_AUDIO_BYTES) return json({ ok: false, error: "audio_too_large" }, 413);

  const mime = String(body.mime || "audio/webm");
  return await transcribe(bytes, mime, String(body.filename || "audio.webm"), key);
}

async function handleMultipart(req: Request, key: string): Promise<Response> {
  if (!key) return json({ ok: false, error: "openai_key_missing", configured: false }, 503);
  const form = await req.formData();
  if (String(form.get("mode") || "transcribe") !== "transcribe") {
    return json({ ok: false, error: "unknown_mode" }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return json({ ok: false, error: "empty_audio" }, 400);
  if (file.size > MAX_AUDIO_BYTES) return json({ ok: false, error: "audio_too_large" }, 413);

  const bytes = new Uint8Array(await file.arrayBuffer());
  return await transcribe(bytes, file.type || "audio/webm", file.name || "audio.webm", key);
}

async function transcribe(
  bytes: Uint8Array,
  mime: string,
  filename: string,
  key: string,
): Promise<Response> {
  const fd = new FormData();
  const ext = (mime.split("/")[1] || "webm").replace(/[^a-z0-9]/gi, "") || "webm";
  const name = /\.[a-z0-9]{2,5}$/i.test(filename) ? filename : `audio.${ext}`;
  fd.append("file", new Blob([bytes], { type: mime }), name);
  fd.append("model", WHISPER_MODEL);
  fd.append("language", "ko");
  fd.append("response_format", "json");

  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: fd,
  });

  if (!r.ok) {
    const detail = await r.text().catch(() => "");
    return json({ ok: false, error: "openai_error", status: r.status, detail: detail.slice(0, 500) }, 502);
  }

  const data = await r.json();
  const text = String(data?.text || "").trim();
  if (!text) return json({ ok: false, error: "empty_text" }, 502);
  return json({ ok: true, text, model: WHISPER_MODEL }, 200);
}

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
