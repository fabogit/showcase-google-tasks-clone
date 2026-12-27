import type { FormEvent, ReactElement, RefObject } from "react";
import type { KeyStoreState } from "../../ai/keyStore";
import { isGeminiModelId } from "../../ai/transport";
import {
  MAX_AI_HISTORY_TURNS,
  MIN_AI_HISTORY_TURNS,
  type AiSettings,
  type AiSettingsPatch,
} from "../../hooks/useAiSettings";
import { formatKeyStatusBadge } from "./shared";

export interface AiAssistantSectionProps {
  readonly effectiveAiSettings: AiSettings;
  readonly effectiveKeyState: KeyStoreState;
  readonly apiKeyInputRef: RefObject<HTMLInputElement | null>;
  readonly apiKeyDraft: string;
  readonly showApiKey: boolean;
  readonly aiKeyError: string | null;
  readonly aiKeyFeedback: string | null;
  readonly historyDraft: string | null;
  readonly onApiKeyDraftChange: (value: string) => void;
  readonly onToggleShowApiKey: () => void;
  readonly onSaveApiKey: (event: FormEvent) => void;
  readonly onClearApiKey: () => void;
  readonly onApplyAiSettingsPatch: (patch: AiSettingsPatch) => void;
  readonly onStorageModeChange: (rawMode: string) => void;
  readonly onLocalTtlChange: (rawTtl: string) => void;
  readonly onHistoryTurnsChange: (rawValue: string) => void;
  readonly onHistoryTurnsBlur: () => void;
}

export function AiAssistantSection({
  effectiveAiSettings,
  effectiveKeyState,
  apiKeyInputRef,
  apiKeyDraft,
  showApiKey,
  aiKeyError,
  aiKeyFeedback,
  historyDraft,
  onApiKeyDraftChange,
  onToggleShowApiKey,
  onSaveApiKey,
  onClearApiKey,
  onApplyAiSettingsPatch,
  onStorageModeChange,
  onLocalTtlChange,
  onHistoryTurnsChange,
  onHistoryTurnsBlur,
}: AiAssistantSectionProps): ReactElement {
  return (
    <section className="settings-modal-section" aria-labelledby="settings-ai-heading">
      <div className="settings-subsection-header">
        <h3 id="settings-ai-heading">AI Assistant</h3>
        <span
          className={`settings-ai-status ${effectiveKeyState.hasKey ? "settings-ai-status--configured" : ""}`}
        >
          {formatKeyStatusBadge(effectiveKeyState)}
        </span>
      </div>

      <p className="settings-section-note">
        Requests are sent directly from your browser to{" "}
        <code>generativelanguage.googleapis.com</code> with <code>store: false</code> (no
        server-side conversation retention). Bring your own free-tier Gemini API key from{" "}
        <a href="https://aistudio.google.com" target="_blank" rel="noreferrer">
          aistudio.google.com
        </a>
        .
      </p>

      <form className="settings-ai-key-form" onSubmit={onSaveApiKey}>
        <label htmlFor="settings-ai-api-key" className="settings-ai-label">
          Gemini API key
        </label>
        <div className="settings-ai-key-row">
          <input
            ref={apiKeyInputRef}
            id="settings-ai-api-key"
            type={showApiKey ? "text" : "password"}
            className="settings-ai-input"
            value={apiKeyDraft}
            autoComplete="off"
            spellCheck={false}
            placeholder="Enter your Gemini API key"
            onChange={(event) => onApiKeyDraftChange(event.target.value)}
          />
          <button
            type="button"
            className="btn-secondary"
            aria-label={showApiKey ? "Hide API key" : "Show API key"}
            aria-pressed={showApiKey}
            onClick={onToggleShowApiKey}
          >
            {showApiKey ? "Hide" : "Show"}
          </button>
        </div>

        <div className="settings-actions-row">
          <button type="submit" className="btn-primary">
            Save key
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={onClearApiKey}
            disabled={!effectiveKeyState.hasKey}
          >
            Clear key now
          </button>
        </div>
      </form>

      {aiKeyError ? (
        <div className="settings-notice settings-notice--error" role="alert">
          {aiKeyError}
        </div>
      ) : null}

      {aiKeyFeedback ? <output className="settings-ai-feedback">{aiKeyFeedback}</output> : null}

      <div className="settings-row">
        <label htmlFor="settings-ai-model-select">Model</label>
        <select
          id="settings-ai-model-select"
          className="settings-select"
          value={effectiveAiSettings.model}
          onChange={(event) => {
            const value = event.target.value;
            if (isGeminiModelId(value)) {
              onApplyAiSettingsPatch({ model: value });
            }
          }}
        >
          <option value="gemini-helium">Gemini Helium (Default · Free Tier)</option>
          <option value="gemini-3.5-flash-lite">Gemini 3.5 Flash-Lite (Fast · Free Tier)</option>
        </select>
      </div>

      <div className="settings-row">
        <label htmlFor="settings-ai-storage-mode-select">Key storage mode</label>
        <select
          id="settings-ai-storage-mode-select"
          className="settings-select"
          value={effectiveAiSettings.storageMode}
          onChange={(event) => onStorageModeChange(event.target.value)}
        >
          <option value="session">Session (cleared on tab close)</option>
          <option value="memory">Memory only (RAM)</option>
          <option value="local">Local storage (persistent, opt-in)</option>
        </select>
      </div>

      {effectiveAiSettings.storageMode === "local" ? (
        <>
          <div className="settings-row">
            <label htmlFor="settings-ai-local-ttl-select">Local key TTL</label>
            <select
              id="settings-ai-local-ttl-select"
              className="settings-select"
              value={effectiveAiSettings.localTtl}
              onChange={(event) => onLocalTtlChange(event.target.value)}
            >
              <option value="24h">24 hours</option>
              <option value="7d">7 days</option>
              <option value="30d">30 days</option>
            </select>
          </div>
          <p className="settings-notice settings-notice--warning" role="note">
            Security note: Client-side TTL is operational hygiene to limit accidental persistence on
            shared machines, not protection against XSS attacks.
          </p>
        </>
      ) : null}

      <div className="settings-row">
        <label htmlFor="settings-ai-history-turns">History turn limit</label>
        <input
          id="settings-ai-history-turns"
          type="number"
          className="settings-ai-number-input"
          min={MIN_AI_HISTORY_TURNS}
          max={MAX_AI_HISTORY_TURNS}
          step={1}
          value={historyDraft ?? String(effectiveAiSettings.maxHistoryTurns)}
          onChange={(event) => onHistoryTurnsChange(event.target.value)}
          onBlur={onHistoryTurnsBlur}
        />
      </div>
    </section>
  );
}
