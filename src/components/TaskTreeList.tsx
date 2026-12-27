import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import type { TaskTreeItem } from "../domain/selectors";
import { MAX_TASK_TITLE_LENGTH, type TaskEntity, type TaskListEntity } from "../domain/types";
import { GripVerticalIcon } from "./Icons";
import TaskItem, { type RegisterDraftFlusher, type TaskUpdatePatch } from "./TaskItem";

interface TaskTreeListProps {
  readonly items: readonly TaskTreeItem[];
  readonly lists: readonly TaskListEntity[];
  readonly expandedTaskId: string | null;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onAddSubtask: (parentId: string, title: string) => void;
  readonly onIndentTask: (taskId: string, targetParentId: string) => void;
  readonly onOutdentTask: (taskId: string) => void;
  readonly onReorderTasks: (parentId: string | null, orderedTaskIds: readonly string[]) => void;
  readonly isManualSort?: boolean;
  readonly onDraggingChange?: (isDragging: boolean) => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

function createDragAnnouncements(
  tasks: readonly TaskEntity[],
  itemLabel: "task" | "subtask",
): Announcements {
  const capitalized = itemLabel === "task" ? "Task" : "Subtask";
  const indexById = new Map<string, number>();
  const titleById = new Map<string, string>();
  for (let i = 0; i < tasks.length; i += 1) {
    indexById.set(tasks[i].id, i);
    titleById.set(tasks[i].id, tasks[i].title);
  }
  const describe = (id: UniqueIdentifier) => {
    const key = String(id);
    return {
      title: titleById.get(key) ?? itemLabel,
      index: indexById.get(key) ?? -1,
    };
  };
  const positionText = (index: number) =>
    index >= 0 ? `position ${index + 1} of ${tasks.length}` : "unknown position";

  return {
    onDragStart({ active }) {
      const info = describe(active.id);
      return `Picked up ${itemLabel} "${info.title}" at ${positionText(info.index)}.`;
    },
    onDragOver({ active, over }) {
      const activeInfo = describe(active.id);
      if (!over) {
        return `${capitalized} "${activeInfo.title}" is no longer over a droppable area.`;
      }
      const overInfo = describe(over.id);
      if (active.id === over.id) {
        return `${capitalized} "${activeInfo.title}" is at ${positionText(overInfo.index)}.`;
      }
      return `${capitalized} "${activeInfo.title}" was moved over "${overInfo.title}" (${positionText(overInfo.index)}).`;
    },
    onDragEnd({ active, over }) {
      const activeInfo = describe(active.id);
      if (!over) {
        return `${capitalized} "${activeInfo.title}" was dropped.`;
      }
      const overInfo = describe(over.id);
      return `${capitalized} "${activeInfo.title}" was dropped at ${positionText(overInfo.index)}.`;
    },
    onDragCancel({ active }) {
      const info = describe(active.id);
      return `Reordering cancelled. ${capitalized} "${info.title}" was returned to ${positionText(info.index)}.`;
    },
  };
}

interface AddSubtaskFormProps {
  readonly parentTitle: string;
  readonly onSubmit: (title: string) => void;
  readonly onCancel: () => void;
}

function AddSubtaskForm({ parentTitle, onSubmit, onCancel }: AddSubtaskFormProps): ReactElement {
  const [title, setTitle] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    onSubmit(trimmed);
    setTitle("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="inline-subtask-form"
      aria-label={`Add subtask to "${parentTitle}"`}
    >
      <input
        ref={inputRef}
        name="subtaskTitle"
        type="text"
        autoComplete="off"
        value={title}
        maxLength={MAX_TASK_TITLE_LENGTH}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Add subtask…"
        className="inline-subtask-input"
        aria-label="New subtask text"
      />
      <button type="button" className="cancel-button" onClick={onCancel}>
        Cancel
      </button>
      <button type="submit" className="save-button">
        Add
      </button>
    </form>
  );
}

interface SortableSubtaskItemProps {
  readonly subtask: TaskEntity;
  readonly index: number;
  readonly totalCount: number;
  readonly isManualSort: boolean;
  readonly lists: readonly TaskListEntity[];
  readonly isExpanded: boolean;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onOutdentTask: (taskId: string) => void;
  readonly onMoveByOffset: (taskId: string, delta: -1 | 1) => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

function SortableSubtaskItem({
  subtask,
  index,
  totalCount,
  isManualSort,
  lists,
  isExpanded,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
  onOutdentTask,
  onMoveByOffset,
  onRegisterDraftFlusher,
}: SortableSubtaskItemProps): ReactElement {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: subtask.id,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`sortable-subtask-row ${isDragging ? "dragging" : ""}`}
    >
      <TaskItem
        as="div"
        isSubtask
        task={subtask}
        lists={lists}
        isExpanded={isExpanded}
        canOutdent={!subtask.isCompleted}
        onOutdent={() => onOutdentTask(subtask.id)}
        canMoveUp={isExpanded && isManualSort && index > 0}
        onMoveUp={isExpanded && isManualSort ? () => onMoveByOffset(subtask.id, -1) : undefined}
        canMoveDown={isExpanded && isManualSort && index < totalCount - 1}
        onMoveDown={isExpanded && isManualSort ? () => onMoveByOffset(subtask.id, 1) : undefined}
        dragHandle={
          <button
            type="button"
            className="icon-button icon-button-sm drag-handle"
            aria-label={`Reorder subtask "${subtask.title}"`}
            title="Drag to reorder"
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon />
          </button>
        }
        onToggleExpand={onToggleExpand}
        onToggleComplete={onToggleComplete}
        onToggleStarred={onToggleStarred}
        onUpdateTask={onUpdateTask}
        onMoveTaskToList={onMoveTaskToList}
        onDeleteTask={onDeleteTask}
        onRegisterDraftFlusher={onRegisterDraftFlusher}
      />
    </li>
  );
}

interface SortableSubtaskListProps {
  readonly parentId: string;
  readonly parentTitle: string;
  readonly subtasks: readonly TaskEntity[];
  readonly lists: readonly TaskListEntity[];
  readonly expandedSubtaskId: string | null;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onOutdentTask: (taskId: string) => void;
  readonly onReorderTasks: (parentId: string | null, orderedTaskIds: readonly string[]) => void;
  readonly isManualSort: boolean;
  readonly onDraggingChange?: (isDragging: boolean) => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

function SortableSubtaskList({
  parentId,
  parentTitle,
  subtasks,
  lists,
  expandedSubtaskId,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
  onOutdentTask,
  onReorderTasks,
  isManualSort,
  onDraggingChange,
  onRegisterDraftFlusher,
}: SortableSubtaskListProps): ReactElement {
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const subtaskIds = useMemo(() => subtasks.map((subtask) => subtask.id), [subtasks]);
  const announcements = useMemo(() => createDragAnnouncements(subtasks, "subtask"), [subtasks]);

  const handleMoveSubtaskByOffset = (taskId: string, delta: -1 | 1) => {
    const oldIndex = subtaskIds.indexOf(taskId);
    const newIndex = oldIndex + delta;
    if (oldIndex === -1 || newIndex < 0 || newIndex >= subtaskIds.length) {
      return;
    }
    onReorderTasks(parentId, arrayMove(subtaskIds, oldIndex, newIndex));
  };

  const handleSubtaskDragStart = () => {
    onDraggingChange?.(true);
  };

  const handleSubtaskDragCancel = () => {
    onDraggingChange?.(false);
  };

  const handleSubtaskDragEnd = (event: DragEndEvent) => {
    onDraggingChange?.(false);
    const { active, over } = event;
    if (!over || active.id === over.id) {
      return;
    }

    const oldIndex = subtaskIds.indexOf(String(active.id));
    const newIndex = subtaskIds.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    onReorderTasks(parentId, arrayMove(subtaskIds, oldIndex, newIndex));
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{ announcements }}
      onDragStart={handleSubtaskDragStart}
      onDragEnd={handleSubtaskDragEnd}
      onDragCancel={handleSubtaskDragCancel}
    >
      <SortableContext items={subtaskIds} strategy={verticalListSortingStrategy}>
        <ul className="subtask-list" aria-label={`Subtasks for "${parentTitle}"`}>
          {subtasks.map((subtask, index) => (
            <SortableSubtaskItem
              key={subtask.id}
              subtask={subtask}
              index={index}
              totalCount={subtasks.length}
              isManualSort={isManualSort}
              lists={lists}
              isExpanded={expandedSubtaskId === subtask.id}
              onToggleExpand={onToggleExpand}
              onToggleComplete={onToggleComplete}
              onToggleStarred={onToggleStarred}
              onUpdateTask={onUpdateTask}
              onMoveTaskToList={onMoveTaskToList}
              onDeleteTask={onDeleteTask}
              onOutdentTask={onOutdentTask}
              onMoveByOffset={handleMoveSubtaskByOffset}
              onRegisterDraftFlusher={onRegisterDraftFlusher}
            />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

interface SortableRootGroupProps {
  readonly item: TaskTreeItem;
  readonly index: number;
  readonly totalCount: number;
  readonly isManualSort: boolean;
  readonly previousRootId: string | null;
  readonly lists: readonly TaskListEntity[];
  readonly isRootExpanded: boolean;
  readonly expandedSubtaskId: string | null;
  readonly isAddingSubtask: boolean;
  readonly onStartAddSubtask: (taskId: string) => void;
  readonly onCancelAddSubtask: () => void;
  readonly onToggleExpand: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
  readonly onToggleStarred: (taskId: string) => void;
  readonly onUpdateTask: (taskId: string, patch: TaskUpdatePatch, now?: number) => void;
  readonly onMoveTaskToList: (taskId: string, targetListId: string) => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onAddSubtask: (parentId: string, title: string) => void;
  readonly onIndentTask: (taskId: string, targetParentId: string) => void;
  readonly onOutdentTask: (taskId: string) => void;
  readonly onMoveRootByOffset: (taskId: string, delta: -1 | 1) => void;
  readonly onReorderTasks: (parentId: string | null, orderedTaskIds: readonly string[]) => void;
  readonly onDraggingChange?: (isDragging: boolean) => void;
  readonly onRegisterDraftFlusher?: RegisterDraftFlusher;
}

function SortableRootGroup({
  item,
  index,
  totalCount,
  isManualSort,
  previousRootId,
  lists,
  isRootExpanded,
  expandedSubtaskId,
  isAddingSubtask,
  onStartAddSubtask,
  onCancelAddSubtask,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
  onAddSubtask,
  onIndentTask,
  onOutdentTask,
  onMoveRootByOffset,
  onReorderTasks,
  onDraggingChange,
  onRegisterDraftFlusher,
}: SortableRootGroupProps): ReactElement {
  const addSubtaskButtonRef = useRef<HTMLButtonElement>(null);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.task.id,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  // The reducer enforces a 1-level hierarchy, so a task with ANY subtask (visible,
  // completed or hidden by search) cannot be indented.
  const canIndent =
    !item.task.isCompleted && previousRootId !== null && item.totalSubtaskCount === 0;

  const handleCloseAddSubtask = () => {
    onCancelAddSubtask();
    addSubtaskButtonRef.current?.focus();
  };

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`task-tree-group ${isDragging ? "dragging" : ""}`}
    >
      <TaskItem
        as="div"
        task={item.task}
        lists={lists}
        isExpanded={isRootExpanded}
        canAddSubtask={!item.task.isCompleted}
        addSubtaskButtonRef={addSubtaskButtonRef}
        onStartAddSubtask={onStartAddSubtask}
        canIndent={canIndent}
        onIndent={previousRootId ? () => onIndentTask(item.task.id, previousRootId) : undefined}
        canMoveUp={isRootExpanded && isManualSort && index > 0}
        onMoveUp={
          isRootExpanded && isManualSort ? () => onMoveRootByOffset(item.task.id, -1) : undefined
        }
        canMoveDown={isRootExpanded && isManualSort && index < totalCount - 1}
        onMoveDown={
          isRootExpanded && isManualSort ? () => onMoveRootByOffset(item.task.id, 1) : undefined
        }
        dragHandle={
          <button
            type="button"
            className="icon-button icon-button-sm drag-handle"
            aria-label={`Reorder task "${item.task.title}"`}
            title="Drag to reorder"
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon />
          </button>
        }
        onToggleExpand={onToggleExpand}
        onToggleComplete={onToggleComplete}
        onToggleStarred={onToggleStarred}
        onUpdateTask={onUpdateTask}
        onMoveTaskToList={onMoveTaskToList}
        onDeleteTask={onDeleteTask}
        onRegisterDraftFlusher={onRegisterDraftFlusher}
      />

      {isAddingSubtask ? (
        <AddSubtaskForm
          parentTitle={item.task.title}
          onSubmit={(title) => {
            onAddSubtask(item.task.id, title);
            handleCloseAddSubtask();
          }}
          onCancel={handleCloseAddSubtask}
        />
      ) : null}

      {item.subtasks.length > 0 ? (
        <SortableSubtaskList
          parentId={item.task.id}
          parentTitle={item.task.title}
          subtasks={item.subtasks}
          lists={lists}
          expandedSubtaskId={expandedSubtaskId}
          onToggleExpand={onToggleExpand}
          onToggleComplete={onToggleComplete}
          onToggleStarred={onToggleStarred}
          onUpdateTask={onUpdateTask}
          onMoveTaskToList={onMoveTaskToList}
          onDeleteTask={onDeleteTask}
          onOutdentTask={onOutdentTask}
          onReorderTasks={onReorderTasks}
          isManualSort={isManualSort}
          onDraggingChange={onDraggingChange}
          onRegisterDraftFlusher={onRegisterDraftFlusher}
        />
      ) : null}
    </li>
  );
}

export function TaskTreeList({
  items,
  lists,
  expandedTaskId,
  onToggleExpand,
  onToggleComplete,
  onToggleStarred,
  onUpdateTask,
  onMoveTaskToList,
  onDeleteTask,
  onAddSubtask,
  onIndentTask,
  onOutdentTask,
  onReorderTasks,
  isManualSort = true,
  onDraggingChange,
  onRegisterDraftFlusher,
}: TaskTreeListProps): ReactElement {
  const [addingSubtaskParentId, setAddingSubtaskParentId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      onDraggingChange?.(false);
    };
  }, [onDraggingChange]);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const rootIds = useMemo(() => items.map((item) => item.task.id), [items]);
  const rootTasks = useMemo(() => items.map((item) => item.task), [items]);
  const announcements = useMemo(() => createDragAnnouncements(rootTasks, "task"), [rootTasks]);

  const handleMoveRootByOffset = (taskId: string, delta: -1 | 1) => {
    const oldIndex = rootIds.indexOf(taskId);
    const newIndex = oldIndex + delta;
    if (oldIndex === -1 || newIndex < 0 || newIndex >= rootIds.length) {
      return;
    }
    onReorderTasks(null, arrayMove(rootIds, oldIndex, newIndex));
  };

  const handleRootDragStart = () => {
    onDraggingChange?.(true);
  };

  const handleRootDragCancel = () => {
    onDraggingChange?.(false);
  };

  const handleRootDragEnd = (event: DragEndEvent) => {
    onDraggingChange?.(false);
    const { active, over } = event;
    if (!over || active.id === over.id) {
      return;
    }

    const oldIndex = rootIds.indexOf(String(active.id));
    const newIndex = rootIds.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    onReorderTasks(null, arrayMove(rootIds, oldIndex, newIndex));
  };

  // Hoisted out of the `items.map` callback: arrows created inside it are new on every render, which
  // changes TaskItem's props and defeats the React Compiler's per-element memoization.
  const handleStartAddSubtask = (taskId: string) =>
    setAddingSubtaskParentId((prev) => (prev === taskId ? null : taskId));
  const handleCancelAddSubtask = () => setAddingSubtaskParentId(null);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{ announcements }}
      onDragStart={handleRootDragStart}
      onDragEnd={handleRootDragEnd}
      onDragCancel={handleRootDragCancel}
    >
      <SortableContext items={rootIds} strategy={verticalListSortingStrategy}>
        <ul className="task-list task-tree-list">
          {items.map((item, index) => (
            <SortableRootGroup
              key={item.task.id}
              item={item}
              index={index}
              totalCount={items.length}
              isManualSort={isManualSort}
              previousRootId={index > 0 ? items[index - 1].task.id : null}
              lists={lists}
              isRootExpanded={expandedTaskId === item.task.id}
              expandedSubtaskId={
                expandedTaskId !== null &&
                item.subtasks.some((subtask) => subtask.id === expandedTaskId)
                  ? expandedTaskId
                  : null
              }
              isAddingSubtask={addingSubtaskParentId === item.task.id}
              onStartAddSubtask={handleStartAddSubtask}
              onCancelAddSubtask={handleCancelAddSubtask}
              onToggleExpand={onToggleExpand}
              onToggleComplete={onToggleComplete}
              onToggleStarred={onToggleStarred}
              onUpdateTask={onUpdateTask}
              onMoveTaskToList={onMoveTaskToList}
              onDeleteTask={onDeleteTask}
              onAddSubtask={onAddSubtask}
              onIndentTask={onIndentTask}
              onOutdentTask={onOutdentTask}
              onMoveRootByOffset={handleMoveRootByOffset}
              onReorderTasks={onReorderTasks}
              onDraggingChange={onDraggingChange}
              onRegisterDraftFlusher={onRegisterDraftFlusher}
            />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}
