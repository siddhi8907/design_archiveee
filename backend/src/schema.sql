-- dez-Archive storage schema. Idempotent: applied on every start.
-- Runs unchanged on embedded PGlite and on a PostgreSQL server with pgvector.

create extension if not exists vector;
create extension if not exists pg_trgm;

-- ── Source provenance ───────────────────────────────────────────────────────

-- One row per Figma file. file_key is null when the plugin could not read it; such
-- a file gets its own generated id per batch and is never matched by file name.
create table if not exists files (
  id          text primary key,
  tenant_id   text not null,
  file_key    text,
  name        text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, file_key)  -- nulls are distinct
);

-- One row per export run.
create table if not exists batches (
  id               text primary key,
  tenant_id        text not null,
  file_id          text not null references files(id),
  client_batch_id  text,
  plugin_version   text,
  scope            jsonb,
  element_count    int not null default 0,
  report           jsonb,        -- what the exporter said succeeded / failed
  created_at       timestamptz not null default now(),
  completed_at     timestamptz,
  unique (tenant_id, client_batch_id)
);

-- Figma hierarchy, as far as exports reveal it: each archived node and its ancestors.
create table if not exists nodes (
  file_id         text not null references files(id),
  node_id         text not null,  -- opaque, e.g. 'I12:34;56:78'
  parent_node_id  text,
  name            text,
  node_type       text,           -- known for archived elements only
  primary key (file_id, node_id),
  foreign key (file_id, parent_node_id) references nodes(file_id, node_id)
);
create index if not exists nodes_parent on nodes (file_id, parent_node_id);

-- ── Object storage catalogue (bytes live on disk) ───────────────────────────

-- Exact-byte dedupe within a tenant. Width/height are measured from the PNG.
create table if not exists objects (
  tenant_id   text not null,
  sha256      text not null,
  mime        text not null,
  bytes       int not null,
  width       int,
  height      int,
  created_at  timestamptz not null default now(),
  primary key (tenant_id, sha256)
);

-- ── Upload staging: nothing here is searchable ──────────────────────────────

create table if not exists staged_elements (
  batch_id           text not null references batches(id),
  client_element_id  text not null,
  metadata           jsonb not null,
  committed_at       timestamptz,
  archive_status     text,
  primary key (batch_id, client_element_id)
);

create table if not exists staged_assets (
  batch_id           text not null,
  client_element_id  text not null,
  kind               text not null check (kind in ('png1x', 'png2x', 'svg')),
  sha256             text not null,
  primary key (batch_id, client_element_id, kind),
  foreign key (batch_id, client_element_id) references staged_elements
);

-- ── The archive: committed elements, one per (file, node) ───────────────────

create table if not exists elements (
  id                     text primary key,  -- elementUid, derived from (file_id, node_id)
  tenant_id              text not null,
  file_id                text not null,
  node_id                text not null,
  last_batch_id          text not null references batches(id),
  -- Lean projection: the fields used for filtering and display.
  name                   text not null,
  element_type           text not null,
  category_tags          text[] not null,
  width                  int not null,      -- Figma layer size, not render size
  height                 int not null,
  text_content           text not null,
  palette                text[] not null,
  font_families          text[] not null,
  page_name              text not null,
  deep_link              text,
  component_key          text,
  component_set_id       text,
  component_set_name     text,
  component_description  text,
  variant_properties     jsonb,
  review_required        boolean not null,
  content_sha256         text not null,     -- PNG 1x
  -- Full ElementV3 record. Audit only: contains exporter identity, never returned by search.
  metadata               jsonb not null,
  -- Derived search inputs.
  document               text not null,     -- text that gets embedded
  tsv                    tsvector not null,
  exported_at            timestamptz not null,
  first_archived_at      timestamptz not null default now(),
  archived_at            timestamptz not null default now(),
  unique (file_id, node_id),
  foreign key (file_id, node_id) references nodes(file_id, node_id),
  foreign key (tenant_id, content_sha256) references objects(tenant_id, sha256)
);
create index if not exists elements_tsv        on elements using gin (tsv);
create index if not exists elements_tags       on elements using gin (category_tags);
create index if not exists elements_name_trgm  on elements using gin (name gin_trgm_ops);
create index if not exists elements_type       on elements (tenant_id, element_type);
create index if not exists elements_component  on elements (tenant_id, component_key);
create index if not exists elements_content    on elements (tenant_id, content_sha256);

create table if not exists element_assets (
  element_id  text not null references elements(id) on delete cascade,
  tenant_id   text not null,
  kind        text not null check (kind in ('png1x', 'png2x', 'svg')),
  sha256      text not null,
  filename    text not null,
  scale       real,
  primary key (element_id, kind),
  foreign key (tenant_id, sha256) references objects(tenant_id, sha256)
);

-- ── Vectors: two separate spaces, every row tagged with its model ───────────
-- Search is an exact scan, which keeps recall perfect under filters. Add HNSW indexes
-- (vector_cosine_ops) once measured latency calls for it.

create table if not exists text_embeddings (
  element_id  text not null references elements(id) on delete cascade,
  model_id    text not null,
  input_md5   text not null,      -- md5(elements.document); a mismatch means stale
  embedding   vector(384) not null,
  created_at  timestamptz not null default now(),
  primary key (element_id, model_id)
);

-- Keyed by image bytes, so identical renders are embedded once.
create table if not exists image_embeddings (
  tenant_id   text not null,
  sha256      text not null,
  model_id    text not null,
  embedding   vector(512) not null,
  created_at  timestamptz not null default now(),
  primary key (tenant_id, sha256, model_id),
  foreign key (tenant_id, sha256) references objects(tenant_id, sha256)
);

-- ── Screens: a top-level frame and every archived element inside it ─────────
-- A screen is the direct child of a page that holds archived elements (e.g. a phone
-- frame). Which elements belong to it comes from `nodes`; this row makes the screen
-- itself searchable. Rebuilt from its elements whenever one of them is committed.

create table if not exists screens (
  id          text primary key,     -- scr_…, derived from (file_id, node_id)
  tenant_id   text not null,
  file_id     text not null,
  node_id     text not null,
  name        text not null,
  page_name   text not null,
  asset_count int not null,
  document    text not null,        -- text that gets embedded
  tsv         tsvector not null,
  updated_at  timestamptz not null default now(),
  unique (file_id, node_id),
  foreign key (file_id, node_id) references nodes(file_id, node_id)
);
create index if not exists screens_tsv       on screens using gin (tsv);
create index if not exists screens_name_trgm on screens using gin (name gin_trgm_ops);

create table if not exists screen_embeddings (
  screen_id   text not null references screens(id) on delete cascade,
  model_id    text not null,
  input_md5   text not null,
  embedding   vector(384) not null,
  created_at  timestamptz not null default now(),
  primary key (screen_id, model_id)
);
