import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { StorageBanner } from "./StorageBanner";

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });
}

function renderBanner(overrides: Partial<Parameters<typeof StorageBanner>[0]> = {}) {
  const onDismiss = vi.fn<() => void>();
  render(
    <StorageBanner
      message="Something happened."
      persistence="enabled"
      recoverableDraft={null}
      onDismiss={onDismiss}
      {...overrides}
    />,
  );
  return { onDismiss };
}

describe("StorageBanner", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("shows the message and a dismiss button, and no Copy without a draft", () => {
    const { onDismiss } = renderBanner();

    expect(screen.getByRole("alert")).toHaveTextContent("Something happened.");
    expect(screen.queryByRole("button", { name: /copy/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss storage warning" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("hides the dismiss button while persistence is disabled", () => {
    renderBanner({ persistence: "disabled" });

    expect(
      screen.queryByRole("button", { name: "Dismiss storage warning" }),
    ).not.toBeInTheDocument();
  });

  it("copies the discarded draft and confirms with 'Copied'", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    setClipboard({ writeText });
    renderBanner({ recoverableDraft: "Title\n\nNotes" });

    fireEvent.click(screen.getByRole("button", { name: "Copy discarded changes" }));

    expect(writeText).toHaveBeenCalledWith("Title\n\nNotes");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("shows an error when the clipboard rejects, without an unhandled rejection", async () => {
    setClipboard({
      writeText: () => Promise.reject(new DOMException("denied", "NotAllowedError")),
    });
    renderBanner({ recoverableDraft: "Draft" });

    fireEvent.click(screen.getByRole("button", { name: "Copy discarded changes" }));

    expect(await screen.findByText(/Copy failed/)).toBeInTheDocument();
    expect(screen.queryByText("Copied")).not.toBeInTheDocument();
  });

  it("shows an error when the clipboard API is missing (insecure context)", async () => {
    setClipboard(undefined);
    renderBanner({ recoverableDraft: "Draft" });

    fireEvent.click(screen.getByRole("button", { name: "Copy discarded changes" }));

    await waitFor(() => expect(screen.getByText(/Copy failed/)).toBeInTheDocument());
  });

  it("resets the copy status when the draft changes", async () => {
    setClipboard({ writeText: () => Promise.resolve() });
    const props = {
      message: "m",
      persistence: "enabled" as const,
      onDismiss: () => {},
    };
    const { rerender } = render(<StorageBanner {...props} recoverableDraft="One" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy discarded changes" }));
    await screen.findByText("Copied");

    rerender(<StorageBanner {...props} recoverableDraft="One\n\n---\n\nTwo" />);

    expect(screen.queryByText("Copied")).not.toBeInTheDocument();
  });
});
