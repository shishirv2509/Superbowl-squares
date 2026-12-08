create table seasons (
  id bigint generated always as identity primary key,
  name text not null,
  team_a jsonb not null,
  team_b jsonb not null,
  kickoff_at timestamptz not null,
  squares_per_player int not null check (squares_per_player > 0),
  buy_in_cents int not null check (buy_in_cents >= 0),
  payout_cents jsonb not null,
  autolock_enabled boolean not null default true,
  locked_at timestamptz,
  created_at timestamptz not null default now()
);

create table players (
  id bigint generated always as identity primary key,
  season_id bigint not null references seasons(id) on delete cascade,
  name text not null,
  name_key text not null,
  token text not null unique,
  paid boolean not null default false,
  created_at timestamptz not null default now(),
  unique (season_id, name_key)
);

create table boards (
  id bigint generated always as identity primary key,
  season_id bigint not null references seasons(id) on delete cascade,
  quarter text not null check (quarter in ('Q1','Q2','Q3','FINAL')),
  row_numbers int[],
  col_numbers int[],
  unique (season_id, quarter)
);

create table squares (
  board_id bigint not null references boards(id) on delete cascade,
  row_idx int not null check (row_idx between 0 and 9),
  col_idx int not null check (col_idx between 0 and 9),
  player_id bigint not null references players(id) on delete cascade,
  primary key (board_id, row_idx, col_idx)
);
create index squares_player_id_idx on squares (player_id);

create table question_pool (
  id bigint generated always as identity primary key,
  year int not null,
  kind text not null check (kind in ('mc','ou','num')),
  prompt text not null,
  options jsonb,
  line numeric,
  auto_key text
);

create table season_questions (
  id bigint generated always as identity primary key,
  season_id bigint not null references seasons(id) on delete cascade,
  position int not null,
  kind text not null check (kind in ('mc','ou','num')),
  prompt text not null,
  options jsonb,
  line numeric,
  auto_key text,
  is_tiebreak boolean not null default false,
  voided boolean not null default false,
  correct text,
  unique (season_id, position)
);

create table answers (
  season_question_id bigint not null references season_questions(id) on delete cascade,
  player_id bigint not null references players(id) on delete cascade,
  value text not null,
  primary key (season_question_id, player_id)
);
create index answers_player_id_idx on answers (player_id);

create table scores (
  season_id bigint not null references seasons(id) on delete cascade,
  quarter text not null check (quarter in ('Q1','Q2','Q3','FINAL')),
  team_a int not null,
  team_b int not null,
  source text not null check (source in ('feed','manual')),
  updated_at timestamptz not null default now(),
  primary key (season_id, quarter)
);

create table payout_decisions (
  id bigint generated always as identity primary key,
  season_id bigint not null references seasons(id) on delete cascade,
  quarter text not null,
  note text,
  at timestamptz not null default now()
);

create table audit_log (
  id bigint generated always as identity primary key,
  season_id bigint references seasons(id) on delete cascade,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  subject text,
  old jsonb,
  new jsonb
);

create table lookup_failures (
  ip text not null,
  at timestamptz not null default now()
);
create index lookup_failures_ip_at_idx on lookup_failures (ip, at);
