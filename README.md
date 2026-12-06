# Agent Workbench

Configure agents from templates, test them in chat, and evaluate the candidate before publication. The same LangGraph runtime supports order operations, analytics, and customer support using the sample storefront or a private workspace data source. An optional Shopify development store connects the operations workflow to a real SaaS.

[Recorded public demo](https://mherediauru.github.io/workbench-demo/) · [Case study](https://mherediauru.github.io/work/agent-workbench/)

## Try it locally

```sh
docker compose up --build
```

Open [the guided demo](http://127.0.0.1:3000/) or [the private workspace in local mode](http://127.0.0.1:3000/?view=workspace). Choose a demo workflow, or create an agent, test a version in the Playground, and run a held-out release check. Compose exposes the workspace only on loopback and includes a seeded PostgreSQL database and a persistent key for encrypting model connections.

To use an existing PostgreSQL instance, create a dedicated database, copy `.env.example` to `.env`, adjust the connection string, and run:

```sh
npm ci
npm run db:setup
npm run worker  # terminal 1
npm run dev -- --hostname 127.0.0.1  # terminal 2
```

`WORKBENCH_LOCAL_MODE=true` is for loopback-only development. Native installs can set `WORKBENCH_CREDENTIAL_KEY` once using 32 random base64-encoded bytes. Keep that secret available to both web and worker.

## Use your model and data

1. Sign in with GitHub on a hosted instance. Each account gets a separate workspace. Local mode uses the owner's local workspace.
2. Open **Model settings**, connect an OpenAI project key and check the available models. The dashboard offers the intersection of the project's model access and the deployment's `WORKBENCH_MODELS`. Inference is billed to that OpenAI project. The deterministic fixture remains available for predictable workflow tests.
3. Open **Data**, download the example orders CSV or supply your own with columns `number,status,channel,ordered_on,gross_cents,paid`. Use ISO dates, true/false for payment status, and USD cents. Add TXT or Markdown policies by upload or paste. Preview the data and confirm the import. Each import creates a new version.
4. In **Agents**, choose a model and a data version and save. Operations can tag an imported order after approval. Analytics reads paid orders from the chosen version. Support looks up orders and retrieves citations from its policy documents. In **Playground**, inspect the source and model in the execution trace.
5. Save a completed single-turn example into the iteration or held-out dataset. Compare versions against the candidate's pinned data version and the same cases. Evaluation writes are isolated from the workspace data.

## Runtime

```mermaid
flowchart LR
  Browser --> Next["Next.js UI and API"]
  Next -->|Queued jobs and SSE events| PG[(PostgreSQL)]
  Worker["Node worker"] <-->|Claim jobs / write results| PG
  Worker --> Graph["LangGraph"]
  Graph -->|Postgres checkpointer| PG
  Graph --> Tools["LangChain tools"]
  Tools --> Shop["Shopify dev store"]
  Tools --> Fixture["Seeded orders and policies"]
  Graph -.-> Traces["LangSmith traces"]
```

- **Versions.** Saving an agent config creates a new immutable version. Each conversation stays linked to its starting version. A workspace owner can test a draft or make a previous release active again.
- **Approvals.** The graph resolves the order before creating a proposal. The API verifies the run owner and exact proposal ID before enqueueing a decision. Shopify receives one allowed tag on the verified order. Tagging an already tagged order is idempotent.
- **Evaluation.** The judge checks expected outcomes, order IDs, citations, tag state and report totals. An optional semantic judge using `WORKBENCH_JUDGE_MODEL` scores answer clarity separately. Held-out results must pass all critical cases and meet or exceed both a 90% noncritical pass rate and the published baseline. Publishing checks that the baseline has not changed since evaluation.
- **Evidence.** An operations regression test covers a request with two order numbers. Its current expected outcome is a clarification with no proposal. The public replay is captured from fixture runs using `node scripts/record-demo.mjs`. It shows the approval and rejection paths, a USD report, and support citations.
- **Costs.** Model token counts come from provider metadata when available. Configure `WORKBENCH_MODEL_RATES` with a model-keyed JSON map of input/output prices per million tokens to show estimates. Fixture runs report zero model cost. Semantic judge costs are separate.

## Deploy

`render.yaml` declares a web service, a background worker, and PostgreSQL. The web pre-deploy command applies the schema and fixtures. Configure GitHub OAuth using the callback `/api/auth/callback/github` on the deployed origin. Any GitHub account can sign in to its own workspace. `WORKBENCH_ADMIN_GITHUB_ID` identifies the deployment owner for migration and optional shared test connectors. Set GitHub client credentials on the web service and leave loopback mode off. The Blueprint generates both the auth secret and a shared credential encryption key. Preserve the shared key while saved credentials are in use.

Configure `SHOPIFY_DEV_SHOP` and either Shopify client credentials or a development store token on web and worker. For a client credentials grant, use an app and development store owned by the same Shopify organization. Give the app access to read orders and apply tags. Try a known unpaid or test order in the development store, verify the exact proposal, then approve and confirm the tag in Admin. The browser receives no Shopify credentials. Keep Shopify disabled for any environment without the dedicated development store.

Workspace executions keep traces in Postgres. Set `LANGSMITH_TRACING=true`, `LANGSMITH_PROJECT`, and `LANGSMITH_API_KEY` on the worker to export the public sample traces. An optional server `OPENAI_API_KEY` stays scoped to the deployment owner and an explicitly configured guided demo model. A deployment-level semantic judge, if configured, evaluates only the owner’s sample data.

## Verify and diagnose

```sh
npm run check
npm test
npm run build
npx playwright install chromium firefox webkit
WORKBENCH_TEST_URL=http://127.0.0.1:3000 npm run verify
```

Run verification against a dedicated development database. The browser test creates agents and publishes fixture versions to check promotion and rollback. Open **Runs** to inspect a workflow by version and tool step. If a run stays queued, check the worker logs and database connection. If a release check fails, inspect the case outcome before adjusting the candidate prompt. Keep new regression cases in the iteration set, and use the held-out run for the release decision.
