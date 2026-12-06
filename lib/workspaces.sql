CREATE TABLE IF NOT EXISTS workspaces (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS model_connections (
  owner text PRIMARY KEY REFERENCES workspaces(id),
  secret text NOT NULL,
  models text[] NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS data_sources (
  id text PRIMARY KEY,
  owner text NOT NULL REFERENCES workspaces(id),
  name text NOT NULL,
  number integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner, name, number)
);
CREATE TABLE IF NOT EXISTS source_orders (
  source_id text NOT NULL REFERENCES data_sources(id),
  number text NOT NULL,
  status text NOT NULL,
  channel text NOT NULL,
  ordered_on date NOT NULL,
  gross_cents integer NOT NULL,
  paid boolean NOT NULL,
  PRIMARY KEY (source_id, number)
);
CREATE INDEX IF NOT EXISTS source_orders_report ON source_orders(source_id, ordered_on) WHERE paid;
CREATE TABLE IF NOT EXISTS source_policy_chunks (
  source_id text NOT NULL REFERENCES data_sources(id),
  id text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  search tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED,
  PRIMARY KEY (source_id, id)
);
CREATE INDEX IF NOT EXISTS source_policy_search ON source_policy_chunks USING gin(search);
CREATE TABLE IF NOT EXISTS source_order_tags (
  source_id text NOT NULL,
  scope text NOT NULL,
  number text NOT NULL,
  tag text NOT NULL,
  PRIMARY KEY (source_id, scope, number, tag),
  FOREIGN KEY (source_id, number) REFERENCES source_orders(source_id, number)
);

ALTER TABLE agents ADD COLUMN IF NOT EXISTS owner text REFERENCES workspaces(id);
CREATE INDEX IF NOT EXISTS agents_workspace ON agents(owner, created_at DESC);
ALTER TABLE versions ADD COLUMN IF NOT EXISTS source_id text REFERENCES data_sources(id);
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS owner text REFERENCES workspaces(id);
ALTER TABLE datasets ADD COLUMN IF NOT EXISTS source_id text REFERENCES data_sources(id);
CREATE INDEX IF NOT EXISTS datasets_workspace ON datasets(owner, template, split, source_id);
ALTER TABLE evaluations ADD COLUMN IF NOT EXISTS source_id text REFERENCES data_sources(id);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS owner text;
