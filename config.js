/* 합동 비서실 · 공개 설정
   – anon public key는 브라우저에 노출되는 공개 키입니다 (RLS 정책으로 보호).
   – service_role 키·DB 비밀번호는 절대 이 파일/저장소에 넣지 마세요. */
window.PICKLE_OFFICE_CONFIG = {
  supabaseUrl: "https://ikndiebodblfrfozteeb.supabase.co",
  supabaseAnonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlrbmRpZWJvZGJsZnJmb3p0ZWViIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYwMTUxNDUsImV4cCI6MjExMTU5MTE0NX0.Oin2wvtf5jtokXs3unv1mvQ8fHunqzg49ad8IFyCrAI",
  askGptUrl: "",     // 예: https://ikndiebodblfrfozteeb.supabase.co/functions/v1/ask-gpt
  pin: "4600"
};
