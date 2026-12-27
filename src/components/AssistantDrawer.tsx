import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  runAgentTurn,
  type RunAgentTurnRequest,
  type RunAgentTurnResult,
  type ToolActivityEvent,
} from "../ai/agentEngine";
import type { ChangePlan } from "../ai/changePlan";
import { createGeminiTransport } from "../ai/geminiTransport";
import type { KeyStore, KeyStoreState } from "../ai/keyStore";
import {
  AgentTransportError,
  GEMINI_MODEL_CONFIGS,
  redactApiKeys,
  type AgentStep,
  type AgentTransport,
} from "../ai/transport";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { BatchableWorkspaceAction } from "../domain/workspaceReducer";
import type { AiSettings } from "../hooks/useAiSettings";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { ASSISTANT_OVERLAY_MEDIA_QUERY } from "../utils/breakpoints";
import { trapFocusTabKey } from "../utils/focusTrap";
import { createId } from "../utils/id";
import { pluralize } from "../utils/pluralize";
import { CloseIcon, RefreshIcon, SendIcon, SettingsIcon, SparklesIcon, StopIcon } from "./Icons";
import { StagedDiffCard } from "./StagedDiffCard";

const FEED_PIN_THRESHOLD_PX = 80;

export interface AssistantChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
}

export interface QuickActionItem {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export const QUICK_ACTIONS: readonly QuickActionItem[] = [
  {
    id: "brain-dump",
    label: "Brain-dump to tasks",
    prompt:
      "Turn my upcoming brain-dump into structured tasks and propose them in a change plan. Ask me for the notes if I haven't shared them yet.",
  },
  {
    id: "break-down",
    label: "Break down a task",
    prompt:
      "Inspect my active tasks and suggest breaking a complex task down into concrete 1-level subtasks using propose_workspace_changes.",
  },
  {
    id: "reschedule-overdue",
    label: "Reschedule overdue",
    prompt:
      "Check my overdue tasks and propose updated due dates starting today using propose_workspace_changes.",
  },
  {
    id: "daily-summary",
    label: "Daily summary",
    prompt:
      "Give me a concise daily summary of my overdue, due-today, upcoming, and starred tasks.",
  },
];

export type ApplyChangePlanResult =
  | { readonly ok: true; readonly appliedCount: number }
  | { readonly ok: false; readonly reason: string };

export interface AssistantDrawerProps {
  readonly workspaceSnapshot: WorkspaceSnapshotV2;
  readonly aiSettings: AiSettings;
  readonly keyStore: KeyStore;
  readonly keyStoreState: KeyStoreState;
  readonly onKeyStoreStateSync: () => void;
  readonly transport?: AgentTransport;
  readonly messages: readonly AssistantChatMessage[];
  readonly onMessagesChange: Dispatch<SetStateAction<readonly AssistantChatMessage[]>>;
  readonly history: readonly AgentStep[];
  readonly onHistoryChange: (history: readonly AgentStep[]) => void;
  readonly stagedPlan: ChangePlan | null;
  readonly onStagedPlanChange: (plan: ChangePlan | null) => void;
  readonly onApplyChangePlan: (
    actions: readonly BatchableWorkspaceAction[],
    summary: string,
  ) => ApplyChangePlanResult;
  readonly applyDisabledReason?: string | null;
  readonly onOpenAiSettings: () => void;
  readonly onClose: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  /** Populated with the best in-drawer element so closing SettingsModal restores focus inside the drawer. */
  readonly settingsReturnFocusRef?: RefObject<HTMLElement | null>;
  /** When true, the parent restores focus after React removes `inert` from background regions. */
  readonly deferFocusReturn?: boolean;
  /** Read synchronously on Escape so an active keyboard task drag is cancelled before closing the drawer. */
  readonly isDraggingTaskRef?: RefObject<boolean>;
  readonly isSettingsOpen?: boolean;
  readonly sessionEpoch?: number;
}

function formatToolActivityLabel(event: ToolActivityEvent): string {
  const statusSuffix = event.status === "error" ? " (retry needed)" : "";
  switch (event.toolName) {
    case "list_lists":
      return `Inspecting lists…${statusSuffix}`;
    case "get_tasks":
      return `Reading tasks…${statusSuffix}`;
    case "search_tasks":
      return `Searching tasks…${statusSuffix}`;
    case "get_overdue_and_upcoming":
      return `Checking overdue and upcoming tasks…${statusSuffix}`;
    case "propose_workspace_changes":
      return `Drafting proposed changes…${statusSuffix}`;
    default:
      return `Running ${event.toolName}…${statusSuffix}`;
  }
}

export function formatAgentErrorMessage(error: unknown, apiKey?: string): string {
  if (error instanceof AgentTransportError) {
    switch (error.code) {
      case "INVALID_API_KEY":
        return "API key was rejected (401). Check your Gemini API key in Settings.";
      case "PERMISSION_DENIED":
        return "Access was denied (403). Verify that your Gemini API key has access to the selected model.";
      case "RATE_LIMITED":
        return "Rate limit reached (429). Wait a moment and try again.";
      case "OFFLINE":
        return "You appear to be offline. Reconnect to the internet and try again.";
      case "TIMEOUT":
        return "The request timed out. Please try again.";
      case "ABORTED":
        return "Request stopped.";
      case "SERVER_ERROR":
        return "The Gemini service returned a server error. Please try again shortly.";
      case "BAD_REQUEST":
        return "The request could not be processed. Try rephrasing your prompt.";
      case "INVALID_RESPONSE":
        return "Received an unexpected response from Gemini. Please try again.";
      case "NETWORK_ERROR":
        return "A network error occurred while contacting Gemini. Check your connection and try again.";
    }
  }

  const rawMessage = error instanceof Error ? error.message : "An unexpected error occurred.";
  return redactApiKeys(rawMessage, apiKey);
}

type TurnExecutionOutcome =
  | { readonly ok: true; readonly result: RunAgentTurnResult }
  | { readonly ok: false; readonly error: unknown };

async function executeAgentTurnSafely(request: RunAgentTurnRequest): Promise<TurnExecutionOutcome> {
  try {
    const result = await runAgentTurn(request);
    return { ok: true, result };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

function clearPendingStreamRefs(
  streamRafRef: RefObject<number | null>,
  streamTextRef: RefObject<string>,
  pendingStreamDeltaRef: RefObject<string>,
): void {
  if (streamRafRef.current !== null) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(streamRafRef.current);
    }
    streamRafRef.current = null;
  }
  streamTextRef.current = "";
  pendingStreamDeltaRef.current = "";
}

/**
 * Lazy-loaded AI Assistant drawer providing transparent BYOK onboarding,
 * streaming Two-Phase Gemini conversations, live tool activity indicators,
 * abort control, and interactive `StagedDiffCard` review before mutation.
 */
export function AssistantDrawer({
  workspaceSnapshot,
  aiSettings,
  keyStore,
  keyStoreState,
  onKeyStoreStateSync,
  transport,
  messages,
  onMessagesChange,
  history,
  onHistoryChange,
  stagedPlan,
  onStagedPlanChange,
  onApplyChangePlan,
  applyDisabledReason = null,
  onOpenAiSettings,
  onClose,
  returnFocusRef,
  settingsReturnFocusRef,
  deferFocusReturn = false,
  isDraggingTaskRef,
  isSettingsOpen = false,
  sessionEpoch = 0,
}: AssistantDrawerProps): ReactElement {
  const isOverlay = useMediaQuery(ASSISTANT_OVERLAY_MEDIA_QUERY);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const configureButtonRef = useRef<HTMLButtonElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const isFeedPinnedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const didInitialFocusRef = useRef(false);
  const prevSessionRef = useRef({ sessionEpoch, keyStore, hasKey: keyStoreState.hasKey });
  const streamTextRef = useRef("");
  const pendingStreamDeltaRef = useRef("");
  const streamRafRef = useRef<number | null>(null);
  const keyDownStateRef = useRef({
    isSettingsOpen,
    isOverlay,
    isDraggingTaskRef,
    onClose,
    returnFocusRef,
    deferFocusReturn,
  });

  const [inputValue, setInputValue] = useState("");
  const [isRunning, setIsRunning] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const defaultTransport = useMemo(() => createGeminiTransport(), []);
  const activeTransport = transport ?? defaultTransport;
  const modelConfig = GEMINI_MODEL_CONFIGS[aiSettings.model];

  const cancelStreamFlush = () => {
    if (streamRafRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(streamRafRef.current);
      }
      streamRafRef.current = null;
    }
  };

  const resetStreamBuffer = () => {
    clearPendingStreamRefs(streamRafRef, streamTextRef, pendingStreamDeltaRef);
    setStreamingText("");
  };

  const flushPendingStreamDelta = () => {
    cancelStreamFlush();
    if (pendingStreamDeltaRef.current.length === 0) {
      return;
    }
    streamTextRef.current += pendingStreamDeltaRef.current;
    pendingStreamDeltaRef.current = "";
    setStreamingText(streamTextRef.current);
  };

  const scheduleStreamDelta = (delta: string) => {
    pendingStreamDeltaRef.current += delta;
    if (typeof requestAnimationFrame !== "function") {
      flushPendingStreamDelta();
      return;
    }
    if (streamRafRef.current !== null) {
      return;
    }
    streamRafRef.current = requestAnimationFrame(() => {
      streamRafRef.current = null;
      if (!mountedRef.current) {
        return;
      }
      flushPendingStreamDelta();
    });
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      clearPendingStreamRefs(streamRafRef, streamTextRef, pendingStreamDeltaRef);
    };
  }, []);

  useEffect(() => {
    const prev = prevSessionRef.current;
    const epochChanged = prev.sessionEpoch !== sessionEpoch;
    const storeChanged = prev.keyStore !== keyStore;
    const keyLost = prev.hasKey && !keyStoreState.hasKey;
    prevSessionRef.current = { sessionEpoch, keyStore, hasKey: keyStoreState.hasKey };

    if (epochChanged || storeChanged || keyLost || !keyStoreState.hasKey) {
      requestIdRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      if (epochChanged || storeChanged || keyLost) {
        clearPendingStreamRefs(streamRafRef, streamTextRef, pendingStreamDeltaRef);
        setIsRunning(false);
        setStreamingText("");
        setToolActivity(null);
        setErrorBanner(null);
        setLiveAnnouncement("");
      }
    }
  }, [sessionEpoch, keyStoreState.hasKey, keyStore]);

  useLayoutEffect(() => {
    if (!settingsReturnFocusRef) {
      return;
    }
    settingsReturnFocusRef.current = keyStoreState.hasKey
      ? composerRef.current
      : configureButtonRef.current;
    return () => {
      settingsReturnFocusRef.current = null;
    };
  }, [keyStoreState.hasKey, settingsReturnFocusRef]);

  useEffect(() => {
    if (didInitialFocusRef.current || isSettingsOpen) {
      return;
    }
    didInitialFocusRef.current = true;
    if (keyStoreState.hasKey) {
      composerRef.current?.focus();
    } else {
      configureButtonRef.current?.focus();
    }
  }, [isSettingsOpen, keyStoreState.hasKey]);

  useLayoutEffect(() => {
    keyDownStateRef.current = {
      isSettingsOpen,
      isOverlay,
      isDraggingTaskRef,
      onClose,
      returnFocusRef,
      deferFocusReturn,
    };
  }, [deferFocusReturn, isDraggingTaskRef, isOverlay, isSettingsOpen, onClose, returnFocusRef]);

  useLayoutEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const {
        isSettingsOpen: isSettingsDialogOpen,
        isOverlay: isOverlayMode,
        isDraggingTaskRef: activeDragRef,
        onClose: handleClose,
        returnFocusRef: targetReturnFocusRef,
        deferFocusReturn: shouldDeferFocusReturn,
      } = keyDownStateRef.current;
      if (isSettingsDialogOpen) {
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) {
        if (activeDragRef?.current) {
          return;
        }
        event.preventDefault();
        handleClose();
        if (!shouldDeferFocusReturn) {
          targetReturnFocusRef?.current?.focus();
        }
        return;
      }

      if (isOverlayMode && event.key === "Tab" && dialogRef.current) {
        trapFocusTabKey(event, dialogRef.current);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    if (isFeedPinnedRef.current) {
      feedEndRef.current?.scrollIntoView?.({ block: "end" });
    }
  }, [messages.length, streamingText, stagedPlan]);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) {
      return;
    }
    isFeedPinnedRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= FEED_PIN_THRESHOLD_PX;
  };

  const closeAndReturnFocus = () => {
    onClose();
    if (!deferFocusReturn) {
      returnFocusRef?.current?.focus();
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
  };

  const handleNewChat = () => {
    requestIdRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    resetStreamBuffer();
    isFeedPinnedRef.current = true;
    setIsRunning(false);
    setToolActivity(null);
    setErrorBanner(null);
    setInputValue("");
    onMessagesChange([]);
    onHistoryChange([]);
    onStagedPlanChange(null);
    composerRef.current?.focus();
  };

  const submitPrompt = async (rawPrompt: string) => {
    const prompt = rawPrompt.trim();
    if (prompt.length === 0 || isRunning || abortControllerRef.current !== null) {
      return;
    }

    const apiKey = keyStore.getKey();
    if (apiKey === null) {
      onKeyStoreStateSync();
      return;
    }

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const userMessage: AssistantChatMessage = {
      id: createId(),
      role: "user",
      text: prompt,
    };
    isFeedPinnedRef.current = true;
    resetStreamBuffer();
    onMessagesChange((prev) => [...prev, userMessage]);
    setInputValue("");
    setErrorBanner(null);
    setToolActivity(null);
    setIsRunning(true);

    const outcome = await executeAgentTurnSafely({
      transport: activeTransport,
      apiKey,
      model: aiSettings.model,
      snapshot: workspaceSnapshot,
      userMessage: prompt,
      history,
      maxHistoryTurns: aiSettings.maxHistoryTurns,
      signal: controller.signal,
      onTextDelta: (delta) => {
        if (!mountedRef.current || requestIdRef.current !== requestId) {
          return;
        }
        scheduleStreamDelta(delta);
      },
      onToolActivity: (event) => {
        if (!mountedRef.current || requestIdRef.current !== requestId) {
          return;
        }
        setToolActivity(formatToolActivityLabel(event));
      },
    });

    if (!mountedRef.current || requestIdRef.current !== requestId) {
      return;
    }

    abortControllerRef.current = null;
    resetStreamBuffer();
    setIsRunning(false);
    setToolActivity(null);

    if (!outcome.ok) {
      setErrorBanner(formatAgentErrorMessage(outcome.error, apiKey));
      return;
    }

    onHistoryChange(outcome.result.history);

    if (outcome.result.proposedPlan !== null) {
      onStagedPlanChange(outcome.result.proposedPlan);
    }

    const assistantText =
      outcome.result.outputText.trim().length > 0
        ? outcome.result.outputText
        : outcome.result.proposedPlan !== null
          ? `I drafted a proposed change plan: "${outcome.result.proposedPlan.summary}". Review and confirm below before anything is changed.`
          : "";

    if (assistantText.length > 0) {
      const assistantMessage: AssistantChatMessage = {
        id: createId(),
        role: "assistant",
        text: assistantText,
      };
      onMessagesChange((prev) => [...prev, assistantMessage]);
      setLiveAnnouncement(
        outcome.result.proposedPlan !== null
          ? "Assistant replied and proposed a change plan for review."
          : "Assistant replied.",
      );
    } else if (outcome.result.proposedPlan !== null) {
      setLiveAnnouncement("Proposed change plan ready for review.");
    } else {
      const fallbackText = outcome.result.hitMaxToolRounds
        ? "Stopped after reaching the tool-call limit for this turn. Try a narrower request or ask me to continue."
        : "No response was returned for this turn. Please try again.";
      const fallbackNotice: AssistantChatMessage = {
        id: createId(),
        role: "system",
        text: fallbackText,
      };
      onMessagesChange((prev) => [...prev, fallbackNotice]);
      setLiveAnnouncement(fallbackText);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitPrompt(inputValue);
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitPrompt(inputValue);
    }
  };

  const handleApplyPlan = (
    selectedActions: readonly BatchableWorkspaceAction[],
    summary: string,
  ) => {
    if (isRunning) {
      return;
    }
    const result = onApplyChangePlan(selectedActions, summary);
    if (!result.ok) {
      setErrorBanner(result.reason);
      return;
    }
    setErrorBanner(null);
    onStagedPlanChange(null);
    const count = result.appliedCount;
    const notice: AssistantChatMessage = {
      id: createId(),
      role: "system",
      text: `Applied "${summary}" (${count} ${pluralize(count, "change")}). Use Undo to revert.`,
    };
    onMessagesChange((prev) => [...prev, notice]);
    composerRef.current?.focus();
  };

  const handleDiscardPlan = () => {
    if (isRunning) {
      return;
    }
    onStagedPlanChange(null);
    const notice: AssistantChatMessage = {
      id: createId(),
      role: "system",
      text: "Discarded proposed changes.",
    };
    onMessagesChange((prev) => [...prev, notice]);
    composerRef.current?.focus();
  };

  return (
    <>
      {isOverlay ? (
        <div
          className="assistant-scrim"
          role="presentation"
          aria-hidden="true"
          onClick={closeAndReturnFocus}
        />
      ) : null}

      <dialog
        ref={dialogRef}
        id="assistant-drawer"
        open
        className="assistant-drawer"
        aria-label="AI Assistant"
        aria-modal={isOverlay ? "true" : undefined}
        tabIndex={-1}
      >
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {liveAnnouncement}
        </div>
        <div className="assistant-header">
          <div className="assistant-header-title">
            <SparklesIcon size={18} className="assistant-header-icon" />
            <h2>AI Assistant</h2>
            {keyStoreState.hasKey ? (
              <span className="assistant-model-badge">{modelConfig.label}</span>
            ) : null}
          </div>
          <div className="assistant-header-actions">
            {keyStoreState.hasKey ? (
              <button
                type="button"
                className="icon-button icon-button-sm"
                onClick={handleNewChat}
                aria-label="New chat"
                title="New chat"
              >
                <RefreshIcon size={16} />
              </button>
            ) : null}
            <button
              type="button"
              className="icon-button icon-button-sm"
              onClick={onOpenAiSettings}
              aria-label="Open AI Assistant settings"
              title="AI Assistant settings"
            >
              <SettingsIcon size={17} />
            </button>
            <button
              type="button"
              className="icon-button icon-button-sm"
              onClick={closeAndReturnFocus}
              aria-label="Close AI Assistant"
              title="Close AI Assistant (Esc)"
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </div>

        {!keyStoreState.hasKey ? (
          <div className="assistant-onboarding">
            <SparklesIcon size={28} className="assistant-onboarding-icon" />
            <h3>Connect your Gemini API key</h3>
            <p>
              This assistant uses Bring Your Own Key (BYOK) with no proxy server and no fake mock
              responses. Create a free-tier Gemini API key at{" "}
              <a href="https://aistudio.google.com" target="_blank" rel="noreferrer">
                aistudio.google.com
              </a>
              .
            </p>
            <ul className="assistant-onboarding-list">
              <li>
                Requests go directly from your browser to{" "}
                <code>generativelanguage.googleapis.com</code>.
              </li>
              <li>
                All turns run statelessly with <code>store: false</code> (no server-side
                conversation retention).
              </li>
              <li>
                Keys default to <strong>session-only</strong> storage and are cleared when the tab
                closes.
              </li>
              <li>Every proposed workspace edit requires your review and confirmation.</li>
            </ul>
            <button
              ref={configureButtonRef}
              type="button"
              className="btn-primary"
              onClick={onOpenAiSettings}
            >
              Configure API key
            </button>
          </div>
        ) : (
          <div className="assistant-body">
            <fieldset className="assistant-quick-actions" aria-label="Quick actions">
              {QUICK_ACTIONS.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  className="assistant-quick-chip"
                  disabled={isRunning}
                  onClick={() => void submitPrompt(action.prompt)}
                >
                  {action.label}
                </button>
              ))}
            </fieldset>

            <div
              ref={feedRef}
              className="assistant-feed"
              role="log"
              aria-label="Conversation"
              onScroll={handleFeedScroll}
            >
              {messages.length === 0 && !isRunning && stagedPlan === null && !errorBanner ? (
                <p className="assistant-empty">
                  Ask the assistant to summarize your tasks, brainstorm next steps, or propose
                  workspace edits for review.
                </p>
              ) : null}

              {messages.map((message) => (
                <div
                  key={message.id}
                  className={`assistant-message assistant-message--${message.role}`}
                >
                  <span className="assistant-message-role">
                    {message.role === "user"
                      ? "You"
                      : message.role === "assistant"
                        ? "Assistant"
                        : "Notice"}
                  </span>
                  <p className="assistant-message-text">{message.text}</p>
                </div>
              ))}

              {streamingText.length > 0 ? (
                <div className="assistant-message assistant-message--assistant assistant-message--streaming">
                  <span className="assistant-message-role">Assistant</span>
                  <p className="assistant-message-text">{streamingText}</p>
                </div>
              ) : null}

              {toolActivity !== null ? (
                <div className="assistant-tool-status" aria-live="polite">
                  {toolActivity}
                </div>
              ) : isRunning && streamingText.length === 0 ? (
                <div className="assistant-tool-status" aria-live="polite">
                  Thinking…
                </div>
              ) : null}

              {errorBanner !== null ? (
                <div className="assistant-error-banner" role="alert">
                  {errorBanner}
                </div>
              ) : null}

              {stagedPlan !== null ? (
                <StagedDiffCard
                  key={stagedPlan.id}
                  plan={stagedPlan}
                  workspaceSnapshot={workspaceSnapshot}
                  isApplying={isRunning}
                  disabledReason={applyDisabledReason}
                  onApply={handleApplyPlan}
                  onDiscard={handleDiscardPlan}
                />
              ) : null}

              <div ref={feedEndRef} />
            </div>

            <form className="assistant-composer" onSubmit={handleSubmit}>
              <textarea
                ref={composerRef}
                name="assistantPrompt"
                autoComplete="off"
                className="assistant-composer-input"
                rows={2}
                value={inputValue}
                disabled={isRunning}
                placeholder="Ask about your tasks or propose changes…"
                aria-label="Ask AI Assistant"
                onChange={(event) => setInputValue(event.target.value)}
                onKeyDown={handleComposerKeyDown}
              />
              <div className="assistant-composer-actions">
                {isRunning ? (
                  <button
                    type="button"
                    className="btn-secondary assistant-stop-button"
                    onClick={handleStop}
                  >
                    <StopIcon size={14} />
                    <span>Stop</span>
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="btn-primary assistant-send-button"
                    disabled={inputValue.trim().length === 0}
                    aria-label="Send message"
                  >
                    <SendIcon size={16} />
                    <span>Send</span>
                  </button>
                )}
              </div>
            </form>
          </div>
        )}
      </dialog>
    </>
  );
}

export default AssistantDrawer;
