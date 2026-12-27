import { useEffect, useRef, useState, type ReactElement } from "react";
import type { UndoEntry } from "../domain/types";
import { CloseIcon } from "./Icons";

interface UndoSnackbarProps {
  readonly undoEntry: UndoEntry | null;
  readonly onUndo: () => void;
  readonly onDismiss: () => void;
  readonly autoHideDurationMs?: number;
  readonly inert?: boolean;
}

interface SnackbarBodyProps extends UndoSnackbarProps {
  readonly undoEntry: UndoEntry;
}

function SnackbarBody({
  undoEntry,
  onUndo,
  onDismiss,
  autoHideDurationMs = 5000,
  inert = false,
}: SnackbarBodyProps): ReactElement {
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  // WCAG 2.2.1 (Timing Adjustable): the auto-hide timer does not run while the
  // pointer is over the snackbar or keyboard focus is inside it. State lives in
  // this body, which unmounts with the entry, so it cannot go stale.
  const [isHovered, setIsHovered] = useState(false);
  const [isFocusWithin, setIsFocusWithin] = useState(false);
  const isPaused = isHovered || isFocusWithin;

  // Native listeners: the outer container is a non-interactive region, so JSX
  // handlers would trip the a11y lint rule, and focusin/focusout bubble.
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = containerRef.current;
    if (!element) {
      return;
    }
    const handleMouseEnter = () => setIsHovered(true);
    const handleMouseLeave = () => setIsHovered(false);
    const handleFocusIn = () => setIsFocusWithin(true);
    const handleFocusOut = (event: globalThis.FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) {
        setIsFocusWithin(false);
      }
    };

    element.addEventListener("mouseenter", handleMouseEnter);
    element.addEventListener("mouseleave", handleMouseLeave);
    element.addEventListener("focusin", handleFocusIn);
    element.addEventListener("focusout", handleFocusOut);
    return () => {
      element.removeEventListener("mouseenter", handleMouseEnter);
      element.removeEventListener("mouseleave", handleMouseLeave);
      element.removeEventListener("focusin", handleFocusIn);
      element.removeEventListener("focusout", handleFocusOut);
    };
  }, []);

  const entryId = undoEntry.id;

  useEffect(() => {
    if (isPaused) {
      return;
    }

    const timerId = window.setTimeout(() => {
      onDismissRef.current();
    }, autoHideDurationMs);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [entryId, isPaused, autoHideDurationMs]);

  return (
    <div ref={containerRef} className="undo-snackbar" inert={inert}>
      <output className="undo-snackbar-label" aria-live="polite" aria-atomic="true">
        {undoEntry.label}
      </output>
      <div className="undo-snackbar-actions">
        <button type="button" className="undo-snackbar-button" onClick={onUndo}>
          Undo
        </button>
        <button
          type="button"
          className="icon-button icon-button-sm undo-snackbar-close"
          onClick={onDismiss}
          aria-label="Dismiss notification"
        >
          <CloseIcon size={16} />
        </button>
      </div>
    </div>
  );
}

export function UndoSnackbar({ undoEntry, ...rest }: UndoSnackbarProps): ReactElement | null {
  if (undoEntry === null) {
    return null;
  }
  return <SnackbarBody undoEntry={undoEntry} {...rest} />;
}
