create table if not exists public.app_state (
  id smallint primary key check (id = 1),
  state_json jsonb not null,
  revision bigint not null default 1 check (revision >= 1)
);

insert into public.app_state (id, state_json, revision)
values (1, '{"hornos":[],"eliminados":[],"perfiladoras":[]}'::jsonb, 1)
on conflict (id) do nothing;

create table if not exists public.pdfs (
  id uuid primary key,
  filename text not null,
  storage_path text not null unique,
  created_at timestamptz not null default now()
);

alter table public.app_state enable row level security;
alter table public.pdfs enable row level security;
revoke all on public.app_state from anon, authenticated;
revoke all on public.pdfs from anon, authenticated;
grant select, update on public.app_state to service_role;
grant select, insert on public.pdfs to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('ppms-pdfs', 'ppms-pdfs', false, 15728640, array['application/pdf'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
