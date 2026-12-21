/**
 * Ordered, append-only SQL migrations. Never edit a migration that has shipped;
 * add a new one instead.
 */
export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "initial",
    sql: /* sql */ `
create extension if not exists pgcrypto;

create table if not exists settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- A cinematic universe groups a production bible, characters, locations and props.
create table if not exists universes (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  bible jsonb,
  analysis_status text not null default 'none',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists assets (
  id uuid primary key default gen_random_uuid(),
  universe_id uuid references universes(id) on delete set null,
  movie_id uuid,
  kind text not null,          -- image | video | audio | document | data
  role text not null,          -- reference | character_ref | location_ref | keyframe | clip | frame | voice | music | sfx | dialogue | subtitle | export | contact_sheet | analysis
  filename text not null,
  storage_key text not null,
  mime text not null,
  bytes bigint not null default 0,
  sha256 text not null,
  width int,
  height int,
  duration_s double precision,
  meta jsonb not null default '{}'::jsonb,
  approved boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists assets_universe_idx on assets(universe_id);
create index if not exists assets_movie_idx on assets(movie_id);
create index if not exists assets_sha_idx on assets(sha256);

create table if not exists characters (
  id uuid primary key default gen_random_uuid(),
  universe_id uuid not null references universes(id) on delete cascade,
  code text not null,          -- stable machine id used in storyboards, e.g. CHAR_ELENA
  name text not null,
  profile jsonb not null,
  refs jsonb not null default '{}'::jsonb,   -- view -> asset id (front, side, three_quarter, full_body, expressions, voice ...)
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (universe_id, code)
);

-- Locations, furniture, accessories and props share one reusable library.
create table if not exists set_elements (
  id uuid primary key default gen_random_uuid(),
  universe_id uuid not null references universes(id) on delete cascade,
  code text not null,
  kind text not null default 'location', -- location | prop | furniture | accessory
  name text not null,
  profile jsonb not null,
  refs jsonb not null default '{}'::jsonb,
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (universe_id, code)
);

create table if not exists movies (
  id uuid primary key default gen_random_uuid(),
  universe_id uuid not null references universes(id),
  title text not null default 'Untitled episode',
  mode text not null,          -- automatic | story | storyboard
  status text not null default 'queued', -- queued | running | paused | completed | failed | canceled
  stage text not null default 'queued',
  stage_progress double precision not null default 0,
  params jsonb not null,
  screenplay jsonb,
  storyboard jsonb,
  storyboard_version int not null default 0,
  edit jsonb not null default '{}'::jsonb,
  pause_reason text,
  error text,
  cancel_requested boolean not null default false,
  final_asset_id uuid references assets(id),
  export_version int not null default 0,
  estimated_cost double precision not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

create table if not exists shots (
  id uuid primary key default gen_random_uuid(),
  movie_id uuid not null references movies(id) on delete cascade,
  shot_key text not null,
  order_index int not null,
  spec jsonb not null,
  spec_version int not null default 1,
  status text not null default 'pending', -- pending | rendering | reviewing | retrying | approved | flagged | failed | canceled
  attempts int not null default 0,
  best_take_id uuid,
  qc_score double precision,
  error text,
  thumbnail_asset_id uuid references assets(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (movie_id, shot_key)
);

-- Every paid (or mock) provider call. purpose_key makes submissions idempotent.
create table if not exists predictions (
  id uuid primary key default gen_random_uuid(),
  purpose_key text not null unique,
  purpose text not null,
  movie_id uuid references movies(id) on delete set null,
  shot_id uuid references shots(id) on delete set null,
  provider text not null,
  model text not null,
  model_version text,
  input jsonb not null,
  input_hash text not null,
  status text not null default 'reserved', -- reserved | starting | processing | succeeded | failed | canceled | lost
  replicate_id text unique,
  output jsonb,
  output_asset_ids uuid[] not null default '{}',
  error text,
  metrics jsonb,
  estimated_cost double precision not null default 0,
  confirmed_cost double precision,
  cost_basis text,
  units jsonb,
  submitted_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists predictions_movie_idx on predictions(movie_id);
create index if not exists predictions_status_idx on predictions(status);

create table if not exists takes (
  id uuid primary key default gen_random_uuid(),
  shot_id uuid not null references shots(id) on delete cascade,
  attempt int not null,
  spec_version int not null default 1,
  prediction_id uuid references predictions(id),
  clip_asset_id uuid references assets(id),
  thumbnail_asset_id uuid references assets(id),
  prompt text not null,
  input_summary jsonb not null default '{}'::jsonb,
  qc jsonb,
  score double precision,
  passed boolean,
  created_at timestamptz not null default now(),
  unique (shot_id, attempt)
);

create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  type text not null,
  movie_id uuid references movies(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  dedupe_key text unique,
  status text not null default 'queued', -- queued | running | succeeded | failed | canceled
  priority int not null default 0,
  run_at timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 5,
  locked_by text,
  locked_until timestamptz,
  last_error text,
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists jobs_ready_idx on jobs(status, run_at);

create table if not exists events (
  id bigserial primary key,
  movie_id uuid references movies(id) on delete cascade,
  level text not null default 'info',
  stage text,
  message text not null,
  data jsonb,
  created_at timestamptz not null default now()
);
create index if not exists events_movie_idx on events(movie_id, id);
`,
  },
  {
    id: 2,
    name: "job_rerun_requests",
    sql: `
-- A dedupe-enqueue that arrives while the job is running must not be lost:
-- it is recorded here and honoured when the running attempt finishes.
alter table jobs add column if not exists rerun_requested boolean not null default false;
alter table jobs add column if not exists rerun_at timestamptz;
`,
  },
  {
    id: 3,
    name: "shot_previews",
    sql: `
-- One preview frame per shot, approved by the user before any paid video render.
alter table shots add column if not exists preview_asset_id uuid references assets(id) on delete set null;
alter table shots add column if not exists preview_spec_version int;
alter table shots add column if not exists preview_rev int not null default 0;
alter table shots add column if not exists preview_note text;
alter table movies add column if not exists preview_approved_at timestamptz;
`,
  },
  {
    id: 4,
    name: "private_universes",
    sql: `
-- A pet movie's universe holds only that movie's cast; it is never the studio's main one.
alter table universes add column if not exists private boolean not null default false;
`,
  },
  {
    id: 5,
    name: "device_owners",
    sql: `
-- Movies and uploads belong to the device (browser) that made them: a hash of its
-- private cookie. Rows made before this have no owner until claimed with a claim link.
alter table movies add column if not exists owner_id text;
alter table assets add column if not exists owner_id text;
create index if not exists movies_owner_idx on movies(owner_id, created_at desc);
create index if not exists assets_owner_idx on assets(owner_id, created_at desc);
create table if not exists claim_tokens (
  token_hash text primary key,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  used_by text
);
`,
  },
];
