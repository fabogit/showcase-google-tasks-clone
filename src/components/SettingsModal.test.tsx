import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { THEME_STORAGE_KEY, type ThemePreference } from "../hooks/useTheme";
import { WORKSPACE_V2_BACKUP_KEY_PREFIX, WORKSPACE_V2_STORAGE_KEY } from "../storage/storageKeys";
import type { PersistenceStatus } from "../storage/TaskRepository";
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

interface HarnessOptions {
  readonly themePreference?: ThemePreference;
  readonly persistence?: PersistenceStatus;
  readonly isHydrating?: boolean;
  readonly storage?: Storage | null;
  readonly onResetAllData?: () => Promise<boolean>;
  readonly onThemePreferenceChange?: (theme: ThemePreference) => void;
  readonly onClose?: () => void;
}

function ModalHarness({
  themePreference = "system",
  persistence = "enabled",
  isHydrating = false,
  storage,
  onResetAllData = () => Promise.resolve(true),
  onThemePreferenceChange = () => {},
  onClose = () => {},
}: HarnessOptions) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button">
        Opener
      </button>
      <SettingsModal
        themePreference={themePreference}
        onThemePreferenceChange={onThemePreferenceChange}
        persistence={persistence}
        isHydrating={isHydrating}
        onResetAllData={onResetAllData}
        onClose={onClose}
        returnFocusRef={triggerRef}
        storage={storage}
      />
    </>
  );
}

describe("SettingsModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders accessible dialog semantics, focuses Close on mount, and traps Tab/Shift+Tab", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    render(<ModalHarness storage={storage} />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const closeButton = screen.getByRole("button", { name: "Close settings" });
    expect(closeButton).toHaveFocus();

    // Shift+Tab from first focusable wraps to the last focusable button ("Reset all data").
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Reset all data" })).toHaveFocus();

    // Tab from last focusable wraps back to Close.
    await user.tab();
    expect(closeButton).toHaveFocus();
  });

  it("handles Escape Option A: closes reset confirmation first, then closes dialog returning focus", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn<() => void>();
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    render(<ModalHarness storage={storage} onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "Reset all data" }));
    expect(screen.getByRole("region", { name: "Confirm reset" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Confirm reset" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset all data" })).toHaveFocus();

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
    expect(screen.getByRole("button", { name: "Resetting..." })).toBeDisabled();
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

  it("shows approximate usage breakdown and handles unavailable storage", () => {
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({
      [WORKSPACE_V2_STORAGE_KEY]: '{"a":1}',
      [THEME_STORAGE_KEY]: "dark",
      [`${p}1000`]: "1234",
      [`${p}corrupt`]: "ab",
    });

    const { rerender } = render(<ModalHarness storage={storage} />);

    const usageList = document.querySelector(".settings-usage-list") as HTMLElement;
    expect(within(usageList).getByText("7 B")).toBeInTheDocument();
    expect(within(usageList).getByText("4 B")).toBeInTheDocument();
    expect(within(usageList).getByText("6 B")).toBeInTheDocument();
    expect(within(usageList).getByText("17 B")).toBeInTheDocument();
    expect(screen.getByText("Unknown date")).toBeInTheDocument();

    rerender(<ModalHarness key="unavailable" storage={null} />);
    expect(screen.getByText(/unavailable or blocked/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset all data" })).toBeDisabled();
  });

  it("keeps backup Download enabled and disables mutations in read-only mode", () => {
    const p = WORKSPACE_V2_BACKUP_KEY_PREFIX;
    const storage = createMemoryStorage({
      [WORKSPACE_V2_STORAGE_KEY]: "{}",
      [`${p}corrupt`]: "raw-backup",
    });

    render(<ModalHarness storage={storage} persistence="disabled" />);

    expect(screen.getByText(/read-only mode/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download backup/ })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Delete backup/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete all backups" })).toBeDisabled();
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

    vi.unstubAllGlobals();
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
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(storage.length).toBe(1);

    await user.click(screen.getByRole("button", { name: "Delete all backups" }));
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("No recovery backups stored.")).toBeInTheDocument();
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

  it("refreshes usage live on window storage events while open", () => {
    const storage = createMemoryStorage({ [WORKSPACE_V2_STORAGE_KEY]: "{}" });
    render(<ModalHarness storage={storage} />);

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
  });
});
