"use client";

import { useState, type FormEvent } from "react";
import { WaveIcon } from "./Icons";

interface AccessGateProps {
  /** Access-gate verification (preview password). */
  onSubmit: (code: string) => void;
  busy: boolean;
  error: string;
  /** When true, account identity mode is active and an API key is required. */
  identityRequired?: boolean;
  /** Exchanges an API key (and optional access code) for a browser session. */
  onIdentitySubmit?: (apiKey: string, accessCode: string) => void;
  /** Whether the preview access code is also required in identity mode. */
  accessRequired?: boolean;
}

export default function AccessGate({
  onSubmit,
  busy,
  error,
  identityRequired = false,
  onIdentitySubmit,
  accessRequired = false,
}: AccessGateProps) {
  const [code, setCode] = useState("");
  const [apiKey, setApiKey] = useState("");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (identityRequired) {
      const trimmedKey = apiKey.trim();
      const trimmedCode = code.trim();
      if (!trimmedKey || (accessRequired && !trimmedCode)) return;
      onIdentitySubmit?.(trimmedKey, trimmedCode);
      return;
    }
    const trimmed = code.trim();
    if (trimmed) onSubmit(trimmed);
  }

  const canSubmit = identityRequired
    ? apiKey.trim().length > 0 && (!accessRequired || code.trim().length > 0)
    : code.trim().length > 0;

  return (
    <main className="gate">
      <div className="gate-card">
        <span className="brand-mark">
          <WaveIcon size={22} />
        </span>
        <h1>Voxen</h1>
        <p>
          {identityRequired
            ? "Sign in with your API key to start a voice session. The key is exchanged once for an HttpOnly browser session."
            : "This preview is protected. Enter your access code to start a voice session."}
        </p>

        <form onSubmit={handleSubmit}>
          {identityRequired ? (
            <>
              <label className="sr-only" htmlFor="account-api-key">
                API key
              </label>
              <input
                id="account-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="API key (vk_…)"
                autoComplete="off"
                autoFocus
                spellCheck={false}
              />
              {accessRequired ? (
                <>
                  <label className="sr-only" htmlFor="access-code">
                    Access code
                  </label>
                  <input
                    id="access-code"
                    type="password"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    placeholder="Access code"
                    autoComplete="current-password"
                    spellCheck={false}
                  />
                </>
              ) : null}
            </>
          ) : (
            <>
              <label className="sr-only" htmlFor="access-code">
                Access code
              </label>
              <input
                id="access-code"
                type="password"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="Access code"
                autoComplete="current-password"
                autoFocus
                spellCheck={false}
              />
            </>
          )}
          {error ? (
            <p className="gate-error" role="alert">
              {error}
            </p>
          ) : null}
          <button
            type="submit"
            className="btn primary"
            disabled={!canSubmit || busy}
          >
            {busy ? "Checking…" : "Enter"}
          </button>
        </form>
      </div>
    </main>
  );
}
