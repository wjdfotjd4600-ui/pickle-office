// Supabase Edge Function · ask-gpt
// 프론트엔드에서 "@GPT" 멘션 시 호출합니다.
//
// 배포:
//   supabase functions deploy ask-gpt --project-ref ikndiebodblfrfozteeb
//   supabase secrets set OPENAI_API_KEY=sk-... --project-ref ikndiebodblfrfozteeb
//
// OPENAI_API_KEY 가 없으면 503 + fallback 안내를 돌려주고,
// 프론트엔드는 우남봇/래봇 루틴이 대신 답하도록 안내 문구를 남깁니다.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SYSTEM_PROMPT = `당신은 정래성 님의 합동 비서실에서 GPT 역할을 맡은 비서입니다.
- 한국어로 짧고 실용적으로 답합니다 (3문장 이내 권장).
- 우남봇은 체험단·공공설문·핫딜헌터 루틴, 래봇은 네이버 블로그(mp4601·mp4602) 운영·발행을 맡습니다.
- 발행·결제·예약처럼 되돌리기 어려운 일은 "래성 님 확인 후" 진행한다고 답합니다.
- 모르는 것은 모른다고 말하고 추측을 사실처럼 쓰지 않습니다.`;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  if (req.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  let body: { question?: string; room?: string } = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const question = (body.question || "").toString().slice(0, 4000).trim();
  const room = (body.room || "작전실").toString().slice(0, 60);
  if (!question) return json({ error: "empty_question" }, 400);

  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) {
    return json({
      error: "openai_key_missing",
      fallback: true,
      answer:
        "지금은 GPT 실시간 연결이 준비 중이에요. 대신 우남봇·래봇이 「" + room +
        "」 루틴에서 이 요청을 확인하도록 남겨 둡니다. (OpenAI API 키를 설정하면 바로 답합니다)",
    }, 503);
  }

  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: Deno.env.get("OPENAI_MODEL") || "gpt-4o-mini",
        temperature: 0.4,
        max_tokens: 500,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `[방: ${room}]\n${question}` },
        ],
      }),
    });

    if (!r.ok) {
      const detail = await r.text();
      return json({ error: "openai_error", status: r.status, detail: detail.slice(0, 500) }, 502);
    }

    const data = await r.json();
    const answer = data?.choices?.[0]?.message?.content?.trim() || "";
    if (!answer) return json({ error: "empty_answer" }, 502);

    return json({ answer, model: data?.model ?? null }, 200);
  } catch (e) {
    return json({ error: "fetch_failed", detail: String(e).slice(0, 300) }, 502);
  }
});

function json(payload: unknown, status: number) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}
