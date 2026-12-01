import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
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

interface TaskItemProps {
  readonly task: TaskEntity;
  readonly lists: readonly TaskListEntity[];
  readonly listTitle?: string;
  readonly isExpanded: boolean;
  readonly as?: "li" | "div";
  readonly isSubtask?: boolean;
  readonly dragHandle?: ReactNode;
  readonly canAddSubtask?: boolean;
  readonly onStartAddSubtask?: (taskId: string) => void;
  readonly canIndent?: boolean;
  readonly onIndent?: () => void;
  readonly canOutdent?: boolean;
  readonly onOutdent?: () => void;
  readonly showSubtaskBadge?: boolean;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
}

interface TaskDetailsEditorProps {
  readonly task: TaskEntity;
  readonly lists: readonly TaskListEntity[];
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onClose: () => void;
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

/**
 * Title/notes patch needed to persist the editor drafts, or `null` when there is
 * nothing to save. An empty (whitespace-only) title keeps the previous title.
 */
function buildDraftPatch(
  task: TaskEntity,
  titleDraft: string,
  notesDraft: string,
): TaskUpdatePatch | null {
  const trimmedTitle = titleDraft.trim();
  const patch: { title?: string; notes?: string } = {};

  if (trimmedTitle && trimmedTitle !== task.title) {
    patch.title = trimmedTitle;
  }
  if (notesDraft !== task.notes) {
    patch.notes = notesDraft;
  }

  return patch.title !== undefined || patch.notes !== undefined ? patch : null;
}

function TaskDetailsEditor({
  task,
  lists,
  onUpdateTask,
  onMoveTaskToList,
  onClose,
}: TaskDetailsEditorProps): ReactElement {
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [notesDraft, setNotesDraft] = useState(task.notes);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  // Autosave: drafts are committed on blur, when the editor unmounts (which covers
  // every close path: Done, Escape, Edit re-click, another task opened, task
  // completed or moved) and when the page gets hidden (tab close, app switch on
  // mobile). Cleanups and listeners read the latest values via a ref.
  const latestRef = useRef({ task, titleDraft, notesDraft, onUpdateTask });
  useLayoutEffect(() => {
    latestRef.current = { task, titleDraft, notesDraft, onUpdateTask };
  });
  useEffect(() => {
    const flushDraft = () => {
      const latest = latestRef.current;
      const patch = buildDraftPatch(latest.task, latest.titleDraft, latest.notesDraft);
      if (patch) {
        latest.onUpdateTask(latest.task.id, patch);
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushDraft();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      flushDraft();
    };
  }, []);

  const today = useToday();
  const tomorrow = addCalendarDays(today, 1);

  const commitDraft = () => {
    const patch = buildDraftPatch(task, titleDraft, notesDraft);
    if (patch) {
      onUpdateTask(task.id, patch);
    }
    if (!titleDraft.trim()) {
      setTitleDraft(task.title);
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
    <div ref={editorRef} className="task-details-editor">
      <input
        ref={titleInputRef}
        type="text"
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
            onClick={() => onUpdateTask(task.id, { dueDate: today })}
          >
            Today
          </button>
          <button
            type="button"
            className={`due-preset-button ${task.dueDate === tomorrow ? "active" : ""}`}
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
        <button type="button" className="save-button" onClick={onClose}>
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
  onStartAddSubtask,
  canIndent = false,
  onIndent,
  canOutdent = false,
  onOutdent,
  showSubtaskBadge = false,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
}: TaskItemProps): ReactElement {
  const showEditor = isExpanded && !task.isCompleted;
  const today = useToday();
  const dueStatus = task.dueDate ? classifyDueDate(task.dueDate, today) : null;
  const dueLabel = task.dueDate ? formatDueDateLabel(task.dueDate, today) : null;
  const hasNotesPreview = !showEditor && task.notes.trim().length > 0;
  const rowRef = useRef<HTMLDivElement>(null);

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
                type="button"
                onClick={() => onToggleExpand(task.id)}
                className="icon-button icon-button-sm"
                aria-label={`Edit task "${task.title}"`}
                aria-expanded={showEditor}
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
          task={task}
          lists={lists}
          onUpdateTask={onUpdateTask}
          onMoveTaskToList={onMoveTaskToList}
          onClose={() => onToggleExpand(task.id)}
        />
      ) : null}
    </Container>
  );
}
