"use client";

import { useEffect, useState } from "react";
import { ArrowDownRight, ArrowLeft, ArrowUpRight, BarChart3, Boxes, GitBranch, Headphones, Play, ShoppingBag } from "lucide-react";
import { templateInfo, templates, type Template } from "@/lib/domain";
import { api, authClient, errorText } from "./client";
import { Conversation, Replay } from "./conversation";
import { Workspace, type Session } from "./workspace";

const icons = { operations: ShoppingBag, analytics: BarChart3, support: Headphones };

export function Workbench() {
  const [template, setTemplate] = useState<Template>("operations");
  const [view, setView] = useState<"demo" | "workspace">("demo");
  const [session, setSession] = useState<Session | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("view") === "workspace") setView("workspace");
    const existingRun = params.get("demo");
    if (existingRun) setRunId(existingRun);
    const existingTemplate = params.get("template");
    if (templates.some((item) => item === existingTemplate)) setTemplate(existingTemplate as Template);
    api<Session>("session").then(setSession).catch(() => setSession({ workspace: false, github: false }));
  }, []);

  async function refreshSession() {
    setSession(await api<Session>("session"));
  }

  function changeView(next: "demo" | "workspace") {
    setError("");
    setView(next);
    const target = new URL(location.href);
    if (next === "workspace") target.searchParams.set("view", "workspace");
    else target.searchParams.delete("view");
    history.replaceState(null, "", target);
  }

  function showRun(id: string | null, selected: Template) {
    const target = new URL(location.href);
    if (id) target.searchParams.set("demo", id);
    else target.searchParams.delete("demo");
    target.searchParams.set("template", selected);
    history.replaceState(null, "", target);
    setRunId(id);
  }

  async function start() {
    setBusy(true);
    setError("");
    setRecording(false);
    try {
      const result = await api<{ runId: string }>("demo", { template });
      showRun(result.runId, template);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function signIn() {
    try {
      setError("");
      const result = await authClient.signIn.social({ provider: "github", callbackURL: "/?view=workspace" });
      if (result.error) throw new Error(result.error.message);
    } catch (failure) { setError(errorText(failure)); }
  }

  return (
    <>
      <header className="topbar">
        <div className="frame topbar-inner">
          <a className="brand" href="/"><span className="brand-icon"><Boxes size={18} /></span><span>Agent Workbench</span></a>
          <nav aria-label="Main navigation" className="topnav">
            <button type="button" className="topnav-button" aria-current={view === "demo" ? "page" : undefined} onClick={() => changeView("demo")}>Demo</button>
            <button type="button" className="topnav-button" aria-current={view === "workspace" ? "page" : undefined} onClick={() => changeView("workspace")}>Workspace</button>
          </nav>
          {session?.workspace && session.github && view === "workspace"
            ? <button type="button" className="topnav-button source-link" onClick={async () => {
              try {
                const result = await authClient.signOut();
                if (result.error) throw new Error(result.error.message);
                const url = new URL(location.href);
                url.searchParams.delete("run");
                history.replaceState(null, "", url);
                await refreshSession();
              } catch (failure) { setError(errorText(failure)); }
            }}>Sign out</button>
            : <a className="source-link" href="https://github.com/mherediaUru/agent-workbench">Source <ArrowUpRight size={14} /></a>}
        </div>
      </header>
      <main className="frame main-frame" id="main">
        {session?.workspace && view === "workspace" && error && <p className="alert" role="alert">{error}</p>}
        {view === "workspace" ? (
          session?.workspace ? <Workspace session={session} onSessionChange={refreshSession} /> : <div className="signin panel">
            <GitBranch size={25} /><h1>Private workspace</h1>
            <p className="muted">{session ? "Sign in with GitHub to create agents, bring your own data, and compare versions." : "Checking workspace access…"}</p>
            <div className="row">
              {session?.github && <button type="button" className="primary" onClick={signIn}>Sign in with GitHub</button>}
              <button type="button" className="secondary" onClick={() => changeView("demo")}><ArrowLeft size={15} /> Back to demo</button>
            </div>
            {session && !session.github && <p className="small muted">GitHub sign-in is unavailable on this instance.</p>}
            {error && <p className="alert" role="alert">{error}</p>}
          </div>
        ) : (
          <>
            <section className="intro" aria-labelledby="demo-title">
              <div>
                <p className="eyebrow"><span className="status-dot" /> Guided demo</p>
                <h1 id="demo-title">From chat to action.</h1>
                <p className="intro-copy">Run a commerce agent, review its decisions, and follow the execution trace.</p>
              </div>
              <div className="store-card"><span className="store-icon"><ShoppingBag size={20} /></span><div><strong>Northstar Outfitters</strong><p>Fictional storefront</p></div></div>
            </section>
            <section aria-labelledby="workflows-title">
              <h2 className="subhead" id="workflows-title">Choose a workflow</h2>
              <div className="workflow-grid">
                {templates.map((entry) => {
                  const Icon = icons[entry];
                  return <button type="button" className="workflow-card" key={entry} aria-pressed={template === entry} disabled={busy}
                    onClick={() => { setTemplate(entry); setRecording(false); setError(""); showRun(null, entry); }}>
                    <span className="workflow-icon"><Icon size={18} /></span><span className="workflow-copy"><strong>{templateInfo[entry].label}</strong><span>{templateInfo[entry].description}</span></span><ArrowDownRight className="workflow-arrow" size={16} />
                  </button>;
                })}
              </div>
            </section>

            <div className="demo-controls">
              <div><span className="small muted">Example prompt</span><p>{templateInfo[template].sample}</p></div>
              <div className="row">
                <button type="button" className="primary" disabled={busy} onClick={start}><Play size={15} />{busy ? "Starting…" : "Run scenario"}</button>
                <button type="button" className="secondary" disabled={busy} aria-pressed={recording} onClick={() => { showRun(null, template); setError(""); setRecording(true); }}>View replay</button>
              </div>
            </div>
            {error && <p className="alert" role="alert">{error}</p>}
            {runId ? <Conversation id={runId} guest /> : recording ? <Replay key={template} template={template} /> : <div className="empty-preview"><GitBranch size={19} /><p>Run the scenario to see the conversation and its trace.</p></div>}
          </>
        )}
      </main>
      <footer className="frame app-footer"><span>Agent Workbench</span><a href="https://mherediauru.github.io/">By Matias Heredia <ArrowUpRight size={13} /></a></footer>
    </>
  );
}
