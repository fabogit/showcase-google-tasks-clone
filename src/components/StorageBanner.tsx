import { useState, type ReactElement } from "react";
import type { PersistenceStatus } from "../storage/TaskRepository";
import { AlertIcon, CloseIcon } from "./Icons";

interface StorageBannerProps {
  readonly message: string;
  readonly persistence: PersistenceStatus;
  /** Text of an editor draft discarded by a remote deletion; enables the Copy button. */
  readonly recoverableDraft: string | null;
  readonly onDismiss: () => void;
}

type CopyStatus = "idle" | "copied" | "failed";

function CopyDraftButton({ text }: { readonly text: string }): ReactElement {
  const [status, setStatus] = useState<CopyStatus>("idle");

  // Runs from the click, which provides the user activation the Clipboard API needs.
  // It is missing in insecure contexts and rejects when permission is denied: neither
  // may surface as an unhandled error.
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  };

  return (
    <>
      <button
        type="button"
        className="due-preset-button"
        onClick={() => void handleCopy()}
        aria-label="Copy discarded changes"
      >
        Copy
      </button>
      <output className="storage-banner-copy-status">
        {status === "copied" ? "Copied" : null}
        {status === "failed" ? "Copy failed: clipboard unavailable or permission denied." : null}
      </output>
    </>
  );
}

/**
 * Warning banner for storage problems and for editor drafts discarded by a remote
 * deletion. Temporary: the planned Storage panel (#11) will replace it.
 */
export function StorageBanner({
  message,
  persistence,
  recoverableDraft,
  onDismiss,
}: StorageBannerProps): ReactElement {
  return (
    <div className="storage-banner" role="alert">
      <AlertIcon />
      <span className="storage-banner-text">{message}</span>
      {recoverableDraft !== null ? (
        <CopyDraftButton key={recoverableDraft} text={recoverableDraft} />
      ) : null}
      {persistence === "enabled" ? (
        <button
          type="button"
          className="icon-button icon-button-sm"
          onClick={onDismiss}
          aria-label="Dismiss storage warning"
        >
          <CloseIcon size={16} />
        </button>
      ) : null}
    </div>
  );
}
