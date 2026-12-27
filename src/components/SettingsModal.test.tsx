import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createKeyStore, type KeyStore } from "../ai/keyStore";
import { MAX_IMPORT_BYTES, exportWorkspaceBackup } from "../domain/portability";
import { DEFAULT_PRUNING_POLICY, MS_PER_DAY, type PruningPolicy } from "../domain/pruning";
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceSnapshotV2 } from "../domain/types";
import { DEFAULT_AI_SETTINGS, type AiSettings, type AiSettingsPatch } from "../hooks/useAiSettings";
import type { ThemePreference } from "../hooks/useTheme";
import {
  PRUNING_POLICY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  WORKSPACE_V2_BACKUP_KEY_PREFIX,
  WORKSPACE_V2_STORAGE_KEY,
} from "../storage/storageKeys";
import type { PersistenceStatus } from "../storage/TaskRepository";
import { APP_COMMIT_SHA, APP_VERSION, formatAppVersion } from "../utils/appVersion";
import { SettingsModal } from "./SettingsModal";

function createMemoryStorage(initial?: Record<string, string>): Storage {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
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
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

const FIXED_NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

const defaultSnapshot: WorkspaceSnapshotV2 = {
  schemaVersion: WORKSPACE_SCHEMA_VERSION,
  lists: [
    {
      id: "list-1",
      title: "My Tasks",
      sortMode: "manual",
      createdAt: 1000,
      updatedAt: 1000,
    },
  ],
  tasks: [],
  updatedAt: 1000,
};

interface HarnessOptions {
  readonly themePreference?: ThemePreference;
  readonly workspaceSnapshot?: WorkspaceSnapshotV2;
  readonly persistVersion?: number;
  readonly pruningPolicy?: PruningPolicy;
  readonly persistence?: PersistenceStatus;
  readonly isHydrating?: boolean;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly onResetAllData?: () => Promise<boolean>;
  readonly onThemePreferenceChange?: (theme: ThemePreference) => void;
  readonly onImportWorkspace?: (snapshot: WorkspaceSnapshotV2) => void;
  readonly onPruningPolicyChange?: (policy: PruningPolicy) => void;
  readonly onPruneCompleted?: (taskIds: readonly string[]) => void;
  readonly onClose?: () => void;
  readonly aiKeyStore?: KeyStore;
  readonly initialAiSettings?: AiSettings;
  readonly initialFocusSection?: "ai";
  readonly appVersion?: string;
  readonly appCommitSha?: string | null;
}

function ModalHarness({
  themePreference = "system",
  workspaceSnapshot = defaultSnapshot,
  persistVersion = 0,
  pruningPolicy = DEFAULT_PRUNING_POLICY,
  persistence = "enabled",
  isHydrating = false,
  storage,
  now = () => FIXED_NOW,
  onResetAllData = () => Promise.resolve(true),
  onThemePreferenceChange = () => {},
  onImportWorkspace = () => {},
  onPruningPolicyChange = () => {},
  onPruneCompleted = () => {},
  onClose = () => {},
  aiKeyStore,
  initialAiSettings = DEFAULT_AI_SETTINGS,
  initialFocusSection,
  appVersion,
  appCommitSha,
}: HarnessOptions) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [aiSettings, setAiSettings] = useState<AiSettings>(initialAiSettings);
  const [keyStoreState, setKeyStoreState] = useState(() => aiKeyStore?.getState());

  const handleUpdateAiSettings = (patch: AiSettingsPatch) => {
    setAiSettings((prev) => ({ ...prev, ...patch }));
  };

  return (
    <>
      <button ref={triggerRef} type="button">
        Opener
      </button>
      <SettingsModal
        themePreference={themePreference}
        onThemePreferenceChange={onThemePreferenceChange}
        workspaceSnapshot={workspaceSnapshot}
        persistVersion={persistVersion}
        onImportWorkspace={onImportWorkspace}
        pruningPolicy={pruningPolicy}
        onPruningPolicyChange={onPruningPolicyChange}
        onPruneCompleted={onPruneCompleted}
        persistence={persistence}
        isHydrating={isHydrating}
        onResetAllData={onResetAllData}
        onClose={onClose}
        returnFocusRef={triggerRef}
        storage={storage}
        now={now}
        aiSettings={aiSettings}
        onUpdateAiSettings={handleUpdateAiSettings}
        keyStore={aiKeyStore}
        keyStoreState={keyStoreState}
        onKeyStoreChange={() => setKeyStoreState(aiKeyStore?.getState())}
        initialFocusSection={initialFocusSection}
        appVersion={appVersion}
        appCommitSha={appCommitSha}
      />
    </>
  );
}

describe("SettingsModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders accessible dialog semantics, focuses Close on mount, and traps Tab/Shift+Tab skipping hidden file input", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    render(<ModalHarness storage={storage} />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const closeButton = screen.getByRole("button", { name: "Close settings" });
    expect(closeButton).toHaveFocus();

    // Hidden file input must never receive focus during Tab cycling.
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).toHaveAttribute("hidden");
    for (let step = 0; step < 12; step += 1) {
      await user.tab();
      expect(document.activeElement).not.toBe(fileInput);
    }

    // Shift+Tab from first focusable wraps to the last focusable button ("Reset all data").
    closeButton.focus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Reset all data" })).toHaveFocus();

    // Tab from last focusable wraps back to Close.
    await user.tab();
    expect(closeButton).toHaveFocus();
  });

  it("handles Escape priority: reset confirm -> import preview -> close dialog returning focus", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<() => void>();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    render(<ModalHarness storage={storage} onClose={onClose} />);

    // Reset confirm cancels first.
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Confirm reset" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset all data" })).toHaveFocus();

    // Import preview cancels before closing modal.
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing file input");
    const validFile = new File([exportWorkspaceBackup(defaultSnapshot, FIXED_NOW)], "backup.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    expect(
      await screen.findByRole("region", { name: "Import backup preview" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Import backup preview" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import JSON" })).toHaveFocus();

    // Next Escape closes modal and returns focus to opener.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();
  });

  it("closes on backdrop click and returns focus to the trigger button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<() => void>();
    render(<ModalHarness storage={createMemoryStorage()} onClose={onClose} />);

    const backdrop = document.querySelector(".settings-modal-backdrop");
    expect(backdrop).not.toBeNull();
    await user.click(backdrop as Element);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();
  });

  it("ignores Escape, Close, and backdrop click while reset is in flight", async () => {
    const user = userEvent.setup();
    let resolveReset: ((value: boolean) => void) | undefined;
    const onClose = vi.fn<() => void>();
    const onResetAllData = vi.fn<() => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveReset = resolve;
        }),
    );
    render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        onResetAllData={onResetAllData}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(screen.getByRole("button", { name: "Resetting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close settings" })).toBeDisabled();

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    fireEvent.click(document.querySelector(".settings-modal-backdrop") as Element);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveReset?.(true);
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close settings" })).not.toBeDisabled(),
    );
    expect(screen.getByRole("button", { name: "Close settings" })).toHaveFocus();
  });

  it("updates theme preference via #settings-theme-select", async () => {
    const user = userEvent.setup();
    const onThemePreferenceChange = vi.fn<(theme: ThemePreference) => void>();
    render(
      <ModalHarness
        storage={createMemoryStorage({ [THEME_STORAGE_KEY]: "light" })}
        themePreference="light"
        onThemePreferenceChange={onThemePreferenceChange}
      />,
    );

    await user.selectOptions(screen.getByLabelText("Theme"), "dark");
    expect(onThemePreferenceChange).toHaveBeenCalledWith("dark");
  });

  it("shows approximate usage breakdown including pruningPolicyBytes and single notice when storage unavailable in read-only mode", () => {
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({
      [WORKSPACE_V2_STORAGE_KEY]: '{"a":1}', // 7 B
      [THEME_STORAGE_KEY]: "dark", // 4 B
      [PRUNING_POLICY_STORAGE_KEY]: '{"mode":"off"}', // 14 B
      [`${p}1000`]: "1234", // 4 B
      [`${p}corrupt`]: "ab", // 2 B
    });

    const { rerender } = render(<ModalHarness storage={storage} />);

    const usageList = document.querySelector(".settings-usage-list") as HTMLElement;
    expect(within(usageList).getByText("7 B")).toBeInTheDocument();
    expect(within(usageList).getByText("4 B")).toBeInTheDocument();
    expect(within(usageList).getByText("14 B")).toBeInTheDocument();
    expect(within(usageList).getByText("6 B")).toBeInTheDocument();
    expect(within(usageList).getByText("31 B")).toBeInTheDocument();
    expect(screen.getByText("Unknown date")).toBeInTheDocument();

    // #11 minor #1: read-only + unavailable storage must show ONLY one static note notice.
    rerender(<ModalHarness key="unavailable" storage={null} persistence="disabled" />);
    const notices = screen.getAllByRole("note");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent(/unavailable or blocked/i);
    expect(screen.queryByText(/read-only mode/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset all data" })).toBeDisabled();
  });

  it("exports workspace backup JSON with local date filename even in read-only mode", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn<(obj: Blob | MediaSource) => string>(() => "blob:export-url");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    });
    let downloadedName = "";
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });

    render(<ModalHarness storage={createMemoryStorage()} persistence="disabled" />);
    const exportButton = screen.getByRole("button", { name: "Export JSON" });
    expect(exportButton).not.toBeDisabled();
    await user.click(exportButton);

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(downloadedName).toBe("google-tasks-clone-backup-2026-12-20.json");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:export-url");
  });

  it("validates import file size before reading, handles empty/reject/malformed files, and resets input value", async () => {
    render(<ModalHarness storage={createMemoryStorage()} />);
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing file input");

    // Empty file.
    const emptyFile = new File([], "empty.json", { type: "application/json" });
    fireEvent.change(fileInput, { target: { files: [emptyFile] } });
    expect(screen.getByRole("alert")).toHaveTextContent(/empty/i);
    expect(fileInput.value).toBe("");

    // Oversize file must be rejected before calling file.text().
    expect(screen.getByText(/max 4 MB, up to 200 lists and 10,000 tasks/i)).toBeInTheDocument();
    const oversizedFile = new File(["{}"], "huge.json", { type: "application/json" });
    Object.defineProperty(oversizedFile, "size", { value: MAX_IMPORT_BYTES + 1 });
    const textSpy = vi.spyOn(oversizedFile, "text");
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } });
    expect(screen.getByRole("alert")).toHaveTextContent(/4 MB/i);
    expect(textSpy).not.toHaveBeenCalled();

    // File read rejection.
    const unreadableFile = new File(["{}"], "unreadable.json", { type: "application/json" });
    vi.spyOn(unreadableFile, "text").mockRejectedValueOnce(new Error("read failed"));
    fireEvent.change(fileInput, { target: { files: [unreadableFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not read/i);

    // Malformed JSON.
    const badJsonFile = new File(["{bad"], "bad.json", { type: "application/json" });
    fireEvent.change(fileInput, { target: { files: [badJsonFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(/invalid json/i);
  });

  it("shows import warnings in preview, cancels cleanly, confirms import recovering focus, and discards stale async reads", async () => {
    const user = userEvent.setup();
    const onImportWorkspace = vi.fn<(snapshot: WorkspaceSnapshotV2) => void>();
    const onClose = vi.fn<() => void>();
    render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        onImportWorkspace={onImportWorkspace}
        onClose={onClose}
      />,
    );

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing file input");

    // Simulate slow File A superseded by fast File B.
    let resolveFileA: ((text: string) => void) | undefined;
    const fileA = new File(["placeholder"], "stale-a.json", { type: "application/json" });
    vi.spyOn(fileA, "text").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFileA = resolve;
        }),
    );

    const snapshotWithRepair = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      updatedAt: 500,
      lists: [...defaultSnapshot.lists, { id: "bad-list", title: "   " }],
      tasks: [],
    };
    const fileB = new File(
      [
        JSON.stringify({
          format: "google-tasks-clone-backup",
          schemaVersion: WORKSPACE_SCHEMA_VERSION,
          exportedAt: "2026-12-20T12:00:00.000Z",
          workspace: snapshotWithRepair,
        }),
      ],
      "good-b.json",
      { type: "application/json" },
    );

    fireEvent.change(fileInput, { target: { files: [fileA] } });
    fireEvent.change(fileInput, { target: { files: [fileB] } });

    const preview = await screen.findByRole("region", { name: "Import backup preview" });
    expect(within(preview).getByText("good-b.json")).toBeInTheDocument();
    expect(within(preview).getByText(/1 list and 0 tasks/i)).toBeInTheDocument();
    expect(within(preview).getByText(/Dropped 1 invalid list/i)).toBeInTheDocument();

    // Resolving stale File A must not overwrite File B's preview.
    await act(async () => {
      resolveFileA?.("not json");
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: "Import backup preview" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Opening Reset all data closes import preview (no competing confirmation panels).
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    expect(screen.queryByRole("region", { name: "Import backup preview" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    // Re-select same file, then confirm import and verify modal closes and returns focus to opener.
    fireEvent.change(fileInput, { target: { files: [fileB] } });
    const reopenedPreview = await screen.findByRole("region", { name: "Import backup preview" });
    await user.click(within(reopenedPreview).getByRole("button", { name: "Confirm import" }));

    expect(onImportWorkspace).toHaveBeenCalledTimes(1);
    expect(onImportWorkspace.mock.calls[0]?.[0].lists).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();
  });

  it("keeps Import JSON enabled for preview with clear non-contradictory notices in read-only and hydrating modes", async () => {
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    const { rerender } = render(<ModalHarness storage={storage} persistence="disabled" />);
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing file input");

    expect(screen.getByRole("button", { name: "Import JSON" })).not.toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(
      /export or inspect JSON backups.*applying imports, pruning, deleting backups, and resetting data are disabled/i,
    );

    const file = new File([exportWorkspaceBackup(defaultSnapshot, FIXED_NOW)], "backup.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    const preview = await screen.findByRole("region", { name: "Import backup preview" });
    expect(within(preview).getByText(/Backup preview for/i)).toBeInTheDocument();
    expect(within(preview).queryByText(/Ready to import/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("note")).toHaveLength(1);
    const readOnlyNote = document.getElementById("settings-import-disabled-note");
    expect(readOnlyNote).toHaveTextContent(/read-only storage mode/i);
    const confirmReadOnly = within(preview).getByRole("button", { name: "Confirm import" });
    expect(confirmReadOnly).toBeDisabled();
    expect(confirmReadOnly).toHaveAttribute("aria-describedby", "settings-import-disabled-note");

    // Hydrating mode: Import JSON stays enabled, preview shows loading reason.
    rerender(<ModalHarness storage={storage} persistence="enabled" isHydrating={true} />);
    expect(screen.getByRole("button", { name: "Import JSON" })).not.toBeDisabled();
    expect(within(preview).getByText(/Backup preview for/i)).toBeInTheDocument();
    expect(document.getElementById("settings-import-disabled-note")).toHaveTextContent(/loading/i);
    const confirmHydrating = within(preview).getByRole("button", { name: "Confirm import" });
    expect(confirmHydrating).toBeDisabled();
    expect(confirmHydrating).toHaveAttribute("aria-describedby", "settings-import-disabled-note");

    // Normal editable mode: heading flips to Ready to import and aria-describedby is cleared.
    rerender(<ModalHarness storage={storage} persistence="enabled" isHydrating={false} />);
    expect(within(preview).getByText(/Ready to import/i)).toBeInTheDocument();
    expect(document.getElementById("settings-import-disabled-note")).toBeNull();
    const confirmReady = within(preview).getByRole("button", { name: "Confirm import" });
    expect(confirmReady).not.toBeDisabled();
    expect(confirmReady).not.toHaveAttribute("aria-describedby");
  });

  it("ignores in-flight import reads when Reset all data is clicked and blocks file changes while resetting", async () => {
    const user = userEvent.setup();
    let resolveReset: ((value: boolean) => void) | undefined;
    const onResetAllData = vi.fn<() => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveReset = resolve;
        }),
    );
    render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        onResetAllData={onResetAllData}
      />,
    );
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("Missing file input");

    // Phase 1: valid backup resolves AFTER opening Confirm reset (must not mount preview).
    let resolveValidRead: ((text: string) => void) | undefined;
    const validSlowFile = new File(["placeholder"], "slow-valid.json", {
      type: "application/json",
    });
    vi.spyOn(validSlowFile, "text").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveValidRead = resolve;
        }),
    );

    fireEvent.change(fileInput, { target: { files: [validSlowFile] } });
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();

    await act(async () => {
      resolveValidRead?.(exportWorkspaceBackup(defaultSnapshot, FIXED_NOW));
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Import backup preview" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Phase 2: invalid backup resolves AFTER opening Confirm reset (must not show alert).
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    let resolveInvalidRead: ((text: string) => void) | undefined;
    const invalidSlowFile = new File(["placeholder"], "slow-invalid.json", {
      type: "application/json",
    });
    vi.spyOn(invalidSlowFile, "text").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveInvalidRead = resolve;
        }),
    );

    fireEvent.change(fileInput, { target: { files: [invalidSlowFile] } });
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    await act(async () => {
      resolveInvalidRead?.("{invalid json");
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Import backup preview" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Phase 3: reverse race while reset is in flight (file input disabled and change ignored).
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(fileInput).toBeDisabled();
    const validFile = new File([exportWorkspaceBackup(defaultSnapshot, FIXED_NOW)], "backup.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Import backup preview" })).not.toBeInTheDocument();

    await act(async () => {
      resolveReset?.(true);
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Close settings" })).not.toBeDisabled(),
    );
  });

  it("renders Cleanup controls, shows protected subtask notice, dispatches Prune now, and recovers focus when button disables", async () => {
    const user = userEvent.setup();
    const oldTime = FIXED_NOW - 60 * MS_PER_DAY;
    const snapshot: WorkspaceSnapshotV2 = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      updatedAt: FIXED_NOW,
      lists: defaultSnapshot.lists,
      tasks: [
        {
          id: "active-parent",
          listId: "list-1",
          parentId: null,
          title: "Active parent",
          notes: "",
          dueDate: null,
          isCompleted: false,
          isStarred: false,
          position: 0,
          createdAt: oldTime,
          updatedAt: oldTime,
          completedAt: null,
        },
        {
          id: "done-sub-protected",
          listId: "list-1",
          parentId: "active-parent",
          title: "Protected done sub",
          notes: "",
          dueDate: null,
          isCompleted: true,
          isStarred: false,
          position: 0,
          createdAt: oldTime,
          updatedAt: oldTime,
          completedAt: oldTime,
        },
        {
          id: "old-completed",
          listId: "list-1",
          parentId: null,
          title: "Old done",
          notes: "",
          dueDate: null,
          isCompleted: true,
          isStarred: false,
          position: 1,
          createdAt: oldTime,
          updatedAt: oldTime,
          completedAt: oldTime,
        },
      ],
    };

    const onPruningPolicyChange = vi.fn<(policy: PruningPolicy) => void>();
    const onPruneCompleted = vi.fn<(taskIds: readonly string[]) => void>();
    const onClose = vi.fn<() => void>();

    const { rerender } = render(
      <ModalHarness
        storage={createMemoryStorage()}
        workspaceSnapshot={snapshot}
        pruningPolicy={{ mode: "off" }}
        onPruningPolicyChange={onPruningPolicyChange}
        onPruneCompleted={onPruneCompleted}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("button", { name: "Prune now" })).toBeDisabled();
    expect(screen.getByText(/1 completed subtask under active parents/i)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Pruning rule"), "olderThanDays");
    expect(onPruningPolicyChange).toHaveBeenCalledWith({ mode: "olderThanDays", days: 30 });

    rerender(
      <ModalHarness
        storage={createMemoryStorage()}
        workspaceSnapshot={snapshot}
        pruningPolicy={{ mode: "olderThanDays", days: 30 }}
        onPruningPolicyChange={onPruningPolicyChange}
        onPruneCompleted={onPruneCompleted}
        onClose={onClose}
      />,
    );
    const previewText = screen.getByText(/1 completed group \(1 task\) eligible for pruning/i);
    expect(previewText).toHaveAttribute("aria-live", "polite");
    expect(previewText).toHaveAttribute("aria-atomic", "true");
    const pruneButton = screen.getByRole("button", { name: "Prune now" });
    expect(pruneButton).not.toBeDisabled();

    await user.click(pruneButton);
    expect(onPruneCompleted).toHaveBeenCalledWith(["old-completed"]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Opener" })).toHaveFocus();

    // After reopening with the pruned snapshot, Prune now is disabled.
    const afterPruneSnapshot: WorkspaceSnapshotV2 = {
      ...snapshot,
      tasks: snapshot.tasks.filter((task) => task.id !== "old-completed"),
    };
    rerender(
      <ModalHarness
        storage={createMemoryStorage()}
        workspaceSnapshot={afterPruneSnapshot}
        pruningPolicy={{ mode: "olderThanDays", days: 30 }}
        onPruningPolicyChange={onPruningPolicyChange}
        onPruneCompleted={onPruneCompleted}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("button", { name: "Prune now" })).toBeDisabled();
  });

  it("keeps backup Download enabled and disables mutations in read-only mode", () => {
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({
      [WORKSPACE_V2_STORAGE_KEY]: "{}",
      [`${p}corrupt`]: "raw-backup",
    });

    render(<ModalHarness storage={storage} persistence="disabled" />);

    expect(screen.getByText(/read-only mode/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export JSON" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Download backup/ })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Delete backup/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete all backups" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Prune now" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset all data" })).toBeDisabled();
  });

  it("downloads backup payload with sanitized filename and revokes object URL", async () => {
    const user = userEvent.setup();
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const trickyKey = `${p}bad/name:1`;
    const storage = createMemoryStorage({ [trickyKey]: '{"corrupt":true}' });

    const createObjectURL = vi.fn<(obj: Blob | MediaSource) => string>(() => "blob:mock-url");
    const revokeObjectURL = vi.fn<(url: string) => void>();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    });
    let downloadedName = "";
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });

    render(<ModalHarness storage={storage} />);
    await user.click(screen.getByRole("button", { name: /Download backup/ }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(downloadedName).toBe(`${trickyKey.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-url");

    // Vanished backup key refreshes list without starting a download.
    storage.removeItem(trickyKey);
    await user.click(screen.getByRole("button", { name: /Download backup/ }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No recovery backups stored.")).toBeInTheDocument();
  });

  it("recovers focus inside the dialog after deleting a backup or deleting all backups", async () => {
    const user = userEvent.setup();
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({
      [`${p}1000`]: "one",
      [`${p}2000`]: "two",
    });

    render(<ModalHarness storage={storage} />);

    const deleteButtons = screen.getAllByRole("button", { name: /Delete backup/ });
    deleteButtons[0].focus();
    await user.click(deleteButtons[0]);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const closeButton = screen.getByRole("button", { name: "Close settings" });
    expect(closeButton).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(storage.length).toBe(1);

    const deleteAllButton = screen.getByRole("button", { name: "Delete all backups" });
    await user.click(deleteAllButton);
    expect(deleteAllButton).toBeDisabled();
    expect(closeButton).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("No recovery backups stored.")).toBeInTheDocument();

    // Wait past jsdom's ~16.67 ms focusFixup interval to ensure focus never drops to document.body.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(closeButton).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("shows an inline alert and preserves backups when reset returns false or rejects", async () => {
    const user = userEvent.setup();
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({ [`${p}1000`]: "keep-me" });
    const onResetAllData = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false);

    const { rerender } = render(<ModalHarness storage={storage} onResetAllData={onResetAllData} />);

    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Reset failed/i);
    expect(storage.getItem(`${p}1000`)).toBe("keep-me");

    const rejectingReset = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error("boom"));
    rerender(<ModalHarness storage={storage} onResetAllData={rejectingReset} />);
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Reset failed/i);
    expect(storage.getItem(`${p}1000`)).toBe("keep-me");
  });

  it("disables reset while hydrating and hides confirmation if persistence flips to disabled", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    const { rerender } = render(<ModalHarness storage={storage} isHydrating={true} />);

    expect(screen.getByRole("button", { name: "Reset all data" })).toBeDisabled();

    rerender(<ModalHarness storage={storage} isHydrating={false} persistence="enabled" />);
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();

    rerender(<ModalHarness storage={storage} isHydrating={false} persistence="disabled" />);
    expect(screen.queryByRole("region", { name: "Confirm reset" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset all data" })).toBeDisabled();
  });

  it("refreshes usage live on window storage events and persistVersion changes", () => {
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    const { rerender } = render(<ModalHarness storage={storage} persistVersion={1} />);

    expect(screen.getByText("No recovery backups stored.")).toBeInTheDocument();

    act(() => {
      storage.setItem(`${WORKSPACE_V2_BACKUP_KEY_PREFIX}corrupt`, "hello");
      window.dispatchEvent(new StorageEvent("storage", { key: WORKSPACE_V2_STORAGE_KEY }));
    });

    expect(screen.getByText("Unknown date")).toBeInTheDocument();
    const backupList = document.querySelector(".settings-backup-list") as HTMLElement;
    expect(within(backupList).getByText("5 B")).toBeInTheDocument();
    const usageList = document.querySelector(".settings-usage-list") as HTMLElement;
    expect(within(usageList).getByText("5 B")).toBeInTheDocument();
    expect(within(usageList).getByText("7 B")).toBeInTheDocument();

    // Update storage without firing a storage event, then bump persistVersion (simulating save settlement).
    storage.setItem(WORKSPACE_V2_STORAGE_KEY, '{"updated":true}'); // 16 B
    rerender(<ModalHarness storage={storage} persistVersion={2} />);
    expect(within(usageList).getByText("16 B")).toBeInTheDocument();
  });

  it("manages BYOK AI Assistant key, show/hide toggle, storage modes, TTL caveat, model, and history turns", async () => {
    const user = userEvent.setup();
    const sessionMem = createMemoryStorage();
    const localMem = createMemoryStorage();
    const aiKeyStore = createKeyStore({
      sessionStorage: sessionMem,
      localStorage: localMem,
      now: () => FIXED_NOW,
    });

    render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        aiKeyStore={aiKeyStore}
        initialFocusSection="ai"
      />,
    );

    // initialFocusSection="ai" focuses the API key input on mount.
    const keyInput = screen.getByLabelText<HTMLInputElement>("Gemini API key");
    expect(keyInput).toHaveFocus();
    expect(keyInput.type).toBe("password");
    expect(keyInput).toHaveAttribute("autocomplete", "off");
    expect(keyInput).toHaveAttribute("spellcheck", "false");
    expect(screen.getByText("Not configured")).toBeInTheDocument();
    expect(screen.getByText(/store: false/i)).toBeInTheDocument();
    expect(screen.getByText(/generativelanguage\.googleapis\.com/i)).toBeInTheDocument();

    // Empty key shows validation error.
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/cannot be empty/i);

    // Toggle show/hide visibility.
    await user.type(keyInput, "AIzaSettingsTestKey12345");
    await user.click(screen.getByRole("button", { name: "Show API key" }));
    expect(keyInput.type).toBe("text");
    await user.click(screen.getByRole("button", { name: "Hide API key" }));
    expect(keyInput.type).toBe("password");

    // Save key into default session mode.
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(screen.getByText("Session only")).toBeInTheDocument();
    expect(keyInput.value).toBe("");
    expect(aiKeyStore.getKey()).toBe("AIzaSettingsTestKey12345");

    // Switch to memory mode.
    await user.selectOptions(screen.getByLabelText("Key storage mode"), "memory");
    expect(screen.getByText("Memory only")).toBeInTheDocument();
    expect(sessionMem.length).toBe(0);
    expect(localMem.length).toBe(0);

    // Switch to local mode -> reveals TTL selector and XSS hygiene note.
    await user.selectOptions(screen.getByLabelText("Key storage mode"), "local");
    expect(screen.getByLabelText("Local key TTL")).toBeInTheDocument();
    expect(screen.getByText(/not protection against XSS/i)).toBeInTheDocument();
    expect(screen.getByText(/Saved locally · expires/i)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Local key TTL"), "30d");
    expect(aiKeyStore.getState().ttl).toBe("30d");

    // Model selector and history turn limit clamping.
    const modelSelect = screen.getByLabelText<HTMLSelectElement>("Model");
    await user.selectOptions(modelSelect, "gemini-3.5-flash-lite");
    expect(modelSelect.value).toBe("gemini-3.5-flash-lite");

    const turnsInput = screen.getByLabelText<HTMLInputElement>("History turn limit");
    fireEvent.change(turnsInput, { target: { value: "99" } });
    fireEvent.blur(turnsInput);
    expect(turnsInput.value).toBe("20");

    // Clear key proactively moves focus inside the dialog before disabling the button.
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const clearButton = screen.getByRole("button", { name: "Clear key now" });
    clearButton.focus();
    await user.click(clearButton);
    expect(clearButton).toBeDisabled();
    expect(keyInput).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("Not configured")).toBeInTheDocument();

    // Wait past jsdom's ~16.67 ms focusFixup interval to ensure focus stays on keyInput.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(keyInput).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("mentions AI assistant settings/key in Danger zone and clears local AI drafts on successful reset", async () => {
    const user = userEvent.setup();
    const aiKeyStore = createKeyStore({
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
    });
    const onResetAllData = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false);

    const { rerender } = render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        aiKeyStore={aiKeyStore}
        onResetAllData={onResetAllData}
      />,
    );

    expect(screen.getByText(/AI assistant settings and API key/i)).toBeInTheDocument();

    // Populate apiKeyDraft and historyDraft, and trigger a feedback message via empty Clear/Save.
    const keyInput = screen.getByLabelText<HTMLInputElement>("Gemini API key");
    await user.type(keyInput, "AIzaTemporaryDraftKey123");
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(screen.getByText("API key saved.")).toBeInTheDocument();
    await user.type(keyInput, "AIzaUnsavedDraft999");

    const turnsInput = screen.getByLabelText<HTMLInputElement>("History turn limit");
    fireEvent.change(turnsInput, { target: { value: "" } });

    // Failing reset mentions AI assistant settings/key and preserves drafts.
    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/AI assistant settings\/key/i);
    expect(keyInput.value).toBe("AIzaUnsavedDraft999");
    expect(turnsInput.value).toBe("");

    // Successful reset clears apiKeyDraft, aiKeyFeedback, and historyDraft.
    const succeedingReset = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
    rerender(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        aiKeyStore={aiKeyStore}
        onResetAllData={succeedingReset}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    await waitFor(() => expect(keyInput.value).toBe(""));
    expect(screen.queryByText("API key saved.")).not.toBeInTheDocument();
    expect(turnsInput.value).toBe("10");
  });

  it("displays the injected release version metadata in the footer by default", () => {
    render(<ModalHarness storage={createMemoryStorage()} />);
    expect(APP_VERSION).toBe("0.7.0");
    const footer = document.querySelector("footer.settings-footer") as HTMLElement;
    expect(footer).toHaveTextContent(`Version ${formatAppVersion(APP_VERSION, APP_COMMIT_SHA)}`);
  });

  it("formats explicit appVersion and appCommitSha overrides and suppresses SHA when null", () => {
    const { rerender } = render(
      <ModalHarness storage={createMemoryStorage()} appVersion="0.7.0" appCommitSha="1A2B3C4D5E" />,
    );
    const footer = document.querySelector("footer.settings-footer") as HTMLElement;
    expect(footer.textContent).toBe("Version v0.7.0 · 1a2b3c4");

    rerender(
      <ModalHarness storage={createMemoryStorage()} appVersion="0.7.0" appCommitSha={null} />,
    );
    expect(footer.textContent).toBe("Version v0.7.0");
  });

  it("does not instantiate a fallback KeyStore when keyStore and keyStoreState props are supplied", () => {
    const providedStore = createKeyStore({
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
    });
    const sessionGetSpy = vi.spyOn(Storage.prototype, "getItem");
    sessionGetSpy.mockClear();

    render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        aiKeyStore={providedStore}
      />,
    );

    const readKeyCalls = sessionGetSpy.mock.calls.filter(
      ([key]) =>
        key === "googleTasksClone.ai.apiKey.session.v1" ||
        key === "googleTasksClone.ai.apiKey.local.v1",
    );
    expect(readKeyCalls).toEqual([]);
    sessionGetSpy.mockRestore();
  });

  it("ignores reset completion without warnings when unmounted mid-reset", async () => {
    const user = userEvent.setup();
    let resolveReset: ((value: boolean) => void) | null = null;
    const onResetAllData = vi.fn<() => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          resolveReset = resolve;
        }),
    );

    const { unmount } = render(
      <ModalHarness
        storage={createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" })}
        onResetAllData={onResetAllData}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(onResetAllData).toHaveBeenCalledTimes(1);

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    unmount();
    const finish = resolveReset as ((value: boolean) => void) | null;
    finish?.(true);
    await Promise.resolve();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("syncs Escape priority synchronously during commit for reset confirmation and import preview", async () => {
    const onClose = vi.fn<() => void>();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnv = actEnv.IS_REACT_ACT_ENVIRONMENT;
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const activeObservers: MutationObserver[] = [];

    const waitForRegionAndDispatchEscape = (label: string) =>
      new Promise<void>((resolve) => {
        const currentObserver = new MutationObserver(() => {
          if (container.querySelector(`[aria-label="${label}"]`)) {
            currentObserver.disconnect();
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            resolve();
          }
        });
        activeObservers.push(currentObserver);
        currentObserver.observe(container, { childList: true, subtree: true });
      });

    try {
      flushSync(() => {
        root.render(<ModalHarness storage={storage} onClose={onClose} />);
      });

      // Reset confirm: dispatch Escape from MutationObserver immediately after DOM commit.
      const buttonByText = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Reset all data",
      );
      if (!buttonByText) throw new Error("Missing Reset all data button");
      const resetHandled = waitForRegionAndDispatchEscape("Confirm reset");
      buttonByText.click();
      await resetHandled;
      expect(onClose).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(container.querySelector('[aria-label="Confirm reset"]')).toBeNull();
      });

      // Import preview: async file.text() commit fires MutationObserver before passive effects run.
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
      if (!fileInput) throw new Error("Missing file input");
      const validFile = new File(
        [exportWorkspaceBackup(defaultSnapshot, FIXED_NOW)],
        "backup.json",
        { type: "application/json" },
      );
      const previewHandled = waitForRegionAndDispatchEscape("Import backup preview");
      Object.defineProperty(fileInput, "files", { value: [validFile], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await previewHandled;
      expect(onClose).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(container.querySelector('[aria-label="Import backup preview"]')).toBeNull();
      });
    } finally {
      for (const currentObserver of activeObservers) {
        currentObserver.disconnect();
      }
      flushSync(() => {
        root.unmount();
      });
      container.remove();
      actEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    }
  });
});
