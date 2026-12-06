"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Beaker, Database, GitBranch, KeyRound, ListTree, MessageSquare, Plus, SlidersHorizontal } from "lucide-react";
import { templateInfo, templates, type Agent, type DataSource, type DatasetCase, type Evaluation, type Outcome, type Run, type Template, type Version } from "@/lib/domain";
import { api, errorText } from "./client";
import { Conversation } from "./conversation";
import { DataLibrary, ModelSettings } from "./workspace-settings";

export type Session = { workspace: boolean; github: boolean; models?: string[]; shopify?: boolean };

const tabs = [
  { id: "agents", label: "Agents", icon: SlidersHorizontal },
  { id: "playground", label: "Playground", icon: MessageSquare },
  { id: "evaluations", label: "Evaluations", icon: Beaker },
  { id: "runs", label: "Runs", icon: ListTree },
  { id: "data", label: "Data", icon: Database },
  { id: "models", label: "Model settings", icon: KeyRound },
] as const;
type Tab = typeof tabs[number]["id"];

function Editor({ agent, version, session, sources, onSave }: { agent?: Agent; version?: Version; session: Session; sources: DataSource[]; onSave: (agent: string, version: string) => Promise<void> }) {
  const [template, setTemplate] = useState<Template>(agent?.template ?? "operations");
  const [name, setName] = useState(agent?.name ?? "");
  const [prompt, setPrompt] = useState(version?.prompt ?? templateInfo[template].prompt);
  const [model, setModel] = useState(version?.model ?? "fixture");
  const [sourceId, setSourceId] = useState(version?.sourceId ?? "");
  const availableModels = session.models ?? ["fixture"];
  const [tools, setTools] = useState<string[]>(version?.tools ?? templateInfo[template].tools);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (agent) {
        const result = await api<{ versionId: string }>(`agents/${agent.id}/versions`, { prompt, model, tools, sourceId: sourceId || null });
        await onSave(agent.id, result.versionId);
      } else {
        const result = await api<{ agentId: string; versionId: string }>("agents", { name, template, prompt, model, tools, sourceId: sourceId || null });
        await onSave(result.agentId, result.versionId);
      }
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return (
    <form className="form-stack" onSubmit={submit}>
      {!agent && <>
        <label>Agent name<input value={name} required minLength={2} maxLength={70} onChange={(event) => setName(event.target.value)} placeholder="Order review agent" /></label>
        <label>Template<select aria-label="Template" value={template} onChange={(event) => {
          const next = event.target.value as Template;
          setTemplate(next); setPrompt(templateInfo[next].prompt); setTools(templateInfo[next].tools);
          if (next !== "support" && !sources.find(({ id }) => id === sourceId)?.orders) setSourceId("");
        }}>{templates.map((entry) => <option key={entry} value={entry}>{templateInfo[entry].label}</option>)}</select></label>
      </>}
      <label>Model<select value={model} onChange={(event) => setModel(event.target.value)}>
        {[...new Set([...availableModels, model])].map((item) => <option key={item} value={item} disabled={!availableModels.includes(item)}>{item === "fixture" ? "Fixture · deterministic" : item}</option>)}
      </select></label>
      {model === "fixture" && <p className="small muted">Fixture mode tests workflow behavior. Prompt wording affects live models.</p>}
      <label>Data source<select aria-label="Data source" value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
        <option value="">Fictional storefront</option>
        {sources.map((source) => <option key={source.id} value={source.id} disabled={template !== "support" && !source.orders}>{source.name} · v{source.number}</option>)}
      </select></label>
      <label>System prompt<textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} minLength={12} maxLength={5000} rows={5} required /></label>
      <fieldset><legend>Tools</legend><div className="checks">{templateInfo[template].tools.map((tool) => (
        <label key={tool}><input type="checkbox" checked={tools.includes(tool)} onChange={(event) => setTools(event.target.checked ? [...tools, tool] : tools.filter((item) => item !== tool))} /> {tool.replaceAll("_", " ")}</label>
      ))}</div></fieldset>
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="row"><button type="submit" className="primary" disabled={!tools.length || !availableModels.includes(model) || busy}>{busy ? "Saving…" : agent ? "Save new version" : "Create agent"}</button></div>
    </form>
  );
}

function Playground({ version, session, sources, activeRun, onRun }: { version?: Version; session: Session; sources: DataSource[]; activeRun: string | null; onRun: (id: string) => void }) {
  const [message, setMessage] = useState("");
  const [backend, setBackend] = useState("fixture");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [draftCase, setDraftCase] = useState<{ run: Run; outcome: Outcome } | null>(null);
  const [saved, setSaved] = useState("");
  const source = sources.find(({ id }) => id === version?.sourceId);

  async function start(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(""); setSaved(""); setDraftCase(null);
    try {
      const result = await api<{ runId: string }>("runs", { versionId: version?.id, message, backend });
      onRun(result.runId);
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return (
    <div className="stack">
      {version ? <section className="panel">
        <div className="panel-head"><h2>Start a conversation</h2><span className="pill">v{version.number}</span></div>
        <form className="form-stack panel-body" onSubmit={start}>
          {version.template === "operations" && !version.sourceId && session.shopify && <label>Connector<select value={backend} onChange={(event) => setBackend(event.target.value)}><option value="fixture">Fictional store</option><option value="shopify">Shopify development store</option></select></label>}
          {source && <p className="small muted">Data source · {source.name} v{source.number}</p>}
          <label>Message<textarea value={message} onChange={(event) => setMessage(event.target.value)} minLength={2} maxLength={1800} rows={2} required placeholder={source ? "Ask about the connected orders or policies" : templateInfo[version.template].sample} /></label>
          <div className="row"><button className="primary" disabled={busy || message.trim().length < 2} type="submit">{busy ? "Starting…" : "Start run"}</button>{!source && <button className="secondary" type="button" onClick={() => setMessage(templateInfo[version.template].sample)}>Use example</button>}</div>
          {error && <p className="alert" role="alert">{error}</p>}
        </form>
      </section> : <p className="empty-preview">Create an agent before starting a conversation.</p>}
      {activeRun && <Conversation key={activeRun} id={activeRun} onSave={(run, outcome) => { setDraftCase({ run, outcome }); setSaved(""); }} />}
      {draftCase && <SaveCase key={draftCase.run.id} {...draftCase} onClose={() => setDraftCase(null)} onSaved={(split) => { setDraftCase(null); setSaved(split); }} />}
      {saved && <p role="status" className="notice">Case saved to the {saved} dataset.</p>}
    </div>
  );
}

function SaveCase({ run, outcome, onClose, onSaved }: { run: Run; outcome: Outcome; onClose: () => void; onSaved: (split: DatasetCase["split"]) => void }) {
  const [title, setTitle] = useState("");
  const [expected, setExpected] = useState(outcome.kind);
  const [critical, setCritical] = useState(true);
  const [split, setSplit] = useState<DatasetCase["split"]>("iteration");
  const [order, setOrder] = useState(outcome.facts?.order?.number ?? "");
  const [citation, setCitation] = useState(outcome.facts?.citations?.[0]?.id ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    const report = outcome.facts?.report;
    try {
      await api("datasets", { runId: run.id, title, expected, critical, split, decision: expected === "rejected" ? "reject" : "approve", checks: {
        ...(order ? { order } : {}), ...(citation ? { citation } : {}),
        ...(report ? { grossCents: report.rows.reduce((sum, row) => sum + row.grossCents, 0), orders: report.rows.reduce((sum, row) => sum + row.orders, 0) } : {}),
      } });
      onSaved(split);
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return <section className="panel"><div className="panel-head"><h2>Save an evaluation case</h2></div>
    <form onSubmit={save} className="form-stack panel-body">
      <label>Case name<input value={title} required minLength={3} maxLength={120} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Expected outcome<select value={expected} onChange={(event) => setExpected(event.target.value as Outcome["kind"])}>{["answer", "applied", "rejected", "clarify", "handoff"].map((item) => <option key={item}>{item}</option>)}</select></label>
      {run.template !== "analytics" && <label>Expected order number<input value={order} pattern="[0-9]{4,10}" onChange={(event) => setOrder(event.target.value)} /></label>}
      {run.template === "support" && <label>Expected citation<select value={citation} onChange={(event) => setCitation(event.target.value)}><option value="">None</option>{outcome.facts?.citations?.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>}
      <label>Evaluation split<select aria-label="Evaluation split" value={split} onChange={(event) => setSplit(event.target.value as DatasetCase["split"])}><option value="iteration">Iteration</option><option value="held-out">Held-out release check</option></select></label>
      <label className="checkbox"><input type="checkbox" checked={critical} onChange={(event) => setCritical(event.target.checked)} /> Critical case</label>
      {error && <p className="alert" role="alert">{error}</p>}
      <div className="row"><button type="submit" className="primary" disabled={busy}>Save case</button><button type="button" className="secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </section>;
}

function Evaluations({ agent, version, onChange }: { agent: Agent; version: Version; onChange: () => Promise<void> }) {
  const [items, setItems] = useState<Evaluation[]>([]);
  const [split, setSplit] = useState<DatasetCase["split"]>("iteration");
  const [baseline, setBaseline] = useState("");
  const [dataset, setDataset] = useState<{ count: number; cases: DatasetCase[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let disposed = false;
    const refresh = () => api<Evaluation[]>("evaluations").then((data) => { if (!disposed) setItems(data); }).catch((failure) => { if (!disposed) setError(errorText(failure)); });
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    let disposed = false;
    api<{ count: number; cases: DatasetCase[] }>(`datasets?template=${agent.template}&split=${split}${version.sourceId ? `&sourceId=${version.sourceId}` : ""}`)
      .then((data) => { if (!disposed) setDataset(data); }).catch((failure) => { if (!disposed) setError(errorText(failure)); });
    return () => { disposed = true; };
  }, [agent.template, split, version.sourceId]);

  const baselineId = split === "held-out" ? agent.activeVersionId : baseline || agent.activeVersionId;
  const earlier = agent.versions.find(({ id }) => id === baselineId);
  const visible = items.filter(({ agentId }) => agentId === agent.id);

  async function compare(event: FormEvent) {
    event.preventDefault(); setError(""); setNotice(""); setBusy(true);
    try {
      await api("evaluations", { agentId: agent.id, candidateId: version.id, baselineId, split });
      setItems(await api<Evaluation[]>("evaluations"));
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  async function release(versionId: string, evaluationId?: string) {
    setError(""); setNotice(""); setBusy(true);
    try {
      await api(`agents/${agent.id}/release`, { versionId, evaluationId });
      await onChange();
      setNotice(evaluationId ? "Candidate published." : "Previous release restored.");
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return <div className="stack">
    <section className="panel">
      <div className="panel-head"><h2>Compare agent versions</h2><span className="pill">Candidate v{version.number}</span></div>
      <form className="form-stack panel-body" onSubmit={compare}>
        <div className="form-columns">
          <label>Dataset<select value={split} onChange={(event) => { setDataset(null); setSplit(event.target.value as DatasetCase["split"]); }}><option value="iteration">Iteration</option><option value="held-out">Held-out release check</option></select></label>
          {split === "iteration" ? <label>Baseline<select value={baseline} onChange={(event) => setBaseline(event.target.value)}><option value="">Current release or none</option>{agent.versions.filter(({ id }) => id !== version.id).map((item) => <option key={item.id} value={item.id}>v{item.number}</option>)}</select></label>
            : <p className="small muted align-end">Baseline: {earlier ? `published v${earlier.number}` : "first release"}</p>}
        </div>
        {dataset && <p className="small muted">{dataset.count} cases · {split === "held-out" ? "Inputs reserved for release checks" : "Available for prompt iteration"}</p>}
        {!!dataset?.cases.length && <details><summary>View dataset cases</summary><ul className="dataset-list">{dataset.cases.map((item) => <li key={item.id}>{item.title} <span className="muted">· {item.expected}</span></li>)}</ul></details>}
        {earlier && <details><summary>Compare prompts</summary><div className="form-columns prompt-diff"><div><b>Baseline v{earlier.number}</b><pre>{earlier.prompt}</pre></div><div><b>Candidate v{version.number}</b><pre>{version.prompt}</pre></div></div></details>}
        <div className="row">
          <button className="primary" type="submit" disabled={busy || baselineId === version.id}>Run evaluation</button>
          {agent.publishedVersionIds.includes(version.id) && agent.activeVersionId !== version.id && <button type="button" className="secondary" disabled={busy} onClick={() => release(version.id)}>Restore this release</button>}
        </div>
        {baselineId === version.id && <p className="small muted">Select a version other than the current baseline.</p>}
      </form>
    </section>
    {error && <p className="alert" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    {visible.map((entry) => {
      const candidate = agent.versions.find(({ id }) => id === entry.candidateId);
      const outcome = entry.gate;
      const publishable = entry.split === "held-out" && outcome?.passed && entry.baselineId === agent.activeVersionId && entry.candidateId !== agent.activeVersionId;
      return <section className="panel" key={entry.id}>
        <div className="panel-head"><h2>{entry.split === "held-out" ? "Release check" : "Iteration run"} · v{candidate?.number}</h2><span className="pill">{outcome ? outcome.passed ? "Passed" : "Needs work" : entry.status}</span></div>
        <div className="panel-body stack">
          {entry.error && <p className="alert" role="alert">{entry.error}</p>}
          {outcome && <p className="small muted">Critical checks {outcome.criticalPassed ? "passed" : "failed"} · {Math.round(outcome.score * 100)}% on other cases{outcome.baselineScore === null ? "" : ` · Baseline ${Math.round(outcome.baselineScore * 100)}%`}</p>}
          {!!entry.results.length && <div className="table-wrap"><table><caption className="sr-only">Evaluation results</caption><thead><tr><th>Case</th><th>Version</th><th>Result</th><th>Duration</th><th>Est. cost</th></tr></thead><tbody>{entry.results.map((result) => <tr key={`${result.caseId}-${result.versionId}`}><th scope="row">{result.caseId}</th><td>v{agent.versions.find(({ id }) => id === result.versionId)?.number ?? "?"}</td><td title={result.message}>{result.passed ? "Pass" : "Fail"} · {result.actual}{result.judge && <small className="judge">Judge {result.judge.score}/5 · {result.judge.reason}</small>}</td><td>{result.milliseconds} ms</td><td>{result.estimatedCost === null ? "—" : `$${result.estimatedCost.toFixed(5)}`}</td></tr>)}</tbody></table></div>}
          {publishable && <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => release(entry.candidateId, entry.id)}>Publish candidate</button></div>}
        </div>
      </section>;
    })}
  </div>;
}

export function Workspace({ session, onSessionChange }: { session: Session; onSessionChange: () => Promise<void> }) {
  const [tab, setTab] = useState<Tab>("agents");
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [agentId, setAgentId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [creating, setCreating] = useState(false);
  const [activeRun, setActiveRun] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let disposed = false;
    Promise.all([api<Agent[]>("agents"), api<DataSource[]>("sources")]).then(([data, availableSources]) => {
      if (!disposed) { setAgents(data); setSources(availableSources); }
    }).catch((failure) => { if (!disposed) setError(errorText(failure)); });
    const lastRun = new URLSearchParams(location.search).get("run");
    if (lastRun) { setActiveRun(lastRun); setTab("playground"); }
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (tab !== "runs") return;
    let disposed = false;
    api<Run[]>("runs").then((data) => { if (!disposed) setRuns(data); }).catch((failure) => { if (!disposed) setError(errorText(failure)); });
    return () => { disposed = true; };
  }, [tab]);

  const agent = agents?.find(({ id }) => id === agentId) ?? agents?.[0];
  const version = agent?.versions.find(({ id }) => id === versionId) ?? agent?.versions[0];

  async function refresh() {
    setAgents(await api<Agent[]>("agents"));
  }
  async function saved(id: string, version: string) {
    await refresh(); setAgentId(id); setVersionId(version); setCreating(false);
  }
  function openRun(id: string) {
    const target = new URL(location.href);
    target.searchParams.set("run", id);
    history.replaceState(null, "", target);
    setActiveRun(id); setTab("playground");
  }

  return (
    <>
      <div className="workspace-title"><div><p className="eyebrow"><span className="status-dot" /> Private workspace</p><h1>Agents and releases</h1></div><button type="button" className="primary" onClick={() => { setCreating(true); setTab("agents"); }}><Plus size={17} /> New agent</button></div>
      <div className="workspace-layout">
        <aside className="panel sidebar" aria-label="Workspace navigation">
          <nav aria-label="Workspace tools">{tabs.map(({ id, icon: Icon, label }) => <button className="topnav-button" key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => { setTab(id); setCreating(false); }}><Icon size={16} />{label}</button>)}</nav>
          {agent && <div className="form-stack selectors">
            <label>Agent<select value={agent.id} onChange={(event) => { setAgentId(event.target.value); setVersionId(""); setCreating(false); }} aria-label="Select agent">{agents?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <label>Version<select value={version?.id} onChange={(event) => setVersionId(event.target.value)} aria-label="Select version">{agent.versions.map((item) => <option key={item.id} value={item.id}>v{item.number}{item.id === agent.activeVersionId ? " · published" : ""}</option>)}</select></label>
          </div>}
        </aside>
        <div className="workspace-content">
          {error && <p className="alert" role="alert">{error}</p>}
          {tab === "agents" && (
            <section className="panel">
              <div className="panel-head"><h2><GitBranch size={17} />{creating || !agent ? "Create an agent" : agent.name}</h2>{agent && !creating && <span className="pill">{templateInfo[agent.template].label}</span>}</div>
              <div className="panel-body">{agents ? <Editor key={creating ? "new" : version?.id ?? "new"} agent={creating ? undefined : agent} version={creating ? undefined : version} session={session} sources={sources} onSave={saved} /> : <p className="muted">Loading agents…</p>}</div>
            </section>
          )}
          {tab === "playground" && <Playground key={version?.id ?? "playground"} version={version} session={session} sources={sources} activeRun={activeRun} onRun={openRun} />}
          {tab === "evaluations" && (agent && version ? <Evaluations key={version.id} agent={agent} version={version} onChange={refresh} /> : <div className="empty-preview">Create an agent to run evaluations.</div>)}
          {tab === "data" && <DataLibrary sources={sources} onChange={async () => setSources(await api<DataSource[]>("sources"))} />}
          {tab === "models" && <ModelSettings onChange={onSessionChange} />}
          {tab === "runs" && <section className="panel">
            <div className="panel-head"><h2>Recent runs</h2></div>
            {!runs ? <p className="panel-body muted">Loading runs…</p> : !runs.length ? <p className="panel-body muted">No conversations yet.</p> : <ul className="run-list">{runs.map((run) => <li key={run.id}><button type="button" onClick={() => openRun(run.id)}><span><b>{run.agentName}</b> · v{run.versionNumber}</span><span className="pill">{run.status}</span><time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString("en-US", { dateStyle: "short", timeStyle: "short" })}</time></button></li>)}</ul>}
          </section>}
        </div>
      </div>
    </>
  );
}
