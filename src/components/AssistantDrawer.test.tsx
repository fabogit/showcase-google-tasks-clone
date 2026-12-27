import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ChangePlan } from "../ai/changePlan";
import { createKeyStore, type KeyStore } from "../ai/keyStore";
import {
  AgentTransportError,
  type AgentStep,
  type AgentTransport,
  type AgentTransportRequest,
  type AgentTransportResponse,
} from "../ai/transport";
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceSnapshotV2 } from "../domain/types";
import type { BatchableWorkspaceAction } from "../domain/workspaceReducer";
import { DEFAULT_AI_SETTINGS } from "../hooks/useAiSettings";
import { ASSISTANT_OVERLAY_MEDIA_QUERY } from "../utils/breakpoints";
import {
  AssistantDrawer,
  QUICK_ACTIONS,
  type ApplyChangePlanResult,
  type AssistantChatMessage,
} from "./AssistantDrawer";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function createConfiguredKeyStore(apiKey = "AIzaSecretTestKey1234567890"): KeyStore {
  const store = createKeyStore({
    sessionStorage: createMemoryStorage(),
    localStorage: createMemoryStorage(),
  });
  store.saveKey(apiKey, { mode: "session" });
  return store;
}

const baseSnapshot: WorkspaceSnapshotV2 = {
  schemaVersion: WORKSPACE_SCHEMA_VERSION,
  updatedAt: 1_000,
  lists: [
    {
      id: "list-1",
      title: "My Tasks",
      sortMode: "manual",
      createdAt: 100,
      updatedAt: 100,
    },
  ],
  tasks: [
    {
      id: "task-1",
      listId: "list-1",
      parentId: null,
      title: "Draft proposal",
      notes: "",
      dueDate: null,
      isCompleted: false,
      isStarred: false,
      position: 0,
      createdAt: 100,
      updatedAt: 100,
      completedAt: null,
    },
  ],
};

function createSamplePlan(overrides?: Partial<ChangePlan>): ChangePlan {
  return {
    id: "plan-1",
    summary: "Organize tasks",
    baseUpdatedAt: 1_000,
    riskTier: "DESTRUCTIVE",
    createdAt: 1_100,
    items: [
      {
        id: "item-1",
        description: 'Create task "Buy milk" in "My Tasks"',
        riskTier: "SAFE",
        selectedByDefault: true,
        action: {
          type: "ADD_TASK",
          id: "new-task-1",
          listId: "list-1",
          title: "Buy milk",
        },
      },
      {
        id: "item-2",
        description: 'Update task "Draft proposal"',
        riskTier: "MUTATIVE",
        selectedByDefault: true,
        action: {
          type: "UPDATE_TASK",
          taskId: "task-1",
          patch: { notes: "Add timeline" },
        },
      },
      {
        id: "item-3",
        description: 'Delete task "Draft proposal"',
        riskTier: "DESTRUCTIVE",
        selectedByDefault: true,
        action: {
          type: "DELETE_TASK",
          taskId: "task-1",
        },
      },
    ],
    ...overrides,
  };
}

class FakeTransport implements AgentTransport {
  readonly requests: AgentTransportRequest[] = [];
  private cursor = 0;

  constructor(
    private readonly handlers: readonly ((
      request: AgentTransportRequest,
    ) => Promise<AgentTransportResponse>)[],
  ) {}

  async createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse> {
    this.requests.push({ ...request, steps: [...request.steps] });
    const handler = this.handlers[this.cursor];
    if (!handler) {
      throw new Error(`No handler registered for request index ${this.cursor}`);
    }
    this.cursor += 1;
    return handler(request);
  }
}

interface HarnessProps {
  readonly keyStore: KeyStore;
  readonly transport: AgentTransport;
  readonly workspaceSnapshot?: WorkspaceSnapshotV2;
  readonly initialMessages?: readonly AssistantChatMessage[];
  readonly initialHistory?: readonly AgentStep[];
  readonly initialPlan?: ChangePlan | null;
  readonly isSettingsOpen?: boolean;
  readonly applyDisabledReason?: string | null;
  readonly onApplyChangePlan?: (
    actions: readonly BatchableWorkspaceAction[],
    summary: string,
  ) => ApplyChangePlanResult;
  readonly onOpenAiSettings?: () => void;
  readonly onClose?: () => void;
  readonly sessionEpoch?: number;
}

function DrawerHarness({
  keyStore,
  transport,
  workspaceSnapshot = baseSnapshot,
  initialMessages = [],
  initialHistory = [],
  initialPlan = null,
  isSettingsOpen = false,
  applyDisabledReason = null,
  onApplyChangePlan = (actions) => ({ ok: true, appliedCount: actions.length }),
  onOpenAiSettings = () => {},
  onClose = () => {},
  sessionEpoch = 0,
}: HarnessProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [messages, setMessages] = useState<readonly AssistantChatMessage[]>(initialMessages);
  const [history, setHistory] = useState<readonly AgentStep[]>(initialHistory);
  const [stagedPlan, setStagedPlan] = useState<ChangePlan | null>(initialPlan);
  const [keyStoreState, setKeyStoreState] = useState(() => keyStore.getState());

  return (
    <>
      <button ref={triggerRef} type="button">
        Toggle AI Assistant
      </button>
      <AssistantDrawer
        workspaceSnapshot={workspaceSnapshot}
        aiSettings={DEFAULT_AI_SETTINGS}
        keyStore={keyStore}
        keyStoreState={keyStoreState}
        onKeyStoreStateSync={() => setKeyStoreState(keyStore.getState())}
        transport={transport}
        messages={messages}
        onMessagesChange={setMessages}
        history={history}
        onHistoryChange={setHistory}
        stagedPlan={stagedPlan}
        onStagedPlanChange={setStagedPlan}
        onApplyChangePlan={onApplyChangePlan}
        applyDisabledReason={applyDisabledReason}
        onOpenAiSettings={onOpenAiSettings}
        onClose={onClose}
        returnFocusRef={triggerRef}
        isSettingsOpen={isSettingsOpen}
        sessionEpoch={sessionEpoch}
      />
    </>
  );
}

describe("AssistantDrawer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders transparent BYOK onboarding when no API key is configured", async () => {
    const user = userEvent.setup();
    const keyStore = createKeyStore({
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
    });
    const onOpenAiSettings = vi.fn<() => void>();
    const transport = new FakeTransport([]);

    render(
      <DrawerHarness
        keyStore={keyStore}
        transport={transport}
        onOpenAiSettings={onOpenAiSettings}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "AI Assistant" });
    expect(within(dialog).getByText(/aistudio\.google\.com/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/generativelanguage\.googleapis\.com/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/store: false/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/session-only/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Configure API key" }));
    expect(onOpenAiSettings).toHaveBeenCalledTimes(1);
    expect(transport.requests).toHaveLength(0);
  });

  it("renders all 4 quick actions when configured and triggers a turn when clicked", async () => {
    const user = userEvent.setup();
    const transport = new FakeTransport([
      async (req) => {
        req.onTextDelta?.("Here is your summary.");
        return {
          steps: [{ type: "model_text", text: "Here is your summary." }],
          outputText: "Here is your summary.",
          functionCalls: [],
        };
      },
    ]);

    render(<DrawerHarness keyStore={createConfiguredKeyStore()} transport={transport} />);

    for (const action of QUICK_ACTIONS) {
      expect(screen.getByRole("button", { name: action.label })).toBeInTheDocument();
    }

    await user.click(screen.getByRole("button", { name: "Daily summary" }));
    expect(await screen.findByText("Here is your summary.")).toBeInTheDocument();
    expect(transport.requests).toHaveLength(1);
  });

  it("streams text deltas, shows aria-live tool activity, and aborts via Stop", async () => {
    const user = userEvent.setup();
    let capturedSignal: AbortSignal | undefined;
    let releaseSecondRound: (() => void) | null = null;

    const transport = new FakeTransport([
      async (req) => {
        req.onTextDelta?.("Checking your tasks…");
        return {
          steps: [
            {
              type: "function_call",
              id: "call-1",
              name: "list_lists",
              arguments: {},
            },
          ],
          outputText: "Checking your tasks…",
          functionCalls: [{ id: "call-1", name: "list_lists", arguments: {} }],
        };
      },
      (req) => {
        capturedSignal = req.signal;
        req.onTextDelta?.("Partial answer");
        return new Promise<AgentTransportResponse>((resolve, reject) => {
          releaseSecondRound = () =>
            resolve({
              steps: [{ type: "model_text", text: "Done" }],
              outputText: "Done",
              functionCalls: [],
            });
          req.signal?.addEventListener("abort", () => {
            reject(
              new AgentTransportError("ABORTED", "Request was aborted.", { retryable: false }),
            );
          });
        });
      },
    ]);

    render(<DrawerHarness keyStore={createConfiguredKeyStore()} transport={transport} />);

    await user.type(screen.getByLabelText("Ask AI Assistant"), "Inspect lists");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByText(/Partial answer/)).toBeInTheDocument();
    expect(screen.getByText("Inspecting lists…")).toBeInTheDocument();
    const stopButton = screen.getByRole("button", { name: "Stop" });
    await user.click(stopButton);

    await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
    expect(await screen.findByRole("alert")).toHaveTextContent("Request stopped.");
    expect(releaseSecondRound).not.toBeNull();
  });

  it("maps AgentTransportError codes to friendly banners without leaking API keys", async () => {
    const user = userEvent.setup();
    const secretKey = "AIzaVerySecretKey9876543210";
    const cases = [
      {
        error: new AgentTransportError("INVALID_API_KEY", `bad key ${secretKey}`, {
          status: 401,
          retryable: false,
        }),
        expected: /401/,
      },
      {
        error: new AgentTransportError("PERMISSION_DENIED", `denied ${secretKey}`, {
          status: 403,
          retryable: false,
        }),
        expected: /403/,
      },
      {
        error: new AgentTransportError("RATE_LIMITED", "too many", {
          status: 429,
          retryable: true,
        }),
        expected: /429/,
      },
      {
        error: new AgentTransportError("OFFLINE", "offline", { retryable: true }),
        expected: /offline/i,
      },
      {
        error: new AgentTransportError("TIMEOUT", "timeout", { retryable: true }),
        expected: /timed out/i,
      },
      {
        error: new AgentTransportError("SERVER_ERROR", "500", { status: 500, retryable: true }),
        expected: /server error/i,
      },
    ];

    const transport = new FakeTransport(
      cases.map((entry) => async () => {
        throw entry.error;
      }),
    );

    render(<DrawerHarness keyStore={createConfiguredKeyStore(secretKey)} transport={transport} />);

    for (const entry of cases) {
      const composer = screen.getByLabelText("Ask AI Assistant");
      await user.type(composer, "hello");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(entry.expected);
      expect(alert.textContent).not.toContain(secretKey);
    }
  });

  it("resets conversation history and staged plan when New chat is clicked", async () => {
    const user = userEvent.setup();
    const transport = new FakeTransport([]);

    render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={transport}
        initialMessages={[{ id: "m1", role: "user", text: "Previous question" }]}
        initialHistory={[{ type: "user_input", text: "Previous question" }]}
        initialPlan={createSamplePlan()}
      />,
    );

    expect(screen.getByText("Previous question")).toBeInTheDocument();
    expect(screen.getByText("Organize tasks")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New chat" }));

    expect(screen.queryByText("Previous question")).not.toBeInTheDocument();
    expect(screen.queryByText("Organize tasks")).not.toBeInTheDocument();
  });

  it("supports partial checkbox selection, disables Apply when 0 selected, applies atomically, and discards cleanly", async () => {
    const user = userEvent.setup();
    const onApplyChangePlan = vi
      .fn<
        (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
      >()
      .mockImplementation((actions) => ({ ok: true, appliedCount: actions.length }));

    const { unmount } = render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        initialPlan={createSamplePlan()}
        onApplyChangePlan={onApplyChangePlan}
      />,
    );

    const card = screen.getByRole("region", { name: "Proposed changes: Organize tasks" });
    const applyButton = within(card).getByRole("button", { name: "Apply" });
    const item1 = within(card).getByLabelText('Create task "Buy milk" in "My Tasks"');
    const item2 = within(card).getByLabelText('Update task "Draft proposal"');
    const item3 = within(card).getByLabelText('Delete task "Draft proposal"');

    expect(item1).toBeChecked();
    expect(item2).toBeChecked();
    expect(item3).toBeChecked();

    // Uncheck the destructive delete item.
    await user.click(item3);
    expect(within(card).getByText("2 of 3 selected")).toBeInTheDocument();

    // Uncheck remaining items -> Apply must be disabled when 0 selected.
    await user.click(item1);
    await user.click(item2);
    expect(applyButton).toBeDisabled();

    // Re-check only item 1 -> Apply sends only ADD_TASK.
    await user.click(item1);
    expect(applyButton).not.toBeDisabled();
    await user.click(applyButton);

    expect(onApplyChangePlan).toHaveBeenCalledTimes(1);
    expect(onApplyChangePlan).toHaveBeenCalledWith(
      [
        {
          type: "ADD_TASK",
          id: "new-task-1",
          listId: "list-1",
          title: "Buy milk",
        },
      ],
      "Organize tasks",
    );
    expect(screen.getByText(/Applied "Organize tasks" \(1 change\)/i)).toBeInTheDocument();
    unmount();

    // Discard clears the staged plan without invoking onApplyChangePlan.
    const onDiscardApply =
      vi.fn<
        (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
      >();
    render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        initialPlan={createSamplePlan()}
        onApplyChangePlan={onDiscardApply}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(onDiscardApply).not.toHaveBeenCalled();
    expect(screen.getByText("Discarded proposed changes.")).toBeInTheDocument();
  });

  it("shows stale workspace warning and highlights dry-run conflicts while disabling Apply", () => {
    const staleSnapshot: WorkspaceSnapshotV2 = {
      ...baseSnapshot,
      updatedAt: 2_000,
      tasks: [],
    };
    const plan = createSamplePlan({
      baseUpdatedAt: 1_000,
      items: [
        {
          id: "item-ok",
          description: 'Create task "Keep me" in "My Tasks"',
          riskTier: "SAFE",
          selectedByDefault: true,
          action: {
            type: "ADD_TASK",
            id: "new-1",
            listId: "list-1",
            title: "Keep me",
          },
        },
        {
          id: "item-conflict",
          description: 'Update missing task "Draft proposal"',
          riskTier: "MUTATIVE",
          selectedByDefault: true,
          action: {
            type: "UPDATE_TASK",
            taskId: "task-1",
            patch: { title: "Updated" },
          },
        },
      ],
    });

    render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        workspaceSnapshot={staleSnapshot}
        initialPlan={plan}
      />,
    );

    expect(screen.getByText(/Workspace changed since this plan was drafted/i)).toBeInTheDocument();
    const conflictRow = screen
      .getByLabelText('Update missing task "Draft proposal"')
      .closest("li") as HTMLElement;
    expect(conflictRow).toHaveAttribute("data-conflict", "true");
    expect(within(conflictRow).getByText("Conflict")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
  });

  it("closes on Escape returning focus to trigger, and ignores Escape while Settings is open", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<() => void>();

    const { rerender } = render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        isSettingsOpen={true}
        onClose={onClose}
      />,
    );

    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        isSettingsOpen={false}
        onClose={onClose}
      />,
    );

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Toggle AI Assistant" })).toHaveFocus();
  });

  it("keeps staged plan open and shows error banner when onApplyChangePlan returns failure", async () => {
    const user = userEvent.setup();
    const onApplyChangePlan = vi
      .fn<
        (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
      >()
      .mockReturnValue({ ok: false, reason: "Cannot apply changes in read-only storage mode." });

    render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        initialPlan={createSamplePlan()}
        onApplyChangePlan={onApplyChangePlan}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApplyChangePlan).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Cannot apply changes in read-only storage mode.",
    );
    expect(
      screen.getByRole("region", { name: "Proposed changes: Organize tasks" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Applied "Organize tasks"/i)).not.toBeInTheDocument();
  });

  it("disables Apply with a warning banner for no-op plans and applyDisabledReason", () => {
    const noopPlan = createSamplePlan({
      items: [
        {
          id: "noop-1",
          description: 'Set sort mode of list "My Tasks" to "manual"',
          riskTier: "SAFE",
          selectedByDefault: true,
          action: {
            type: "SET_LIST_SORT_MODE",
            listId: "list-1",
            sortMode: "manual",
          },
        },
      ],
    });

    const { rerender } = render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        initialPlan={noopPlan}
      />,
    );

    expect(
      screen.getByText(/Selected changes no longer modify the workspace/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();

    rerender(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={new FakeTransport([])}
        initialPlan={createSamplePlan()}
        applyDisabledReason="Applying changes is disabled in read-only storage mode."
      />,
    );

    expect(
      screen.getByText("Applying changes is disabled in read-only storage mode."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
  });

  it("disables StagedDiffCard controls during an in-flight turn", async () => {
    const user = userEvent.setup();
    let releaseTurn: (() => void) | null = null;
    const transport = new FakeTransport([
      () =>
        new Promise<AgentTransportResponse>((resolve) => {
          releaseTurn = () =>
            resolve({
              steps: [{ type: "model_text", text: "Finished turn." }],
              outputText: "Finished turn.",
              functionCalls: [],
            });
        }),
    ]);

    render(
      <DrawerHarness
        keyStore={createConfiguredKeyStore()}
        transport={transport}
        initialPlan={createSamplePlan()}
      />,
    );

    await user.type(screen.getByLabelText("Ask AI Assistant"), "Hold on");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    const card = screen.getByRole("region", { name: "Proposed changes: Organize tasks" });
    expect(within(card).getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Discard" })).toBeDisabled();
    expect(within(card).getByLabelText('Create task "Buy milk" in "My Tasks"')).toBeDisabled();

    const release = releaseTurn as (() => void) | null;
    if (!release) {
      throw new Error("Expected turn handler to capture release callback");
    }
    release();

    expect(await screen.findByText("Finished turn.")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Apply" })).not.toBeDisabled();
    expect(within(card).getByRole("button", { name: "Discard" })).not.toBeDisabled();
  });

  it("shows a visible system notice when hitMaxToolRounds is true with empty output", async () => {
    const user = userEvent.setup();
    const transport = new FakeTransport([
      async () => ({
        steps: [{ type: "function_call", id: "c1", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c1", name: "list_lists", arguments: {} }],
      }),
      async () => ({
        steps: [{ type: "function_call", id: "c2", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c2", name: "list_lists", arguments: {} }],
      }),
      async () => ({
        steps: [{ type: "function_call", id: "c3", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c3", name: "list_lists", arguments: {} }],
      }),
      async () => ({
        steps: [{ type: "function_call", id: "c4", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c4", name: "list_lists", arguments: {} }],
      }),
      async () => ({
        steps: [{ type: "function_call", id: "c5", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c5", name: "list_lists", arguments: {} }],
      }),
      async () => ({
        steps: [{ type: "function_call", id: "c6", name: "list_lists", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c6", name: "list_lists", arguments: {} }],
      }),
    ]);

    render(<DrawerHarness keyStore={createConfiguredKeyStore()} transport={transport} />);

    await user.type(screen.getByLabelText("Ask AI Assistant"), "Keep looping");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(
      await within(screen.getByRole("log", { name: "Conversation" })).findByText(
        /Stopped after reaching the tool-call limit for this turn/i,
      ),
    ).toBeInTheDocument();
    expect(
      document.querySelector('#assistant-drawer .sr-only[aria-live="polite"]'),
    ).toHaveTextContent(/Stopped after reaching the tool-call limit for this turn/i);
  });

  it("renders overlay scrim at or below 68.75rem (1100px), sets aria-modal='true', traps focus, and restores focus on scrim dismiss", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn<(query: string) => MediaQueryList>((query: string) => ({
        matches: query === ASSISTANT_OVERLAY_MEDIA_QUERY,
        media: query,
        onchange: null,
        addListener: vi.fn<(listener: (ev: MediaQueryListEvent) => void) => void>(),
        removeListener: vi.fn<(listener: (ev: MediaQueryListEvent) => void) => void>(),
        addEventListener: vi.fn<MediaQueryList["addEventListener"]>(),
        removeEventListener: vi.fn<MediaQueryList["removeEventListener"]>(),
        dispatchEvent: vi.fn<MediaQueryList["dispatchEvent"]>(() => false),
      })),
    });

    try {
      const onClose = vi.fn<() => void>();
      render(
        <DrawerHarness
          keyStore={createConfiguredKeyStore()}
          transport={new FakeTransport([])}
          onClose={onClose}
        />,
      );

      const dialog = screen.getByRole("dialog", { name: "AI Assistant" });
      expect(dialog).toHaveAttribute("id", "assistant-drawer");
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(screen.getByRole("group", { name: "Quick actions" })).toBeInTheDocument();
      expect(screen.getByRole("log", { name: "Conversation" })).toBeInTheDocument();

      const scrim = document.querySelector(".assistant-scrim");
      expect(scrim).toHaveAttribute("aria-hidden", "true");
      expect(scrim?.tagName).toBe("DIV");

      // Tab wraps inside the overlay drawer.
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          "button:not(:disabled), textarea:not(:disabled), a[href]",
        ),
      );
      focusables[focusables.length - 1].focus();
      const tabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(tabEvent);
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(focusables[0]).toHaveFocus();

      if (!scrim) {
        throw new Error("Missing .assistant-scrim");
      }
      await user.click(scrim);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Toggle AI Assistant" })).toHaveFocus();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("aborts in-flight turn and discards late results when sessionEpoch advances", async () => {
    const user = userEvent.setup();
    let capturedSignal: AbortSignal | undefined;
    let resolveLate: ((value: AgentTransportResponse) => void) | null = null;
    const transport = new FakeTransport([
      async (req) => {
        capturedSignal = req.signal;
        return new Promise<AgentTransportResponse>((resolve) => {
          resolveLate = resolve;
        });
      },
    ]);

    const keyStore = createConfiguredKeyStore();
    const { rerender } = render(
      <DrawerHarness keyStore={keyStore} transport={transport} sessionEpoch={0} />,
    );

    await user.type(screen.getByLabelText("Ask AI Assistant"), "Secret query");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(capturedSignal?.aborted).toBe(false);

    rerender(<DrawerHarness keyStore={keyStore} transport={transport} sessionEpoch={1} />);
    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();

    const finishLate = resolveLate as ((value: AgentTransportResponse) => void) | null;
    finishLate?.({
      steps: [{ type: "model_text", text: "Leaked pre-reset response" }],
      outputText: "Leaked pre-reset response",
      functionCalls: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Leaked pre-reset response")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores same-tick double-submit on quick action chips", async () => {
    let callCount = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<(value: AgentTransportResponse) => void> = [];
    const transport = new FakeTransport([
      async (req) => {
        callCount += 1;
        if (req.signal) {
          signals.push(req.signal);
        }
        return new Promise<AgentTransportResponse>((resolve) => {
          resolvers.push(resolve);
        });
      },
    ]);

    render(<DrawerHarness keyStore={createConfiguredKeyStore()} transport={transport} />);

    const chip = screen.getByRole("button", { name: QUICK_ACTIONS[3].label });
    chip.click();
    chip.click();

    await waitFor(() => expect(callCount).toBe(1));
    expect(signals).toHaveLength(1);
    expect(screen.getAllByText(QUICK_ACTIONS[3].prompt)).toHaveLength(1);

    resolvers[0]?.({
      steps: [{ type: "model_text", text: "Single reply" }],
      outputText: "Single reply",
      functionCalls: [],
    });
    expect(await screen.findByText("Single reply")).toBeInTheDocument();
  });

  it("batches streaming deltas per animation frame and preserves manual scroll position when not pinned", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let resolveTurn: ((value: AgentTransportResponse) => void) | null = null;
    let emitDelta: ((delta: string) => void) | null = null;
    const transport = new FakeTransport([
      async (req) => {
        emitDelta = req.onTextDelta ?? null;
        return new Promise<AgentTransportResponse>((resolve) => {
          resolveTurn = resolve;
        });
      },
    ]);

    const scrollIntoViewMock = vi.fn<Element["scrollIntoView"]>();
    const originalDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    });

    try {
      const user = userEvent.setup();
      render(<DrawerHarness keyStore={createConfiguredKeyStore()} transport={transport} />);

      await user.type(screen.getByLabelText("Ask AI Assistant"), "Stream test");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(emitDelta).not.toBeNull());

      scrollIntoViewMock.mockClear();
      const feed = screen.getByLabelText("Conversation");
      Object.defineProperty(feed, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(feed, "clientHeight", { value: 200, configurable: true });
      Object.defineProperty(feed, "scrollTop", { value: 100, writable: true, configurable: true });
      feed.dispatchEvent(new Event("scroll"));

      const pushDelta = emitDelta as ((delta: string) => void) | null;
      pushDelta?.("Hello ");
      pushDelta?.("world");
      // Multiple deltas in the same frame coalesce into a single rAF callback.
      expect(rafQueue).toHaveLength(1);
      expect(screen.queryByText("Hello world")).not.toBeInTheDocument();

      const cb = rafQueue.shift();
      cb?.(0);
      expect(await screen.findByText("Hello world")).toBeInTheDocument();
      // User scrolled up (700px from bottom > 80px threshold): auto-scroll must NOT yank.
      expect(scrollIntoViewMock).not.toHaveBeenCalled();

      const finish = resolveTurn as ((value: AgentTransportResponse) => void) | null;
      finish?.({
        steps: [{ type: "model_text", text: "Hello world!" }],
        outputText: "Hello world!",
        functionCalls: [],
      });
      expect(await screen.findByText("Hello world!")).toBeInTheDocument();
      const liveRegion = document.querySelector('#assistant-drawer .sr-only[aria-live="polite"]');
      expect(liveRegion).toHaveTextContent("Assistant replied.");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(Element.prototype, "scrollIntoView", originalDescriptor);
      } else {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      }
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("skips Escape close while a keyboard task drag is active", () => {
    const onClose = vi.fn<() => void>();
    const isDraggingTaskRef = { current: true };
    render(
      <AssistantDrawer
        workspaceSnapshot={baseSnapshot}
        aiSettings={DEFAULT_AI_SETTINGS}
        keyStore={createConfiguredKeyStore()}
        keyStoreState={{ mode: "session", hasKey: true, ttl: "7d", expiresAt: null }}
        onKeyStoreStateSync={vi.fn<() => void>()}
        transport={new FakeTransport([])}
        messages={[]}
        onMessagesChange={vi.fn<
          (
            value:
              | readonly AssistantChatMessage[]
              | ((prev: readonly AssistantChatMessage[]) => readonly AssistantChatMessage[]),
          ) => void
        >()}
        history={[]}
        onHistoryChange={vi.fn<(history: readonly AgentStep[]) => void>()}
        stagedPlan={null}
        onStagedPlanChange={vi.fn<(plan: ChangePlan | null) => void>()}
        onApplyChangePlan={vi.fn<
          (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
        >(() => ({ ok: true, appliedCount: 1 }))}
        onOpenAiSettings={vi.fn<() => void>()}
        onClose={onClose}
        isDraggingTaskRef={isDraggingTaskRef}
      />,
    );

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();

    isDraggingTaskRef.current = false;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("restores focus to composer after discarding a staged plan", async () => {
    const user = userEvent.setup();
    const onStagedPlanChange = vi.fn<(plan: ChangePlan | null) => void>();
    const plan: ChangePlan = {
      id: "plan-discard",
      summary: "Add follow-up",
      riskTier: "SAFE",
      createdAt: 1_000,
      baseUpdatedAt: baseSnapshot.updatedAt,
      items: [
        {
          id: "item-1",
          description: 'Add task "Follow up"',
          riskTier: "SAFE",
          selectedByDefault: true,
          action: {
            type: "ADD_TASK",
            id: "new-task-1",
            listId: "list-1",
            title: "Follow up",
          },
        },
      ],
    };

    render(
      <AssistantDrawer
        workspaceSnapshot={baseSnapshot}
        aiSettings={DEFAULT_AI_SETTINGS}
        keyStore={createConfiguredKeyStore()}
        keyStoreState={{ mode: "session", hasKey: true, ttl: "7d", expiresAt: null }}
        onKeyStoreStateSync={vi.fn<() => void>()}
        transport={new FakeTransport([])}
        messages={[]}
        onMessagesChange={vi.fn<
          (
            value:
              | readonly AssistantChatMessage[]
              | ((prev: readonly AssistantChatMessage[]) => readonly AssistantChatMessage[]),
          ) => void
        >()}
        history={[]}
        onHistoryChange={vi.fn<(history: readonly AgentStep[]) => void>()}
        stagedPlan={plan}
        onStagedPlanChange={onStagedPlanChange}
        onApplyChangePlan={vi.fn<
          (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
        >(() => ({ ok: true, appliedCount: 1 }))}
        onOpenAiSettings={vi.fn<() => void>()}
        onClose={vi.fn<() => void>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(onStagedPlanChange).toHaveBeenCalledWith(null);
    expect(screen.getByLabelText("Ask AI Assistant")).toHaveFocus();
  });

  it("ignores Escape immediately after isSettingsOpen flips to true", () => {
    const onClose = vi.fn<() => void>();
    let defaultPrevented: boolean | null = null;

    function CommitEscapeProbe({ active }: { readonly active: boolean }) {
      useLayoutEffect(() => {
        if (!active) {
          return;
        }
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        });
        document.dispatchEvent(event);
        defaultPrevented = event.defaultPrevented;
      }, [active]);
      return null;
    }

    const commonProps = {
      workspaceSnapshot: baseSnapshot,
      aiSettings: DEFAULT_AI_SETTINGS,
      keyStore: createConfiguredKeyStore(),
      keyStoreState: {
        mode: "session" as const,
        hasKey: true,
        ttl: "7d" as const,
        expiresAt: null,
      },
      onKeyStoreStateSync: vi.fn<() => void>(),
      transport: new FakeTransport([]),
      messages: [] as readonly AssistantChatMessage[],
      onMessagesChange:
        vi.fn<
          (
            value:
              | readonly AssistantChatMessage[]
              | ((prev: readonly AssistantChatMessage[]) => readonly AssistantChatMessage[]),
          ) => void
        >(),
      history: [] as readonly AgentStep[],
      onHistoryChange: vi.fn<(history: readonly AgentStep[]) => void>(),
      stagedPlan: null,
      onStagedPlanChange: vi.fn<(plan: ChangePlan | null) => void>(),
      onApplyChangePlan: vi.fn<
        (actions: readonly BatchableWorkspaceAction[], summary: string) => ApplyChangePlanResult
      >(() => ({ ok: true, appliedCount: 1 })),
      onOpenAiSettings: vi.fn<() => void>(),
      onClose,
    };

    const { rerender } = render(
      <>
        <AssistantDrawer {...commonProps} isSettingsOpen={false} />
        <CommitEscapeProbe active={false} />
      </>,
    );
    // Sibling useLayoutEffect runs in the commit phase immediately after AssistantDrawer's
    // useLayoutEffect and strictly before any passive useEffect flushes.
    rerender(
      <>
        <AssistantDrawer {...commonProps} isSettingsOpen={true} />
        <CommitEscapeProbe active={true} />
      </>,
    );

    expect(defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});
