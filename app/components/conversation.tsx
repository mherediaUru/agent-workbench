"use client";

import { useEffect, useState } from "react";
import { ArrowUp, CircleCheck, Clock3, GitBranch, ListTree, RotateCcw, ShieldCheck } from "lucide-react";
import { type Approval, type Outcome, type Report, type Run, type RunEvent, type Template } from "@/lib/domain";
import { api, errorText } from "./client";
import recording from "./recorded-demo.json";

export const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function useConversation(runId: string | null) {
  const [run, setRun] = useState<Run | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);

  useEffect(() => {
    if (!runId) return;
    let disposed = false;
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;

    async function connect() {
      try {
        const snapshot = await api<{ run: Run; events: RunEvent[] }>(`runs/${runId}`);
        if (disposed) return;
        setRun(snapshot.run);
        setEvents(snapshot.events);
        setError("");
        if (!["queued", "running"].includes(snapshot.run.status)) return;
        source = new EventSource(`/api/runs/${runId}/events?after=${snapshot.events.at(-1)?.id ?? 0}`);
        source.addEventListener("workbench", (value) => {
          const event = JSON.parse((value as MessageEvent).data) as RunEvent;
          setEvents((previous) => previous.some(({ id }) => id === event.id) ? previous : [...previous, event]);
        });
        source.addEventListener("status", (value) => {
          setRun(JSON.parse((value as MessageEvent).data) as Run);
          source?.close();
        });
        source.onerror = () => {
          source?.close();
          if (!disposed) timer = setTimeout(connect, 700);
        };
      } catch (failure) {
        if (disposed) return;
        if (retries++ < 2) timer = setTimeout(connect, 700);
        else setError(errorText(failure));
      }
    }
    void connect();
    return () => { disposed = true; source?.close(); clearTimeout(timer); };
  }, [runId, revision]);

  return { run: run?.id === runId ? run : null, events: run?.id === runId ? events : [], error, reconnect: () => refresh((value) => value + 1) };
}

function SalesTable({ report }: { report: Report }) {
  return (
    <div className="sales">
      <p className="muted small">{report.start} to {report.end} · USD</p>
      {report.rows.length ? (
        <table>
          <caption className="sr-only">Paid orders and gross revenue by channel</caption>
          <thead><tr><th scope="col">Channel</th><th scope="col">Orders</th><th scope="col">Gross revenue</th></tr></thead>
          <tbody>{report.rows.map((row) => <tr key={row.channel}><th scope="row">{row.channel}</th><td>{row.orders}</td><td>{amount.format(row.grossCents / 100)}</td></tr>)}</tbody>
        </table>
      ) : <p className="muted small">No paid orders in this period.</p>}
    </div>
  );
}

function Answer({ value }: { value: Outcome }) {
  return <>
    <p>{value.text}</p>
    {value.facts?.report && <SalesTable report={value.facts.report} />}
    {Boolean(value.facts?.citations?.length) && <ul className="citations" aria-label="Sources">
      {value.facts?.citations?.map((citation) => <li key={citation.id}><details><summary>{citation.title}</summary><p>{citation.text}</p></details></li>)}
    </ul>}
  </>;
}

const replay = recording as Record<Template, { message: string; steps: string[]; outcome: Outcome; rejected?: Outcome; rejectedSteps?: string[] }>;

function ApprovalCard({ proposal, disabled, onDecision }: { proposal: Pick<Approval, "orderNumber" | "tag">; disabled: boolean; onDecision: (choice: "approve" | "reject") => void }) {
  return (
    <div className="approval">
      <p className="approval-title"><ShieldCheck size={16} aria-hidden="true" /> Approval required</p>
      <p>Add <code>{proposal.tag}</code> to order <strong>#{proposal.orderNumber}</strong>.</p>
      <div className="row"><button type="button" className="primary" disabled={disabled} onClick={() => onDecision("approve")}>Approve change</button><button type="button" className="secondary" disabled={disabled} onClick={() => onDecision("reject")}>Reject</button></div>
    </div>
  );
}

export function Replay({ template }: { template: Template }) {
  const [decision, setDecision] = useState<"approve" | "reject" | null>(null);
  const data = replay[template];
  const pending = template === "operations" && !decision;
  return (
    <div className="conversation-grid">
      <section className="panel conversation">
        <div className="panel-head"><h2>Recorded interaction</h2><span className="pill">Replay</span></div>
        <div className="messages" aria-live="polite">
          <div className="bubble user"><b>You</b><p>{data.message}</p></div>
          {pending ? <ApprovalCard proposal={{ orderNumber: "1042", tag: "needs-review" }} disabled={false} onDecision={setDecision} />
            : <div className="bubble agent"><b>Agent Workbench</b><Answer value={decision === "reject" ? data.rejected! : data.outcome} /></div>}
        </div>
        <div className="panel-foot"><span className="muted small">Replay using fictional store data.</span>{decision && <button type="button" className="ghost" onClick={() => setDecision(null)}><RotateCcw size={14} /> Restart</button>}</div>
      </section>
      <aside className="panel trace">
        <div className="panel-head"><h2><ListTree size={17} /> Execution trace</h2></div>
        <ol className="trace-list">
          {(decision === "reject" ? data.rejectedSteps ?? [] : data.steps.filter((step) => !step.startsWith("Apply approved tag") || decision === "approve")).map((step) => <li key={step}><CircleCheck size={15} /><span>{step}</span></li>)}
          {decision === "reject" && <li><CircleCheck size={15} /><span>Order left unchanged</span></li>}
        </ol>
      </aside>
    </div>
  );
}

export function Conversation({ id, guest = false, onSave }: { id: string; guest?: boolean; onSave?: (run: Run, outcome: Outcome) => void }) {
  const { run, events, error: connectionError, reconnect } = useConversation(id);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setError] = useState("");
  const outcome = events.findLast((entry) => entry.type === "outcome")?.data as Outcome | undefined;
  const waiting = !run || ["queued", "running"].includes(run.status);

  async function submit(kind: "decision" | "messages", body: unknown) {
    setBusy(true);
    setError("");
    try {
      await api(`runs/${id}/${kind}`, body);
      if (kind === "messages") setMessage("");
      reconnect();
    } catch (error) {
      setError(errorText(error));
      reconnect();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="conversation-grid">
      <section className="panel conversation">
        <div className="panel-head"><h2>{run?.agentName ?? "Conversation"}</h2><span className="pill">{run?.model === "fixture" ? "Fixture model" : run ? `Live · ${run.model}` : "Connecting"}</span></div>
        <div className="messages" aria-live="polite">
          {events.map((entry) => {
            if (entry.type === "message") return <div key={entry.id} className="bubble user"><b>You</b><p>{String(entry.data.text)}</p></div>;
            if (entry.type === "outcome") return <div key={entry.id} className="bubble agent"><b>Agent Workbench</b><Answer value={entry.data as Outcome} /></div>;
            if (entry.type === "decision") return <p className="decision-note" key={entry.id}>{entry.data.decision === "approve" ? "Approved by you" : "Rejected by you"}</p>;
            return null;
          })}
          {run?.approval && (
            <ApprovalCard proposal={run.approval} disabled={busy} onDecision={(decision) => submit("decision", { approvalId: run.approval?.id, decision })} />
          )}
          {waiting && !connectionError && <p className="working"><Clock3 size={14} /> Running workflow…</p>}
          {(connectionError || localError || run?.error) && <p className="alert" role="alert">{connectionError || localError || run?.error}</p>}
          {connectionError && <button type="button" className="secondary" onClick={reconnect}>Reconnect</button>}
        </div>
        {guest
          ? <div className="panel-foot"><span className="muted small">Fictional orders in an isolated demo session.</span></div>
          : <form className="composer" onSubmit={(event) => { event.preventDefault(); if (message.trim()) void submit("messages", { message }); }}>
            <label className="sr-only" htmlFor="follow-up">Follow-up message</label>
            <input id="follow-up" value={message} onChange={(event) => setMessage(event.target.value)} maxLength={1800} placeholder="Ask a follow-up…" disabled={run?.status !== "complete" || busy} />
            <button className="primary icon-button" type="submit" aria-label="Send message" disabled={run?.status !== "complete" || busy || !message.trim()}><ArrowUp size={17} /></button>
          </form>}
      </section>
      <aside className="panel trace">
        <div className="panel-head"><h2><ListTree size={17} /> Execution trace</h2></div>
        {run && <div className="trace-meta"><GitBranch size={14} /> v{run.versionNumber} <span>{run.backend === "shopify" ? "Shopify development store" : run.sourceId ? `${run.sourceName} v${run.sourceNumber}` : "Fictional store"}</span></div>}
        <ol className="trace-list">{events.filter(({ type }) => ["step", "approval", "usage"].includes(type)).map((entry) => (
          <li key={entry.id}><CircleCheck size={15} /><span>{entry.type === "approval" ? "Request human approval" : entry.type === "usage" ? `${Number(entry.data.input) + Number(entry.data.output)} model tokens` : String(entry.data.label)}{typeof entry.data.detail === "string" && <small>{entry.data.detail}</small>}</span></li>
        ))}</ol>
        {onSave && run && run.status === "complete" && outcome && events.filter(({ type }) => type === "message").length === 1 && <div className="panel-foot"><button type="button" className="secondary" onClick={() => onSave(run, outcome)}>Save evaluation case</button></div>}
      </aside>
    </div>
  );
}
