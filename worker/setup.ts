import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { database, transaction } from "../lib/db";
import { templateInfo, templates } from "../lib/domain";
import { datasets, orders } from "../lib/fixtures";
import { models } from "../lib/graph";
import { initializeCredentialKey } from "../lib/model-connection";

const pool = database();
try {
  await initializeCredentialKey();
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(12061205)");
    const schema = await readFile(new URL("../lib/schema.sql", import.meta.url), "utf8");
    await client.query(schema);
    await client.query(await readFile(new URL("../lib/workspaces.sql", import.meta.url), "utf8"));
    const configuredOwner = process.env.WORKBENCH_ADMIN_GITHUB_ID;
    const owner = configuredOwner ? `admin:${configuredOwner}` : "admin:local";
    await client.query("INSERT INTO workspaces(id) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
    await client.query("UPDATE agents SET owner=$1 WHERE NOT builtin AND owner IS NULL", [owner]);
    await client.query("UPDATE datasets SET owner=$1 WHERE owner IS NULL AND id<>ALL($2::text[])", [owner, datasets.map(({ id }) => id)]);
    await client.query(`UPDATE jobs j SET owner=r.owner FROM runs r
      WHERE j.owner IS NULL AND j.queue='chat' AND r.id=j.payload->>'runId'`);
    await client.query(`UPDATE jobs j SET owner=a.owner FROM evaluations e JOIN agents a ON a.id=e.agent_id
      WHERE j.owner IS NULL AND j.queue='evaluation' AND e.id=j.payload->>'evaluationId'`);
    const demoModel = process.env.WORKBENCH_DEMO_MODEL;
    if (demoModel && !models().includes(demoModel)) throw new Error("WORKBENCH_DEMO_MODEL is unavailable.");
    for (const template of templates) {
      const info = templateInfo[template];
      const agent = `demo-${template}`;
      const version = `${agent}-v1`;
      await client.query(
        "INSERT INTO agents (id,name,template,active_version_id,builtin) VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING",
        [agent, info.label, template, version],
      );
      await client.query(
        "INSERT INTO versions (id,agent_id,number,prompt,model,tools) VALUES($1,$2,1,$3,'fixture',$4) ON CONFLICT DO NOTHING",
        [version, agent, info.prompt, info.tools],
      );
      let active = version;
      if (demoModel && demoModel !== "fixture") {
        active = `${agent}-${createHash("sha256").update(demoModel).digest("hex").slice(0, 14)}`;
        await client.query(
          "INSERT INTO versions (id,agent_id,number,prompt,model,tools) SELECT $1,$2,max(number)+1,$3,$4,$5 FROM versions WHERE agent_id=$2 ON CONFLICT DO NOTHING",
          [active, agent, info.prompt, demoModel, info.tools],
        );
      }
      await client.query("UPDATE agents SET active_version_id=$2 WHERE id=$1", [agent, active]);
    }
    for (const order of orders) {
      await client.query("INSERT INTO orders VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [...order]);
    }
    for (const item of datasets) {
      await client.query("INSERT INTO datasets(id,template,split,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [item.id, item.template, item.split, item]);
    }
    const saver = new PostgresSaver(pool);
    await saver.setup();
  });
  console.log("Database schema and Northstar Outfitters fixtures are ready.");
} finally {
  await pool.end();
}
