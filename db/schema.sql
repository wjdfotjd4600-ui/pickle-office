-- =========================================================
--  합동 비서실 · Supabase 스키마 / 시드
--  Supabase Dashboard → SQL Editor 에 붙여 넣고 RUN
--  (여러 번 실행해도 안전하도록 작성)
-- =========================================================

create extension if not exists pgcrypto;

-- ---------- tables ----------
create table if not exists public.messages (
  id          uuid primary key default gen_random_uuid(),
  room        text not null,
  sender      text not null,
  content     text not null,
  mentions    text[] default '{}',
  status      text default 'done',
  created_at  timestamptz default now()
);

create table if not exists public.agents (
  id          text primary key,
  name        text not null,
  room        text not null,
  status_text text,
  state       text default 'working',
  updated_at  timestamptz default now()
);

create table if not exists public.tasks (
  id          uuid primary key default gen_random_uuid(),
  title       text not null,
  room        text not null,
  assignee    text,
  status      text default 'todo',
  due_date    text,
  created_by  text,
  created_at  timestamptz default now()
);

-- ---------- indexes ----------
create index if not exists messages_room_created_idx on public.messages (room, created_at desc);
create index if not exists messages_created_idx      on public.messages (created_at desc);
create index if not exists tasks_status_idx          on public.tasks (status, created_at);
create index if not exists tasks_created_idx         on public.tasks (created_at);

-- ---------- grants (Data API) ----------
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.messages to anon, authenticated;
grant select, insert, update, delete on public.agents   to anon, authenticated;
grant select, insert, update, delete on public.tasks    to anon, authenticated;

-- ---------- RLS ----------
alter table public.messages enable row level security;
alter table public.agents   enable row level security;
alter table public.tasks    enable row level security;

drop policy if exists "messages read"   on public.messages;
drop policy if exists "messages insert" on public.messages;
drop policy if exists "messages update" on public.messages;
drop policy if exists "messages delete" on public.messages;
create policy "messages read"   on public.messages for select using (true);
create policy "messages insert" on public.messages for insert with check (true);
create policy "messages update" on public.messages for update using (true) with check (true);
create policy "messages delete" on public.messages for delete using (true);

drop policy if exists "agents read"   on public.agents;
drop policy if exists "agents insert" on public.agents;
drop policy if exists "agents update" on public.agents;
drop policy if exists "agents delete" on public.agents;
create policy "agents read"   on public.agents for select using (true);
create policy "agents insert" on public.agents for insert with check (true);
create policy "agents update" on public.agents for update using (true) with check (true);
create policy "agents delete" on public.agents for delete using (true);

drop policy if exists "tasks read"   on public.tasks;
drop policy if exists "tasks insert" on public.tasks;
drop policy if exists "tasks update" on public.tasks;
drop policy if exists "tasks delete" on public.tasks;
create policy "tasks read"   on public.tasks for select using (true);
create policy "tasks insert" on public.tasks for insert with check (true);
create policy "tasks update" on public.tasks for update using (true) with check (true);
create policy "tasks delete" on public.tasks for delete using (true);

-- ---------- Realtime ----------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    execute 'alter publication supabase_realtime add table public.messages';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agents'
  ) then
    execute 'alter publication supabase_realtime add table public.agents';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'tasks'
  ) then
    execute 'alter publication supabase_realtime add table public.tasks';
  end if;
end $$;

-- updated_at 자동 갱신 (에이전트 상태)
create or replace function public.touch_agents_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists trg_agents_touch on public.agents;
create trigger trg_agents_touch
  before update on public.agents
  for each row execute function public.touch_agents_updated_at();

-- ---------- seed: agents ----------
insert into public.agents (id, name, room, status_text, state) values
  ('woonambot', '우남봇', '작전실',        '10분 루틴 · 체험단 신청 점검 중', 'working'),
  ('raebot',    '래봇',   '블로그 스튜디오', 'mp4602 리뷰 초안 작성 중',        'working'),
  ('gpt',       'GPT',    '재테크 상황실',  '@GPT 로 호출하면 바로 답합니다',      'idle')
on conflict (id) do update
  set name = excluded.name,
      room = excluded.room,
      status_text = excluded.status_text,
      state = excluded.state,
      updated_at = now();

-- ---------- seed: messages ----------
insert into public.messages (room, sender, content, mentions)
select v.room, v.sender, v.content, v.mentions
from (values
  ('작전실', '우남봇', '합동 비서실 문을 열었습니다. 10분 루틴으로 체험단 신청·공공설문·핫딜헌터를 돌리고 있고, 막히는 화면은 바로 알려 드릴게요.', '{}'::text[]),
  ('블로그 스튜디오', '래봇', 'mp4602 리뷰 초안 3건 정리 중입니다. 발행은 래성 님 최종 승인 받고 올릴게요.', '{}'::text[]),
  ('재테크 상황실', 'GPT', '@GPT 를 부르면 이 방에서 요약·계산·정리를 도와드립니다. 지금은 대기 중이에요.', '{}'::text[])
) as v(room, sender, content, mentions)
where not exists (select 1 from public.messages);

-- ---------- seed: tasks ----------
insert into public.tasks (title, room, assignee, status, due_date, created_by)
select v.title, v.room, v.assignee, v.status, v.due_date, '정래성'
from (values
  ('백프로숯불꼬치 평일 예약',      '작전실',        'woonambot', 'doing', null),
  ('모빌리티 랩 주간 색인 관리',     '블로그 스튜디오', 'raebot',    'doing', null),
  ('12월 공공설문·핫딜헌터 응모',    '재테크 상황실',  'woonambot', 'todo',  '12/01'),
  ('11월 체험단 발표 결과 정리',     '회의실',        'raebot',    'done',  '11/29')
) as v(title, room, assignee, status, due_date)
where not exists (select 1 from public.tasks);
