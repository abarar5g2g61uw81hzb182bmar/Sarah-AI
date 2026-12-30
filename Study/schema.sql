-- Run once in the Supabase SQL editor.
-- Fixes "permission denied for table brain_files" and empty History.

create table if not exists public.brain_files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  filename text not null,
  mimetype text,
  size integer default 0,
  extracted_text text,
  file_type text,
  created_at timestamptz default now()
);

create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text,
  updated_at timestamptz default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid references public.chats(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  role text not null,
  content text not null,
  created_at timestamptz default now()
);

alter table public.messages add column if not exists user_id uuid references auth.users(id) on delete cascade;

grant usage on schema public to anon, authenticated, service_role;
grant all on table public.brain_files to service_role;
grant all on table public.chats to service_role;
grant all on table public.messages to service_role;
grant select, insert, update, delete on table public.brain_files to authenticated;
grant select, insert, update, delete on table public.chats to authenticated;
grant select, insert, update, delete on table public.messages to authenticated;

alter table public.brain_files enable row level security;
alter table public.chats enable row level security;
alter table public.messages enable row level security;

drop policy if exists "Users manage own brain files" on public.brain_files;
drop policy if exists "Users manage own chats" on public.chats;
drop policy if exists "Users manage own messages" on public.messages;

create policy "Users manage own brain files" on public.brain_files
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Users manage own chats" on public.chats
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Users manage own messages" on public.messages
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

notify pgrst, 'reload schema';
