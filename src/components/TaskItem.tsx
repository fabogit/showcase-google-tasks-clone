import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  addCalendarDays,
  classifyDueDate,
  formatDueDateLabel,
  isCalendarDate,
  type CalendarDate,
} from "../domain/calendarDate";
import { useToday } from "../hooks/useToday";
import {
  MAX_TASK_NOTES_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  type TaskEntity,
  type TaskListEntity,
} from "../domain/types";
import {
  CalendarIcon,
  EditIcon,
  FolderMoveIcon,
  IndentIcon,
  NotesIcon,
  OutdentIcon,
  StarIcon,
  SubtaskIcon,
  TrashIcon,
} from "./Icons";

export interface TaskUpdatePatch {
  readonly title?: string;
  readonly notes?: string;
  readonly dueDate?: CalendarDate | null;
}

export interface DraftFlusherHandle {
  readonly flush: (now?: number) => void;
  readonly peekPatch: () => { readonly taskId: string; readonly patch: TaskUpdatePatch } | null;
}

export type RegisterDraftFlusher = (handle: DraftFlusherHandle) => () => void;

interface TaskItemProps {
  readonly task: TaskEntity;
  readonly lists: readonly TaskListEntity[];
  readonly listTitle?: string;
  readonly isExpanded: boolean;
  readonly as?: "li" | "div";
  readonly isSubtask?: boolean;
  readonly dragHandle?: ReactNode;
  readonly canAddSubtask?: boolean;
  readonly addSubtaskButtonRef?: Ref<HTMLButtonElement>;
  readonly onStartAddSubtask?: (taskId: string) => void;
  readonly canIndent?: boolean;
  readonly onIndent?: () => void;
  readonly canOutdent?: boolean;
  readonly onOutdent?: () => void;
  readonly canMoveUp?: boolean;
  readonly onMoveUp?: () => void;
  readonly canMoveDown?: boolean;
  readonly onMoveDown?: () => void;
  readonly showSubtaskBadge?: boolean;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

interface TaskDetailsEditorProps {
  readonly editorId: string;
  readonly task: TaskEntity;
  readonly lists: readonly TaskListEntity[];
  readonly canMoveUp?: boolean;
  readonly onMoveUp?: () => void;
  readonly canMoveDown?: boolean;
  readonly onMoveDown?: () => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onClose: () => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tagName = target.tagName;
  return (
    tagName === "INPUT" ||
    tagName === "TEXTAREA" ||
    tagName === "SELECT" ||
    target.isContentEditable
  );
}

/** Title and notes as the editor last saw them: the reference every draft is diffed against. */
interface DraftBaseline {
  readonly title: string;
  readonly notes: string;
}

/**
 * Title/notes patch needed to persist the editor drafts, or `null` when there is
 * nothing to save. Each field is compared with its own baseline, NOT with the
 * current task: a field the user never touched is therefore never written, so a
 * change made to it from another tab survives. An empty (whitespace-only) title
 * keeps the previous title.
 */
function buildDraftPatch(
  baseline: DraftBaseline,
  titleDraft: string,
  notesDraft: string,
): TaskUpdatePatch | null {
  const trimmedTitle = titleDraft.trim();
  const patch: { title?: string; notes?: string } = {};

  if (trimmedTitle && trimmedTitle !== baseline.title) {
    patch.title = trimmedTitle;
  }
  if (notesDraft !== baseline.notes) {
    patch.notes = notesDraft;
  }

  return patch.title !== undefined || patch.notes !== undefined ? patch : null;
}

function TaskDetailsEditor({
  editorId,
  task,
  lists,
  canMoveUp = false,
  onMoveUp,
  canMoveDown = false,
  onMoveDown,
  onUpdateTask,
  onMoveTaskToList,
  onClose,
  onRegisterDraftFlusher,
}: TaskDetailsEditorProps): ReactElement {
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [notesDraft, setNotesDraft] = useState(task.notes);
  const [baseline, setBaseline] = useState<DraftBaseline>({
    title: task.title,
    notes: task.notes,
  });
  const titleInputRef = useRef<HTMLInputElement>(null);
  const moveUpButtonRef = useRef<HTMLButtonElement>(null);
  const moveDownButtonRef = useRef<HTMLButtonElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);
  const pendingReorderFocusRef = useRef<"up" | "down" | null>(null);

  // Remote changes (another tab) arrive as a new `task`. Conflict policy, per field:
  // - untouched draft (equal to the baseline): follow the remote value, so the
  //   editor shows fresh data and a later flush does not write the old one back;
  // - touched draft: the local draft wins. It is the most recent user edit, and the
  //   flush writes only that field, so the other field keeps its remote value.
  // Adjusting state while rendering (instead of in an effect) avoids a stale frame.
  const titleUntouched = titleDraft === baseline.title;
  const notesUntouched = notesDraft === baseline.notes;
  const followRemoteTitle = titleUntouched && task.title !== baseline.title;
  const followRemoteNotes = notesUntouched && task.notes !== baseline.notes;
  if (followRemoteTitle || followRemoteNotes) {
    setBaseline({
      title: followRemoteTitle ? task.title : baseline.title,
      notes: followRemoteNotes ? task.notes : baseline.notes,
    });
    if (followRemoteTitle) {
      setTitleDraft(task.title);
    }
    if (followRemoteNotes) {
      setNotesDraft(task.notes);
    }
  }

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const dir = pendingReorderFocusRef.current;
    if (dir === null) {
      return;
    }
    pendingReorderFocusRef.current = null;
    if (dir === "up" && !canMoveUp) {
      if (canMoveDown) {
        moveDownButtonRef.current?.focus();
      } else {
        doneButtonRef.current?.focus();
      }
    } else if (dir === "down" && !canMoveDown) {
      if (canMoveUp) {
        moveUpButtonRef.current?.focus();
      } else {
        doneButtonRef.current?.focus();
      }
    }
  }, [canMoveUp, canMoveDown, task.position]);

  // Autosave: drafts are committed on blur, when the editor unmounts (which covers
  // every close path: Done, Escape, Edit re-click, another task opened, task
  // completed or moved) and when the page gets hidden (tab close, app switch on
  // mobile). Cleanups and listeners read the latest values via a ref.
  const latestRef = useRef({ task, baseline, titleDraft, notesDraft, onUpdateTask });
  useLayoutEffect(() => {
    latestRef.current = { task, baseline, titleDraft, notesDraft, onUpdateTask };
  });

  // Writes the changed fields. `advanceBaseline` moves the baseline to what was just
  // saved, so the same edit is not written twice (skipped on unmount: the state is
  // discarded anyway). Reads only the ref and a stable setter, hence safe in `[]` effects.
  const flushDraft = useCallback((advanceBaseline: boolean, now?: number): void => {
    const latest = latestRef.current;
    const patch = buildDraftPatch(latest.baseline, latest.titleDraft, latest.notesDraft);
    if (!patch) {
      return;
    }
    if (now === undefined) {
      latest.onUpdateTask(latest.task.id, patch);
    } else {
      latest.onUpdateTask(latest.task.id, patch, now);
    }
    if (advanceBaseline) {
      const nextBaseline = {
        title: patch.title ?? latest.baseline.title,
        notes: patch.notes ?? latest.baseline.notes,
      };
      // Also move the ref right away: a close before the next render must not see the
      // old baseline and write the same edit again.
      latestRef.current = { ...latest, baseline: nextBaseline };
      setBaseline(nextBaseline);
    }
  }, []);
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushDraft(true);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      flushDraft(false);
    };
  }, [flushDraft]);

  useLayoutEffect(() => {
    if (!onRegisterDraftFlusher) {
      return;
    }
    const handle: DraftFlusherHandle = {
      flush: (now?: number) => flushDraft(true, now),
      peekPatch: () => {
        const latest = latestRef.current;
        const patch = buildDraftPatch(latest.baseline, latest.titleDraft, latest.notesDraft);
        if (!patch) {
          return null;
        }
        return { taskId: latest.task.id, patch };
      },
    };
    return onRegisterDraftFlusher(handle);
  }, [flushDraft, onRegisterDraftFlusher]);

  const today = useToday();
  const tomorrow = addCalendarDays(today, 1);

  const commitDraft = () => {
    flushDraft(true);
    const trimmedTitle = titleDraft.trim();
    if (!trimmedTitle) {
      // An empty title is not an edit: show the task's current title again.
      latestRef.current = {
        ...latestRef.current,
        titleDraft: task.title,
        baseline: { ...latestRef.current.baseline, title: task.title },
      };
      setTitleDraft(task.title);
      setBaseline((previous) => ({ ...previous, title: task.title }));
    } else if (trimmedTitle !== titleDraft) {
      latestRef.current = { ...latestRef.current, titleDraft: trimmedTitle };
      setTitleDraft(trimmedTitle);
    }
  };

  // Closing unmounts the editor, which autosaves the drafts (see above).
  // Escape is handled with a native listener on the editor root so it works from
  // any control inside it (title, notes, date, list select, buttons).
  const editorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const editorElement = editorRef.current;
    if (!editorElement) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    editorElement.addEventListener("keydown", handleKeyDown);
    return () => {
      editorElement.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      onClose();
    }
  };

  return (
    <div ref={editorRef} id={editorId} className="task-details-editor">
      <input
        ref={titleInputRef}
        name="taskTitle"
        type="text"
        autoComplete="off"
        className="details-title-input"
        value={titleDraft}
        maxLength={MAX_TASK_TITLE_LENGTH}
        onChange={(event) => setTitleDraft(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={handleTitleKeyDown}
        aria-label={`Edit title for "${task.title}"`}
      />

      <div className="details-field">
        <NotesIcon className="details-field-icon" />
        <textarea
          name="taskNotes"
          autoComplete="off"
          className="details-notes-input"
          value={notesDraft}
          maxLength={MAX_TASK_NOTES_LENGTH}
          onChange={(event) => setNotesDraft(event.target.value)}
          onBlur={commitDraft}
          placeholder="Add details"
          rows={2}
          aria-label="Task notes"
        />
      </div>

      <div className="details-meta-row">
        <div className="details-due-controls">
          <CalendarIcon className="details-field-icon" />
          <button
            type="button"
            className={`due-preset-button ${task.dueDate === today ? "active" : ""}`}
            aria-pressed={task.dueDate === today}
            onClick={() => onUpdateTask(task.id, { dueDate: today })}
          >
            Today
          </button>
          <button
            type="button"
            className={`due-preset-button ${task.dueDate === tomorrow ? "active" : ""}`}
            aria-pressed={task.dueDate === tomorrow}
            onClick={() => onUpdateTask(task.id, { dueDate: tomorrow })}
          >
            Tomorrow
          </button>
          <input
            type="date"
            className="details-date-input"
            value={task.dueDate ?? ""}
            aria-label="Due date"
            onChange={(event) => {
              const value = event.target.value;
              if (!value) {
                onUpdateTask(task.id, { dueDate: null });
              } else if (isCalendarDate(value)) {
                onUpdateTask(task.id, { dueDate: value });
              }
            }}
          />
          {task.dueDate !== null ? (
            <button
              type="button"
              className="due-preset-button"
              onClick={() => onUpdateTask(task.id, { dueDate: null })}
            >
              Clear
            </button>
          ) : null}
        </div>

        {lists.length > 1 ? (
          <div className="details-move-control">
            <FolderMoveIcon className="details-field-icon" />
            <select
              className="details-move-select"
              aria-label="Move to list"
              value={task.listId}
              onChange={(event) => onMoveTaskToList(task.id, event.target.value)}
            >
              {lists.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.title}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>

      <div className="details-actions">
        {onMoveUp || onMoveDown ? (
          <fieldset className="details-reorder-controls" aria-label="Reorder task">
            <button
              ref={moveUpButtonRef}
              type="button"
              className="due-preset-button"
              disabled={!canMoveUp || !onMoveUp}
              onClick={() => {
                pendingReorderFocusRef.current = "up";
                onMoveUp?.();
              }}
            >
              Move up
            </button>
            <button
              ref={moveDownButtonRef}
              type="button"
              className="due-preset-button"
              disabled={!canMoveDown || !onMoveDown}
              onClick={() => {
                pendingReorderFocusRef.current = "down";
                onMoveDown?.();
              }}
            >
              Move down
            </button>
          </fieldset>
        ) : null}
        <button ref={doneButtonRef} type="button" className="save-button" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

export default function TaskItem({
  task,
  lists,
  listTitle,
  isExpanded,
  as = "li",
  isSubtask = false,
  dragHandle,
  canAddSubtask = false,
  addSubtaskButtonRef,
  onStartAddSubtask,
  canIndent = false,
  onIndent,
  canOutdent = false,
  onOutdent,
  canMoveUp = false,
  onMoveUp,
  canMoveDown = false,
  onMoveDown,
  showSubtaskBadge = false,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
  onRegisterDraftFlusher,
}: TaskItemProps): ReactElement {
  const showEditor = isExpanded && !task.isCompleted;
  const editorId = `task-editor-${task.id}`;
  const today = useToday();
  const dueStatus = task.dueDate ? classifyDueDate(task.dueDate, today) : null;
  const dueLabel = task.dueDate ? formatDueDateLabel(task.dueDate, today) : null;
  const hasNotesPreview = !showEditor && task.notes.trim().length > 0;
  const rowRef = useRef<HTMLDivElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);

  const handleCloseEditor = () => {
    onToggleExpand(task.id);
    editButtonRef.current?.focus();
  };

  useEffect(() => {
    const rowElement = rowRef.current;
    if (!rowElement || (!canIndent && !canOutdent)) {
      return;
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isEditableElement(event.target)) {
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key === "]") {
        if (canIndent && onIndent) {
          event.preventDefault();
          onIndent();
        }
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key === "[") {
        if (canOutdent && onOutdent) {
          event.preventDefault();
          onOutdent();
        }
      }
    };

    rowElement.addEventListener("keydown", handleKeyDown);
    return () => {
      rowElement.removeEventListener("keydown", handleKeyDown);
    };
  }, [canIndent, canOutdent, onIndent, onOutdent]);

  const Container = as;

  return (
    <Container
      className={`task-item ${isSubtask ? "subtask-item" : ""} ${
        task.isCompleted ? "completed" : ""
      } ${showEditor ? "editing" : ""}`}
    >
      <div ref={rowRef} className="task-row">
        {dragHandle}

        <input
          type="checkbox"
          checked={task.isCompleted}
          onChange={() => onToggleComplete(task.id)}
          className="task-checkbox"
          aria-label={`Mark task "${task.title}" as ${
            task.isCompleted ? "incomplete" : "complete"
          }`}
        />

        <div className="task-main">
          <span
            className={`task-text ${task.isCompleted ? "no-edit" : ""}`}
            onDoubleClick={!task.isCompleted ? () => onToggleExpand(task.id) : undefined}
            title={task.isCompleted ? task.title : "Double-click to edit details"}
          >
            {task.title}
          </span>

          {hasNotesPreview ? <p className="task-notes-preview">{task.notes}</p> : null}

          {dueLabel || listTitle || showSubtaskBadge ? (
            <div className="task-chips">
              {dueLabel && dueStatus ? (
                <span className={`due-chip due-chip--${dueStatus}`}>
                  <CalendarIcon size={12} />
                  <span>{dueLabel}</span>
                </span>
              ) : null}
              {showSubtaskBadge ? <span className="subtask-badge">Subtask</span> : null}
              {listTitle ? <span className="task-list-badge">{listTitle}</span> : null}
            </div>
          ) : null}
        </div>

        <div className="task-actions">
          {!task.isCompleted ? (
            <>
              {canAddSubtask && onStartAddSubtask ? (
                <button
                  ref={addSubtaskButtonRef}
                  type="button"
                  onClick={() => onStartAddSubtask(task.id)}
                  className="icon-button icon-button-sm"
                  aria-label={`Add subtask to "${task.title}"`}
                  title="Add a subtask"
                >
                  <SubtaskIcon />
                </button>
              ) : null}

              {canIndent && onIndent ? (
                <button
                  type="button"
                  onClick={onIndent}
                  className="icon-button icon-button-sm"
                  aria-label={`Make "${task.title}" a subtask`}
                  title="Make subtask (Ctrl+])"
                >
                  <IndentIcon />
                </button>
              ) : null}

              {canOutdent && onOutdent ? (
                <button
                  type="button"
                  onClick={onOutdent}
                  className="icon-button icon-button-sm"
                  aria-label={`Move "${task.title}" to top level`}
                  title="Move to top level (Ctrl+[)"
                >
                  <OutdentIcon />
                </button>
              ) : null}

              <button
                ref={editButtonRef}
                type="button"
                onClick={() => onToggleExpand(task.id)}
                className="icon-button icon-button-sm"
                aria-label={`Edit task "${task.title}"`}
                aria-expanded={showEditor}
                aria-controls={showEditor ? editorId : undefined}
                title="Edit details"
              >
                <EditIcon />
              </button>

              <button
                type="button"
                onClick={() => onToggleStarred(task.id)}
                className={`icon-button icon-button-sm star-button ${
                  task.isStarred ? "starred" : ""
                }`}
                aria-label={
                  task.isStarred ? `Remove star from "${task.title}"` : `Star task "${task.title}"`
                }
                aria-pressed={task.isStarred}
                title={task.isStarred ? "Remove star" : "Add to Starred"}
              >
                <StarIcon size={16} filled={task.isStarred} />
              </button>
            </>
          ) : null}

          <button
            type="button"
            onClick={() => onDeleteTask(task.id)}
            className="icon-button icon-button-sm delete-icon-button"
            aria-label={`Delete task "${task.title}"`}
            title="Delete task"
          >
            <TrashIcon />
          </button>
        </div>
      </div>

      {showEditor ? (
        <TaskDetailsEditor
          key={task.id}
          editorId={editorId}
          task={task}
          lists={lists}
          canMoveUp={canMoveUp}
          onMoveUp={onMoveUp}
          canMoveDown={canMoveDown}
          onMoveDown={onMoveDown}
          onUpdateTask={onUpdateTask}
          onMoveTaskToList={onMoveTaskToList}
          onClose={handleCloseEditor}
          onRegisterDraftFlusher={onRegisterDraftFlusher}
        />
      ) : null}
    </Container>
  );
}
