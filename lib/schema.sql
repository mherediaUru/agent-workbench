CREATE TABLE IF NOT EXISTS agents (
  id text PRIMARY KEY,
  name text NOT NULL,
  template text NOT NULL,
  active_version_id text,
  builtin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS versions (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents(id),
  number integer NOT NULL,
  prompt text NOT NULL,
  model text NOT NULL,
  tools text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, number)
);
CREATE TABLE IF NOT EXISTS runs (
  id text PRIMARY KEY,
  owner text NOT NULL,
  version_id text NOT NULL REFERENCES versions(id),
  backend text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  approval jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS runs_owner_created ON runs(owner, created_at DESC);
CREATE TABLE IF NOT EXISTS run_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  type text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, event_key)
);
CREATE INDEX IF NOT EXISTS run_events_cursor ON run_events(run_id, id);
CREATE TABLE IF NOT EXISTS jobs (
  id text PRIMARY KEY,
  queue text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'queued',
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  worker_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_claim ON jobs(queue, status, available_at);
CREATE TABLE IF NOT EXISTS orders (
  number text PRIMARY KEY,
  status text NOT NULL,
  channel text NOT NULL,
  ordered_on date NOT NULL,
  gross_cents integer NOT NULL,
  paid boolean NOT NULL
);
CREATE TABLE IF NOT EXISTS order_tags (
  scope text NOT NULL,
  order_number text NOT NULL REFERENCES orders(number),
  tag text NOT NULL,
  PRIMARY KEY (scope, order_number, tag)
);
CREATE TABLE IF NOT EXISTS datasets (
  id text PRIMARY KEY,
  template text NOT NULL,
  split text NOT NULL,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS evaluations (
  id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents(id),
  candidate_id text NOT NULL REFERENCES versions(id),
  baseline_id text REFERENCES versions(id),
  split text NOT NULL,
  cases jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  gate jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS eval_results (
  eval_id text NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  case_id text NOT NULL,
  version_id text NOT NULL REFERENCES versions(id),
  body jsonb NOT NULL,
  PRIMARY KEY (eval_id, case_id, version_id)
);
CREATE TABLE IF NOT EXISTS releases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents(id),
  version_id text NOT NULL REFERENCES versions(id),
  evaluation_id text REFERENCES evaluations(id),
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS demo_usage (
  quota_key text NOT NULL,
  day date NOT NULL,
  turns integer NOT NULL,
  PRIMARY KEY (quota_key, day)
);
CREATE TABLE IF NOT EXISTS "user" (
  "id" text PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  "image" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "session" (
  "id" text PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS auth_session_user ON "session"("userId");
CREATE TABLE IF NOT EXISTS "account" (
  "id" text PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_account_user ON "account"("userId");
CREATE TABLE IF NOT EXISTS "verification" (
  "id" text PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_verification_identifier ON "verification"("identifier");
