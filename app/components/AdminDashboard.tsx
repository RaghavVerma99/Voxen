"use client";

import { useCallback, useEffect, useState } from "react";

interface PublicAccount {
  id: string;
  name: string;
  email: string;
  plan: "free" | "pro" | "enterprise";
  role: "user" | "admin";
  status: "active" | "disabled";
  createdAt: string;
}

interface UsageRow {
  accountId: string;
  date: string;
  requests: number;
  audioSeconds: number;
  outputTokens: number;
  costMicros: number;
}

interface UsageReport {
  rows: UsageRow[];
  totals: {
    requests: number;
    audioSeconds: number;
    outputTokens: number;
    costMicros: number;
  };
}

interface BillingLine {
  accountId: string;
  plan: PublicAccount["plan"];
  period: string;
  rateVersion: string;
  baseMicros: number;
  requestMicros: number;
  usageMicros: number;
  totalMicros: number;
  requests: number;
  audioSeconds: number;
  outputTokens: number;
}

interface BillingReport {
  period: string;
  rate: { version: string; currency: string; rounding: string };
  reconciliation: {
    reconciled: boolean;
    totals: {
      expectedMicros: number;
      invoicedMicros: number;
      differenceMicros: number;
    };
  };
  invoices: Array<{
    id: string;
    providerInvoiceId: string;
    accountId: string;
    period: string;
    status: string;
    amountMicros: number;
    currency: string;
    rateVersion: string;
  }>;
  lines: BillingLine[];
  totals: {
    baseMicros: number;
    requestMicros: number;
    usageMicros: number;
    totalMicros: number;
  };
}

interface Draft {
  plan: PublicAccount["plan"];
  status: PublicAccount["status"];
}

interface OperationsPayload {
  ready: { aiConfigured: boolean; accessConfigured: boolean; configErrors: string[]; stateOk: boolean };
  appointments: Array<{ confirmationCode: string; startsAt: string; endsAt: string; status: string; service?: string; name?: string; email?: string; phone?: string }>;
  handoffs: Array<{ sessionHash: string; reason: string; updatedAt: string }>;
  reminders?: { due: number; upcoming: number; sent: number; failed: number; claimed: number };
}

function money(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

export default function AdminDashboard() {
  const [adminKey, setAdminKey] = useState("");
  const [period, setPeriod] = useState(new Date().toISOString().slice(0, 7));
  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [billing, setBilling] = useState<BillingReport | null>(null);
  const [operations, setOperations] = useState<OperationsPayload | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [plan, setPlan] = useState<PublicAccount["plan"]>("free");
  const [newKey, setNewKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAdminKey(sessionStorage.getItem("voxen.adminKey") ?? "");
  }, []);

  const request = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (!adminKey) throw new Error("Enter the admin key first.");
      const response = await fetch(path, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-admin-key": adminKey,
          ...init?.headers,
        },
        cache: "no-store",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as
          | { detail?: { message?: string } }
          | null;
        throw new Error(
          body?.detail?.message ?? `Request failed (${response.status}).`,
        );
      }
      return (await response.json()) as T;
    },
    [adminKey],
  );

  const refresh = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const [accountData, usageData, billingData, operationsResult] = await Promise.all([
        request<{ accounts: PublicAccount[] }>("/api/admin/accounts"),
        request<UsageReport>("/api/admin/usage"),
        request<BillingReport>(
          `/api/admin/billing?period=${encodeURIComponent(period)}`,
        ),
        request<OperationsPayload>("/api/admin/operations").catch(() => null),
      ]);
      setAccounts(accountData.accounts);
      setUsage(usageData);
      setBilling(billingData);
      setOperations(operationsResult);
      setDrafts(
        Object.fromEntries(
          accountData.accounts.map((account) => [
            account.id,
            { plan: account.plan, status: account.status },
          ]),
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [period, request]);

  function saveKey(value: string) {
    setAdminKey(value);
    if (value) sessionStorage.setItem("voxen.adminKey", value);
    else sessionStorage.removeItem("voxen.adminKey");
  }

  async function createAccount(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNewKey("");
    try {
      const created = await request<{ account: PublicAccount; apiKey: string }>(
        "/api/admin/accounts",
        {
          method: "POST",
          body: JSON.stringify({ name, email, plan }),
        },
      );
      setNewKey(created.apiKey);
      setName("");
      setEmail("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveAccount(account: PublicAccount) {
    const draft = drafts[account.id] ?? {
      plan: account.plan,
      status: account.status,
    };
    setBusy(true);
    setError("");
    try {
      await request("/api/admin/accounts", {
        method: "PATCH",
        body: JSON.stringify({ id: account.id, ...draft }),
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-page">
      <header className="admin-header">
        <p className="admin-eyebrow">VOXEN OPERATIONS</p>
        <h1>Accounts and billing</h1>
        <p className="admin-lede">
          Provision API keys, inspect daily quotas, and review metered usage.
        </p>
      </header>

      <section className="admin-panel admin-auth">
        <label className="admin-field">
          Admin key
          <input
            className="admin-input"
            type="password"
            value={adminKey}
            placeholder="x-admin-key"
            onChange={(event) => saveKey(event.target.value)}
          />
        </label>
        <label className="admin-field">
          Billing period (UTC)
          <input
            className="admin-input"
            value={period}
            placeholder="YYYY-MM"
            onChange={(event) => setPeriod(event.target.value)}
          />
        </label>
        <button
          className="admin-button"
          onClick={() => void refresh()}
          disabled={busy}
        >
          {busy ? "Loading…" : "Load dashboard"}
        </button>
      </section>

      {error ? <p className="admin-error">{error}</p> : null}
      {newKey ? (
        <section className="admin-panel admin-new-key">
          <h2>New API key</h2>
          <p className="admin-lede">
            Copy this now. It is shown once and stored only as a hash.
          </p>
          <code className="admin-code">{newKey}</code>
        </section>
      ) : null}

      <div className="admin-grid">
        <section className="admin-panel">
          <h2>Create account</h2>
          <form
            onSubmit={(event) => void createAccount(event)}
            className="admin-form"
          >
            <input
              className="admin-input"
              placeholder="Name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <input
              className="admin-input"
              placeholder="Email (optional)"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
            <select
              className="admin-input"
              value={plan}
              onChange={(event) =>
                setPlan(event.target.value as PublicAccount["plan"])
              }
            >
              <option value="free">Free — 50 requests/day</option>
              <option value="pro">Pro — 1,000 requests/day</option>
              <option value="enterprise">Enterprise — 20,000 requests/day</option>
            </select>
            <button className="admin-button" type="submit" disabled={busy}>
              Create
            </button>
          </form>
        </section>

        <section className="admin-panel">
          <h2>Usage totals</h2>
          <dl className="admin-stats">
            <dt>Requests</dt>
            <dd>{usage?.totals.requests ?? 0}</dd>
            <dt>Realtime audio</dt>
            <dd>{Math.round(usage?.totals.audioSeconds ?? 0)}s</dd>
            <dt>Output tokens</dt>
            <dd>{usage?.totals.outputTokens ?? 0}</dd>
            <dt>Metered cost</dt>
            <dd>{money(usage?.totals.costMicros ?? 0)}</dd>
            <dt>Invoiced total</dt>
            <dd>{money(billing?.totals.totalMicros ?? 0)}</dd>
          </dl>
        </section>
      </div>

      <section className="admin-panel admin-table-panel">
        <h2>Operations</h2>
        <div className="admin-grid">
          <div>
            <h3 className="admin-subhead">Readiness</h3>
            <dl className="admin-stats">
              <dt>AI configured</dt><dd>{operations?.ready.aiConfigured ? "yes" : "no"}</dd>
              <dt>Access configured</dt><dd>{operations?.ready.accessConfigured ? "yes" : "no"}</dd>
              <dt>State backend</dt><dd>{operations?.ready.stateOk ? "ok" : "error"}</dd>
              <dt>Config errors</dt><dd>{operations?.ready.configErrors.length ?? 0}</dd>
            </dl>
            {(operations?.ready.configErrors.length ?? 0) > 0 ? (
              <ul className="admin-list">{operations!.ready.configErrors.map((e) => <li key={e}>{e}</li>)}</ul>
            ) : null}
          </div>
          <div>
            <h3 className="admin-subhead">Reminders</h3>
            <dl className="admin-stats">
              <dt>Due now</dt><dd>{operations?.reminders?.due ?? 0}</dd>
              <dt>Sent</dt><dd>{operations?.reminders?.sent ?? 0}</dd>
              <dt>Failed</dt><dd>{operations?.reminders?.failed ?? 0}</dd>
            </dl>
            <h3 className="admin-subhead">Recent handoffs</h3>
            {operations?.handoffs.length ? (
              <ul className="admin-list">
                {operations.handoffs.map((h) => (
                  <li key={`${h.sessionHash}-${h.updatedAt}`}><code>{h.sessionHash}</code> — {h.reason} <span className="admin-sub">({new Date(h.updatedAt).toLocaleString()})</span></li>
                ))}
              </ul>
            ) : <p className="admin-sub">No handoffs.</p>}
          </div>
        </div>
        <h3 className="admin-subhead">Recent appointments</h3>
        {operations?.appointments.length ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Code</th><th>When</th><th>Service</th><th>Contact</th><th>Status</th></tr></thead>
              <tbody>
                {operations.appointments.map((a) => (
                  <tr key={`${a.confirmationCode}-${a.startsAt}`}>
                    <td><code>{a.confirmationCode}</code></td>
                    <td>{new Date(a.startsAt).toLocaleString()}</td>
                    <td>{a.service || "—"}</td>
                    <td>{[a.name, a.email, a.phone].filter(Boolean).join(" · ") || "—"}</td>
                    <td>{a.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="admin-sub">No appointments yet.</p>}
      </section>

      <section className="admin-panel admin-table-panel">
        <h2>Accounts</h2>
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Plan</th>
                <th>Status</th>
                <th>Role</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => {
                const draft = drafts[account.id] ?? {
                  plan: account.plan,
                  status: account.status,
                };
                return (
                  <tr key={account.id}>
                    <td>
                      {account.name}
                      <br />
                      <small className="admin-sub">
                        {account.email || account.id}
                      </small>
                    </td>
                    <td>
                      <select
                        className="admin-input"
                        value={draft.plan}
                        onChange={(event) =>
                          setDrafts((current) => ({
                            ...current,
                            [account.id]: {
                              ...draft,
                              plan: event.target.value as PublicAccount["plan"],
                            },
                          }))
                        }
                      >
                        <option value="free">free</option>
                        <option value="pro">pro</option>
                        <option value="enterprise">enterprise</option>
                      </select>
                    </td>
                    <td>
                      <select
                        className="admin-input"
                        value={draft.status}
                        onChange={(event) =>
                          setDrafts((current) => ({
                            ...current,
                            [account.id]: {
                              ...draft,
                              status: event.target.value as PublicAccount["status"],
                            },
                          }))
                        }
                      >
                        <option value="active">active</option>
                        <option value="disabled">disabled</option>
                      </select>
                    </td>
                    <td>{account.role}</td>
                    <td>
                      <button
                        className="admin-button"
                        onClick={() => void saveAccount(account)}
                        disabled={busy}
                      >
                        Save
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="admin-panel admin-table-panel">
        <h2>Billing by account</h2>
        <p className="admin-sub">
          Period {billing?.period ?? period} · rate card{" "}
          {billing?.rate?.version ?? "—"} · reconciliation{" "}
          {billing?.reconciliation?.reconciled ? "matched" : "needs review"}
          {billing?.reconciliation?.totals
            ? ` (expected ${money(billing.reconciliation.totals.expectedMicros)}, invoiced ${money(billing.reconciliation.totals.invoicedMicros)})`
            : ""}
        </p>
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Plan</th>
                <th>Requests</th>
                <th>Base</th>
                <th>Meter</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {(billing?.lines ?? []).map((line) => (
                <tr key={line.accountId}>
                  <td>{line.accountId}</td>
                  <td>{line.plan}</td>
                  <td>{line.requests}</td>
                  <td>{money(line.baseMicros)}</td>
                  <td>{money(line.requestMicros + line.usageMicros)}</td>
                  <td>{money(line.totalMicros)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h3 className="admin-subhead">Provider invoices</h3>
        {billing?.invoices?.length ? (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Account</th>
                  <th>Status</th>
                  <th>Amount</th>
                  <th>Rate</th>
                </tr>
              </thead>
              <tbody>
                {billing.invoices.map((invoice) => (
                  <tr key={invoice.id}>
                    <td><code>{invoice.providerInvoiceId}</code></td>
                    <td>{invoice.accountId}</td>
                    <td>{invoice.status}</td>
                    <td>{money(invoice.amountMicros)} {invoice.currency}</td>
                    <td>{invoice.rateVersion}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="admin-sub">No finalized provider invoices for this period.</p>
        )}
      </section>
    </main>
  );
}
