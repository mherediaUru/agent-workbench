"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Database, KeyRound } from "lucide-react";
import type { DataSource, ModelSettings as ModelState, SourcePreview } from "@/lib/domain";
import { api, errorText } from "./client";
import { amount } from "./conversation";

export function ModelSettings({ onChange }: { onChange: () => Promise<void> }) {
  const [settings, setSettings] = useState<ModelState | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    api<ModelState>("model-settings").then((result) => {
      if (active) setSettings(result);
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, []);

  async function update(action: "connect" | "test" | "disconnect") {
    setBusy(true);
    setError("");
    setNotice("");
    const submittedKey = key;
    if (action === "connect") setKey("");
    try {
      const result = await api<ModelState>("model-settings", action === "connect" ? { action, apiKey: submittedKey } : { action });
      setSettings(result);
      await onChange();
      setNotice(action === "disconnect" ? "OpenAI connection removed." : "OpenAI connection verified.");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head"><h2><KeyRound size={17} /> Model settings</h2>{settings?.connected && <span className="pill">Key saved</span>}</div>
      <div className="panel-body stack">
        <p className="muted">Connect an OpenAI project key to run live models. Model usage is billed to that OpenAI project.</p>
        {settings && !settings.enabled && <p className="notice">OpenAI connection storage is unavailable on this instance.</p>}
        {settings?.connected && <div className="model-list"><strong>Available models</strong><ul>{settings.models.map((model) => <li key={model}><code>{model}</code></li>)}</ul></div>}
        <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void update("connect"); }}>
          <label>OpenAI API key
            <input type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" value={key} onChange={(event) => setKey(event.target.value)} maxLength={453} disabled={busy || !settings?.enabled} required />
          </label>
          <div className="row">
            <button className="primary" type="submit" disabled={busy || !settings?.enabled || !key.trim()}>{settings?.connected ? "Replace and verify key" : "Connect OpenAI"}</button>
            {settings?.connected && <>
              <button className="secondary" type="button" disabled={busy || !settings.enabled} onClick={() => update("test")}>Test connection</button>
              <button className="secondary" type="button" disabled={busy} onClick={() => update("disconnect")}>Remove key</button>
            </>}
          </div>
        </form>
        {error && <p className="alert" role="alert">{error}</p>}
        {notice && <p className="notice" role="status">{notice}</p>}
      </div>
    </section>
  );
}

type ImportInput = { name: string; csv: string; documents: { title: string; text: string }[] };

function Preview({ value }: { value: SourcePreview }) {
  return (
    <div className="stack">
      {value.errors.length > 0 && <ul className="alert import-errors" aria-label="Import errors">{value.errors.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
      <p className="small muted">{value.orders} {value.orders === 1 ? "order" : "orders"} · {value.documents} {value.documents === 1 ? "policy" : "policies"}</p>
      {value.rows.length > 0 && <div className="table-wrap">
        <table>
          <caption className="sr-only">Imported order preview</caption>
          <thead><tr><th scope="col">Order</th><th scope="col">Status</th><th scope="col">Channel</th><th scope="col">Date</th><th scope="col">Gross</th><th scope="col">Paid</th></tr></thead>
          <tbody>{value.rows.map((row) => <tr key={row.number}><th scope="row">#{row.number}</th><td>{row.status}</td><td>{row.channel}</td><td>{row.orderedOn}</td><td>{amount.format(row.grossCents / 100)}</td><td>{row.paid ? "Yes" : "No"}</td></tr>)}</tbody>
        </table>
      </div>}
      {value.titles.length > 0 && <ul className="dataset-list" aria-label="Policy documents">{value.titles.map((title, index) => <li key={`${title}-${index}`}>{title}</li>)}</ul>}
    </div>
  );
}

const sampleCsv = "number,status,channel,ordered_on,gross_cents,paid\n2001,Processing,Online,2026-11-01,12500,true\n2002,Shipped,Retail,2026-11-03,7900,true\n";
const csvDownload = `data:text/csv;charset=utf-8,${encodeURIComponent(sampleCsv)}`;

export function DataLibrary({ sources, onChange }: { sources: DataSource[]; onChange: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [csv, setCsv] = useState<File | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("");
  const [policy, setPolicy] = useState("");
  const [preview, setPreview] = useState<{ input: ImportInput; details: SourcePreview } | null>(null);
  const [saved, setSaved] = useState("");
  const [selected, setSelected] = useState("");
  const [details, setDetails] = useState<{ id: string; value: SourcePreview } | null>(null);
  const [detailError, setDetailError] = useState("");
  const [fileReset, setFileReset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!selected) return;
    let active = true;
    api<SourcePreview>(`sources/${selected}`).then((value) => { if (active) setDetails({ id: selected, value }); })
      .catch((failure) => { if (active) setDetailError(errorText(failure)); });
    return () => { active = false; };
  }, [selected]);

  function clearPreview() {
    setPreview(null);
    setSaved("");
  }

  async function inspect(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    clearPreview();
    try {
      if (csv && csv.size > 1_000_000) throw new Error("The orders CSV must be 1 MB or smaller.");
      if (files.length + Number(Boolean(policy.trim())) > 6 || files.some((file) => file.size > 128_000)) {
        throw new Error("Add up to six policies, each 128 KB or smaller.");
      }
      const documents = await Promise.all(files.map(async (file) => ({ title: file.name, text: await file.text() })));
      if (policy.trim()) documents.push({ title: title.trim(), text: policy });
      const input = { name, csv: csv ? await csv.text() : "", documents };
      setPreview({ input, details: await api<SourcePreview>("sources/preview", input) });
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!preview || preview.details.errors.length) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ id: string; number: number }>("sources", preview.input);
      setPreview(null);
      setSaved(`Imported ${preview.input.name.trim()} v${result.number}.`);
      setCsv(null); setFiles([]); setPolicy(""); setTitle("");
      setFileReset((value) => value + 1);
      setDetailError("");
      setSelected(result.id);
      await onChange();
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-head"><h2><Database size={17} /> Import workspace data</h2></div>
        <div className="panel-body stack">
          <p className="muted">Upload orders, add policy documents, or combine them in one source version.</p>
          <form className="form-stack" onSubmit={inspect}>
            <label>Data source name<input required minLength={2} maxLength={70} placeholder="Store data" value={name} onChange={(event) => { setName(event.target.value); clearPreview(); }} disabled={busy} /></label>
            <div className="form-columns" key={fileReset}>
              <label>Orders CSV<input type="file" accept=".csv,text/csv" onChange={(event) => { setCsv(event.target.files?.[0] ?? null); clearPreview(); }} disabled={busy} /></label>
              <label>Policy files (.txt or .md)<input type="file" multiple accept=".txt,.md,text/plain,text/markdown" onChange={(event) => { setFiles(Array.from(event.target.files ?? [])); clearPreview(); }} disabled={busy} /></label>
            </div>
            <a className="inline-link small" href={csvDownload} download="workbench-orders-example.csv">Download example CSV</a>
            <details>
              <summary>Paste a policy</summary>
              <div className="form-stack paste-policy">
                <label>Policy title<input value={title} maxLength={120} onChange={(event) => { setTitle(event.target.value); clearPreview(); }} disabled={busy} /></label>
                <label>Policy text<textarea rows={4} value={policy} maxLength={128000} onChange={(event) => { setPolicy(event.target.value); clearPreview(); }} disabled={busy} /></label>
              </div>
            </details>
            <div className="row">
              <button type="submit" className="primary" disabled={busy || (!csv && !files.length && !policy.trim())}>Preview import</button>
              {preview && !preview.details.errors.length && <button type="button" className="secondary" onClick={save} disabled={busy}>Confirm import</button>}
            </div>
          </form>
          {preview && <Preview value={preview.details} />}
          {error && <p className="alert" role="alert">{error}</p>}
          {saved && <p className="notice" role="status">{saved}</p>}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>Data sources</h2></div>
        <div className="panel-body form-stack">
          {!sources.length ? <p className="muted">Your imported data sources will appear here.</p> : (
            <label>View source version<select value={selected} onChange={(event) => { setSelected(event.target.value); setDetailError(""); }}>
              <option value="">Choose a data source</option>
              {sources.map((source) => <option key={source.id} value={source.id}>{source.name} · v{source.number}</option>)}
            </select></label>
          )}
          {selected && (details?.id === selected ? <Preview value={details.value} /> : !detailError && <p className="muted">Loading source…</p>)}
          {detailError && <p className="alert" role="alert">{detailError}</p>}
        </div>
      </section>
    </div>
  );
}
