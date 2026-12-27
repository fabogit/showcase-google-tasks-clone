# google-tasks-clone

> A Google Tasks clone engineered with React 19.3, TypeScript 7, Vite+ (`vp`), and a Material Design 3 interface, featuring a pure domain reducer, 1-level subtasks, timezone-safe due dates, accessible drag-and-drop reordering, and a pluggable asynchronous `TaskRepository` architecture.

**Inception (First Commit):** `2025-04-08` • **Batch / Horizon:** `2025–2026` • **Architecture Domain:** `Frontend State Management / Productivity Clone`

---

## 📌 Architecture & Overview

`google-tasks-clone` is a client-side Single Page Application (SPA) reproducing the core Google Tasks workflow without heavy UI component frameworks. Domain logic, runtime schema validation, and persistence contracts are strictly decoupled from React components so the storage backend can be swapped (e.g., from `localStorage` to IndexedDB + `BroadcastChannel`) without rewriting state transitions or UI code.

- **Key Patterns:**
  - **Pure Domain & Reducer Core (`src/domain/`):** `workspaceReducer` enforces list/task invariants (last-list deletion guard, 1-level subtask depth, cascading completion/reopen rules, atomic parent+subtask deletion and cross-list moves, single-step undo snapshots).
  - **Runtime Schema Validation & Recovery (`src/domain/schema.ts`):** Untrusted storage payloads are validated with explicit type guards (zero unsafe `as` casts); unreadable v2 payloads are backed up before initializing a fresh workspace.
  - **Pluggable Async Persistence (`src/storage/TaskRepository.ts`):** `useWorkspace` coordinates async hydration, typed `StorageError` recovery banners, and cross-tab `storage` synchronization behind an IndexedDB-ready `TaskRepository` interface.
  - **Cross-Tab Three-Way Merge (`src/domain/workspaceMerge.ts`):** `mergeWorkspaces(base, local, remote)` is a pure, symmetric field-level merge that repairs the invariants a merge can break and always returns a snapshot that passes `parseWorkspaceSnapshotV2`. `LocalStorageTaskRepository.save()` uses it as a read-merge-write, and `useWorkspace` uses it for remote events. Rules: [Cross-tab merge](#cross-tab-merge-rules).
  - **Timezone-Safe Local Calendar Dates (`src/domain/calendarDate.ts`):** Due dates use local `YYYY-MM-DD` strings rather than UTC timestamps to prevent timezone off-by-one shifts. `CalendarDate` is a branded type: a plain `string` does not compile where one is expected, and values come from `isCalendarDate()` (type guard), `toCalendarDate(Date)` or the validating constructor `calendarDate("YYYY-MM-DD")`, which throws on impossible dates.
  - **Shared Clock & Stable Render Inputs:** `useToday` (`src/hooks/useToday.ts`) is the single "today" source (one midnight timer shared by all subscribers, re-checked on `visibilitychange` and `focus`); `useMediaQuery` (`src/hooks/useMediaQuery.ts`) drives both the responsive sidebar (`52.5rem`) and `AssistantDrawer` overlay (`68.75rem`) breakpoints synchronized in `rem` (`src/utils/breakpoints.ts`), while desktop supports a collapsible sidebar and a shared `60rem` workspace card max-width (`--workspace-card-max-width`) under a W3C hybrid `rem` styling policy; `stableListGroups` (`src/domain/stableListGroups.ts`) keeps unchanged per-list task groups referentially stable between renders, so memoized list components can skip them.
  - **Material Design 3 & Anti-FOUC Theming:** Native CSS custom properties in `src/styles/tokens.css` paired with an inline blocking `<head>` script in `index.html` and a hardened `useTheme` hook (`light` | `dark` | `system`).

### Component Hierarchy & Data Flow

```
┌──────────────────────────────────────────────────────────────────────┐
│                               App.tsx                                │
│  - useTheme()        (light / dark / system + cross-tab sync)        │
│  - usePruningPolicy()(assist-only cleanup policy + cross-tab sync)   │
│  - useAiSettings()   (non-secret AI prefs + cross-tab sync)          │
│  - useWorkspace()    (workspaceReducer + async TaskRepository)       │
│  - View & Search     (active list, Starred view, global search)      │
└───────┬──────────────────────────┬───────────────────────┬───────────┘
        │                          │                       │
        ▼                          ▼                       ▼
┌────────────────┐      ┌──────────────────────┐   ┌───────────────────┐
│   Header.tsx   │      │     Sidebar.tsx      │   │ UndoSnackbar.tsx  │
│ - Global Search│      │ - Starred Counter    │   │ - <output> live   │
│ - Theme Select │      │ - Lists CRUD & Guard │   │ - Auto-dismiss    │
│ - AI Drawer Btn│      └──────────────────────┘   └───────────────────┘
│ - Settings Btn │                 │
└───────┬────────┘                 ▼
        │       ┌──────────────────────────────────────┐
        │       │            Task Workspace            │
        │       ├──────────────────────────────────────┤
        │       │ - AddTaskForm.tsx  (isolated input)  │
        │       │ - TaskTreeList.tsx (@dnd-kit + subs) │
        │       │ - TaskList.tsx     (Starred/Search)  │
        │       │ - TaskItem.tsx     (TaskDetailsEditor│
        │       │   notes, CalendarDate, move to list) │
        │       │ - CompletedSection (collapsible)     │
        │       └──────────────────────────────────────┘
        ▼                          │
┌────────────────┐                 ▼
│SettingsModal   │      ┌──────────────────────────────────────┐
│(React.lazy)    │      │   TaskRepository (async contract)    │
│- Appearance    │      │   └─ LocalStorageTaskRepository      │
│- Data & Backup │─────▶│      (read-merge-write, collision-   │
│- Cleanup       │      │       safe backup, retention N = 3)  │
│- AI Assistant  │      └──────────────────────────────────────┘
│- Storage &     │
│  Maintenance   │
└────────────────┘
        │
        ▼  (React.lazy, unmounted when closed)
┌──────────────────────────────────────────────────────────────────────┐
│        AssistantDrawer.tsx  +  StagedDiffCard.tsx (async chunk)      │
│  - agentEngine.ts  (Two-Phase Function Calling loop)                 │
│  - geminiTransport.ts (lazy import("@google/genai/web"), store:false)│
└──────────────────────────────────────────────────────────────────────┘
```

---

## 🛠 Tech Stack

- **Runtime & UI:** [React](https://react.dev/) (`^19.3.1`), [React DOM](https://react.dev/) (`^19.3.1`)
- **Drag & Drop:** [`@dnd-kit/core`](https://dndkit.com/) (`^6.3.1`), `@dnd-kit/sortable` (`^10.0.0`), `@dnd-kit/utilities` (`^3.2.2`)
- **Unified Toolchain:** [Vite+](https://viteplus.dev/) (`vite-plus@^1.8.0` bundling Vite 8 / Rolldown, Vitest 5, Oxlint, Oxfmt), `@vitejs/plugin-react` (`^6.3.0`)
- **Language & Type Checking:** [TypeScript](https://www.typescriptlang.org/) (`^7.0.2`), `oxlint-tsgolint` (`^7.0.2009`), `@types/react` (`^19.3.2`), `@types/react-dom` (`^19.3.0`)
- **Testing:** Vitest (`vp test`), [`@testing-library/react`](https://testing-library.com/) (`^16.3.3`), `@testing-library/jest-dom` (`^8.0.0`), `@testing-library/user-event` (`^14.6.13`), `@testing-library/dom` (`^10.4.0`), `jsdom` (`^31.0.1`), `@vitest/coverage-v8` (pinned **exactly** to `5.1.1`: it must match the `vitest` override in `pnpm-workspace.yaml`, so update both together)
- **React Compiler (experimental, `[TECHNICAL DEBT]`):** native Rust port through `oxc-transform-react` (pinned **exactly** to `0.156.0`, enabled with `react({ compiler: true })` in `vite.config.ts`). See [React Compiler](#react-compiler-experimental) below.
- **ID Generation:** Native Web Crypto `createId()` (`src/utils/id.ts`, `crypto.randomUUID()` with RFC 4122 v4 `crypto.getRandomValues()` fallback)
- **Package Manager:** [pnpm](https://pnpm.io/) (`pnpm-workspace.yaml` with Vite+ core/vitest overrides)

---

## ✨ Features & Interfaces

- **Multiple Task Lists:** Create, rename inline, switch, and delete lists (enforcing that at least one list always remains), with active task counter badges.
- **Task Details & Due Dates:** Expandable inline editor (`TaskDetailsEditor`) for title, notes/details preview, `Today` / `Tomorrow` / date-picker / `Clear` controls with overdue/today/tomorrow visual chips, and moving tasks across lists. Edits are autosaved: on blur, when the editor closes (`Done`, `Escape`, re-clicking Edit, opening another task) and when the page is hidden (`visibilitychange`). Only the fields you changed (title, notes) are written, so an edit made to the other field in another tab is kept; if you changed the same field, your draft wins. If the task is deleted in another tab while its editor is open, the deletion wins: a warning banner reports the discarded changes and offers a `Copy` button to recover them (the draft lives in memory until the banner is dismissed). The "today" / "overdue" labels refresh at local midnight and when the tab regains visibility or focus.
- **Input Length Limits:** Task title 1024, task notes 8192 and list title 1024 characters (`src/domain/types.ts`), enforced both by the inputs (`maxLength`) and by the reducer. Values already stored above a limit are kept, not truncated: an edit may shorten them but cannot make them longer.
- **Starred View:** Toggle star status on any active task, view aggregated active starred tasks with list-origin badges, and create starred tasks directly from the `Starred` view. A task created there goes to the last list visited in the current session (the first list if none was visited or it was deleted).
- **1-Level Subtasks & Hierarchy Controls:** Inline subtask creation under root tasks, indent and outdent actions with depth guards (a task that has subtasks, even completed or search-hidden ones, cannot be indented), and cascading completion/reopening between parent and subtasks. Reopening a parent reopens only the subtasks closed by its own completion cascade (same `completedAt`); subtasks completed earlier on their own stay completed.
- **Sorting & Accessible Reordering:** Per-list sorting (`My order`, `Date`, `Title`) plus pointer and keyboard drag-and-drop reordering (`@dnd-kit`, with custom task-title announcements) for both root tasks and subtasks, alongside single-pointer `Move up` / `Move down` controls inside `TaskDetailsEditor` in manual sort mode (WCAG 2.2 SC 2.5.7).
- **Global Search:** Live case-insensitive search across all lists matching task titles and notes, preserving subtask and list context badges.
- **Completed Section & Undo Snackbar:** Collapsible `Completed (N)` section preserving parent/subtask hierarchy (plus parent context badges for completed subtasks of open parents), single-click cascading restore, and `Delete all completed`, paired with an accessible `<output>` Undo Snackbar. Undo is single-step and covers task and list deletion, completion, `Delete all completed`, move to another list, indent, outdent, a drag reorder that implicitly switches a list from `Date`/`Title` to `My order`, JSON backup import (`REPLACE_WORKSPACE`), assisted completed-task pruning (`PRUNE_COMPLETED_TASKS`), and AI Assistant batch changes (`APPLY_BATCH_ACTIONS`). The auto-hide timer (5 s) does not run while the pointer is over the snackbar or keyboard focus is inside it.
- **AI Assistant (BYOK Gemini, Lazy-Loaded):** Accessible right-side drawer (`AssistantDrawer.tsx`, `Ctrl+J` / `Cmd+J`, or Header sparkles button) powered by a client-side Two-Phase Function Calling loop (`src/ai/agentEngine.ts`) and a stateless streaming transport (`src/ai/geminiTransport.ts`).
  - **Bring Your Own Key (No Mock Mode):** Configure a free-tier Gemini API key (created at `aistudio.google.com`) under **Settings → AI Assistant**. Requests go directly from the browser to `generativelanguage.googleapis.com` with `store: false` (no server-side conversation retention).
  - **Free Tier GA Models:** Choose between `gemini-helium` (default, balanced reasoning) and `gemini-3.5-flash-lite` (fast, lightweight).
  - **Key Storage & Security (`src/ai/keyStore.ts`):** Defaults to **Session** storage (`sessionStorage`, cleared when the tab closes). **Memory only** (RAM) and opt-in **Local storage** with bounded TTL (`24h` / `7d` / `30d`) are also supported. _Security note:_ client-side TTL in `localStorage` is operational hygiene to limit accidental persistence on shared machines, **not** protection against XSS attacks.
  - **Two-Phase Function Calling & Staged Diff Card:** Phase 1 runs read-only tools (`list_lists`, `get_tasks`, `search_tasks`, `get_overdue_and_upcoming`). Phase 2 proposes mutations via `propose_workspace_changes`, compiled and dry-run validated into an interactive `StagedDiffCard` with deterministic client-side action descriptions (the LLM cannot spoof confirmation labels), per-item checkboxes, risk badges (`Safe` / `Mutative` / `Destructive`), live optimistic concurrency re-validation against `workspaceSnapshot.updatedAt`, conflict highlighting, automatic in-flight turn abort on key clear/overwrite/revocation or workspace reset, and atomic `APPLY_BATCH_ACTIONS` commit (with pre-flush of active editor drafts and 1-click Undo via `UndoSnackbar`).
  - **Zero Initial Bundle Overhead:** `AssistantDrawer` is loaded strictly via `React.lazy` and stays unmounted when closed; `geminiTransport.ts` loads `@google/genai/web` via dynamic `import()`, keeping the initial entry chunk completely free of the AI engine and Gemini SDK.
- **Settings, Portability, Pruning & Storage Maintenance:** Lazy-loaded accessible `SettingsModal` (`React.lazy`, unmounted when closed) opened from the Header gear icon (`Appearance`, `Data & Backup`, `Cleanup`, `AI Assistant`, and `Storage & Maintenance`, built over `src/domain/portability.ts`, `src/domain/pruning.ts`, `src/ai/keyStore.ts`, and `src/storage/storageMaintenance.ts`). It auto-closes on **Confirm import** and **Prune now** so `UndoSnackbar` remains immediately visible and reachable.
  - **Data & Backup:** Exports the current workspace as a versioned schema v2 JSON envelope (`google-tasks-clone-backup-YYYY-MM-DD.json`, using local calendar date). Imports either a versioned v2 envelope or a raw `WorkspaceSnapshotV2` up to **4 MB**, **200 lists**, and **10,000 tasks** (byte length checked before UTF-8 encoding and again on encoded bytes); legacy v1 arrays, unknown formats, and newer schema versions are rejected. Every dropped, duplicated, promoted, reopened, or length-clamped entry is reported as an explicit warning in an inline pre-apply confirmation panel (no `window.confirm`). Importing stamps monotonic `updatedAt` timestamps so imported records converge cleanly across open tabs, resets `remotelyDeletedTasks`, and supports one-click Undo. Export remains available in read-only mode.
  - **Cleanup (Assisted Pruning):** Assist-only pruning for completed root task groups (`Off`, `Older than N days`, or `Keep latest N completed groups`, persisted under `googleTasksClone.pruningPolicy.v1`). Tasks are never removed automatically. Completed subtasks under active, missing, or protected parents are never eligible and are reported in the preview. `olderThanDays` evaluates each group atomically (`max(completedAt ?? updatedAt)`) using a strict `<` cutoff (`now - days * 86_400_000`). `keepLatest` is workspace-wide with deterministic tie-breaking. Pruning enforces all hierarchy invariants inside the reducer (rejecting partial child pruning and cascading defensively) and supports one-click Undo.
  - **Storage & Maintenance:** Shows approximate UTF-8 `localStorage` usage per key category (excluding browser HTTP cache), lists recovery backups newest-first with **Download** (sanitized `.json` filename) and **Delete** actions plus **Delete all backups**, enforces read-only safety when persistence is disabled (keeping **Export JSON** and **Download** enabled), and provides a cross-tab-safe **Reset all data** flow with an in-app confirmation panel.
- **Extensibility Roadmap:** Concurrent edits from several tabs are already merged on `localStorage` (schema stays v2, no tombstones; see [Cross-tab merge](#cross-tab-merge-rules)). The async `TaskRepository` interface and `parseWorkspaceSnapshotV2` runtime validator allow drop-in future support for an `IndexedDbTaskRepository`, `BroadcastChannel` and Web Locks (tracked in [#14](https://github.com/fabogit/showcase-google-tasks-clone/issues/14), only if the measured size or save cost demands it), and optional offline PWA caching.

### ⌨️ Keyboard Shortcuts

| Context                       | Shortcut                            | Action                                                                                                                                                                                                                             |
| ----------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active root task row          | `Ctrl + ]` / `Cmd + ]`              | Indent task into a subtask under the previous root task. Not available (and the Indent button is hidden) for the first root task, completed tasks and tasks that have subtasks                                                     |
| Active subtask row            | `Ctrl + [` / `Cmd + [`              | Promote subtask back to top-level task                                                                                                                                                                                             |
| Task details editor           | `Escape` / `Enter` (title field)    | Close the editor **and save** the changes (autosave, the only button is `Done`)                                                                                                                                                    |
| List and subtask inline forms | `Enter` / `Escape`                  | Create or rename / cancel without saving                                                                                                                                                                                           |
| Sidebar drawer (mobile)       | `Escape`                            | Close the drawer and return focus to the menu button                                                                                                                                                                               |
| AI Assistant drawer           | `Ctrl + J` / `Cmd + J`              | Toggle the AI Assistant drawer (ignored while Settings modal is open)                                                                                                                                                              |
| AI Assistant drawer (open)    | `Escape`                            | Close the AI Assistant drawer and return focus to the AI Assistant header button (ignored while Settings modal is open)                                                                                                            |
| Settings modal                | `Escape` / `Tab` / `Shift + Tab`    | Priority on `Escape`: close reset confirmation first (refocusing `Reset all data`), then close import preview (refocusing `Import JSON`), then close the dialog (returning focus to Settings); `Tab` cycles inside the dialog trap |
| Reorder drag handle           | `Space` then `↑` / `↓` then `Space` | Pick up, move, and drop task or subtask                                                                                                                                                                                            |

The indent and outdent shortcuts are ignored while the focus is in a text field.

### Data Models & Storage Schema

#### Core Entities (`src/domain/types.ts`)

```typescript
// Defined in src/domain/calendarDate.ts and imported by types.ts
export type CalendarDate = string & { readonly [calendarDateBrand]: true }; // Local YYYY-MM-DD, branded
export type SortMode = "manual" | "dueDate" | "title";

export interface TaskListEntity {
  readonly id: string;
  readonly title: string;
  readonly sortMode: SortMode;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TaskEntity {
  readonly id: string;
  readonly listId: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly notes: string;
  readonly dueDate: CalendarDate | null;
  readonly isCompleted: boolean;
  readonly isStarred: boolean;
  readonly position: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

export interface WorkspaceSnapshotV2 {
  readonly schemaVersion: 2;
  readonly lists: readonly TaskListEntity[];
  readonly tasks: readonly TaskEntity[];
  readonly updatedAt: number;
}
```

#### Browser Storage Keys

| Storage Key                                                    | Format                                                       | Description                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `googleTasksClone.workspace.v2`                                | `WorkspaceSnapshotV2` (JSON)                                 | Validated v2 lists and tasks workspace.                                                                                                                                                                        |
| `themePreference`                                              | `"light"` \| `"dark"` \| `"system"`                          | User theme preference synced across tabs and OS preferences (removed on reset, falling back to `"system"`).                                                                                                    |
| `googleTasksClone.pruningPolicy.v1`                            | `PruningPolicy` (JSON)                                       | Assist-only completed-task pruning rule (`off` \| `olderThanDays` \| `keepLatest`), synced across tabs (removed on reset, falling back to `"off"`).                                                            |
| `googleTasksClone.ai.settings.v1`                              | `AiSettings` (JSON)                                          | Non-secret AI Assistant preferences (`model`, `storageMode`, `localTtl`, `maxHistoryTurns` clamped `1..20`), synced across tabs (removed on reset).                                                            |
| `googleTasksClone.ai.apiKey.session.v1`                        | `{ v: 1, apiKey }` (`sessionStorage`)                        | Default BYOK Gemini API key storage cleared automatically when the browser tab closes (removed on clear/reset).                                                                                                |
| `googleTasksClone.ai.apiKey.local.v1`                          | `{ v: 1, apiKey, savedAt, expiresAt, ttl }` (`localStorage`) | Opt-in persistent BYOK Gemini API key with bounded TTL (`24h` \| `7d` \| `30d`). Operational hygiene only, not XSS protection (removed on clear/reset).                                                        |
| `googleTasksClone.workspace.v2.backup-<timestamp>[-<counter>]` | Raw string (the unreadable v2 payload)                       | Copy of a v2 payload that failed validation, written before it is replaced by a fresh workspace. Collision-safe numeric `-<counter>` suffix for same-millisecond writes; automatically pruned to keep `N = 3`. |

#### Load Safety (`src/storage/LocalStorageTaskRepository.ts`, `src/hooks/useWorkspace.ts`)

- **Unreadable payload:** the raw text is copied to a collision-safe backup key (`-<counter>` suffix on same-millisecond collisions) before the fallback workspace is saved over it. After a successful write, older backups are pruned best-effort so at most `N = 3` remain (the newly written backup is always preserved even if the system clock jumped backwards, and malformed keys sharing the prefix are pruned first). If the backup cannot be written or all collision probes are exhausted, the original is left untouched, existing backups are not pruned, and persistence is disabled for the session.
- **Newer schema version:** a payload written by a newer version of the app (e.g. after a deploy rollback) is never overwritten: the session starts from a fresh workspace (one default `My Tasks` list, no tasks), shows a warning and does not save (persistence is disabled).
- **Storage unavailable or access denied at load:** the session starts from a fresh workspace in memory, shows a warning and does not save (persistence is disabled), so that access coming back later cannot make the random initial workspace overwrite the real data.
- **Failed load:** `load()` is attempted 3 times (initial try plus retries after 250 ms and 500 ms). If all fail, the stored data is left untouched, a warning is shown and persistence is disabled for the session.
- **Same checks at save time:** `save()` re-reads the store first (see [Cross-tab merge](#cross-tab-merge-rules)). If another tab has since stored a newer schema version, it is not overwritten: the session shows a warning and persistence is disabled. If the stored text became unreadable, it is copied to a backup key before this tab's workspace replaces it, and if the backup fails nothing is written.

> **Known limitation: multi-tab editing.** Edits made in different tabs are merged instead of the last writer winning: a save merges the changes another tab stored since this tab last read the workspace (field-level three-way merge, no tombstones, schema stays v2), and a `storage` event is merged into what the tab shows. What can still surprise you is listed under [Cross-tab merge](#cross-tab-merge-rules): the conflict rules work on the whole task, not on a field's own timestamp; a deletion always wins; a completed parent can be reopened; and the merge trusts every tab's clock only when the same field is edited in two tabs. The open details editor does not overwrite remote edits to fields you did not touch (see Task Details above).
>
> **Other known limitations**
>
> - Reopening a parent only reopens subtasks stamped with that completion's exact `completedAt`. A subtask closed by an _earlier_ cascade (e.g. parent completed, one subtask reopened, parent completed again) keeps the older timestamp, so it stays completed when the parent is reopened.
> - The "last visited list" used for tasks created from the Starred view lives in memory only: it is lost on reload and the first list is used.

#### Cross-tab merge rules

Each tab remembers the last workspace it read from or wrote to `localStorage` (its _base_). `save()` re-reads the key: if the text is the one this tab last read or wrote it simply writes (no parsing, no merging); otherwise it merges `mergeWorkspaces(base, mine, stored)`, writes the result only if it differs from what is stored, and the tab adopts the merged workspace. A `storage` event is merged the same way, and a tab with nothing unsaved adopts the other tab's workspace as is and writes nothing, so two tabs never keep writing to each other. Events are checked against the current stored value, so a late event cannot roll a merge back. A session with persistence disabled does not merge and does not write: it only mirrors the store.

What wins:

- **A field changed in one tab wins** over the unchanged value in the other. Title, notes, due date and star are independent. Completion (`isCompleted` + `completedAt`) and placement (list + parent, with the position) are each chosen as one unit.
- **The same field changed in both tabs:** the task (or list) with the newer `updatedAt` wins; on an exact tie a stable comparison of the two values decides, so both tabs always pick the same one.
- **Deletions win over edits.** A task or list present in the base and missing in one tab is deleted, even if the other tab edited it. This includes a task moved out of a list that the other tab deleted: it disappears with the list.
- **Tasks added to a list deleted in another tab** are moved to the first list, and the banner says so (`N tasks in "Work", a list deleted in another tab, were moved to "My Tasks"`; it also appears when two tabs that both started from an empty store each had their own default list, in which case the destination is described as another list with the same name). The notice appears in the tab that performs the merge, which is not necessarily the one where the list was deleted. If two tabs delete different lists and no list would remain, one is kept, with a notice.
- **Undo** is cleared whenever another tab's change brings real content, even if the merge leaves what the tab shows untouched (for example your deletion wins over the other tab's edit): the undo step would otherwise restore a state that does not descend from what is now stored, and the next save could overwrite the other tab's change. A storage event whose content equals what this tab already knew, and a save that finds nothing to merge, leave it alone.
- **Repairs** after a merge (the result always passes `parseWorkspaceSnapshotV2`), in this order: a task whose list is gone goes to the first list; a subtask whose parent is gone becomes a top-level task; a task whose parent is itself a subtask (concurrent indents: chains and cycles included) becomes top-level; a subtask follows its parent's list; an active subtask under a completed parent **reopens the parent** (so open work is never hidden, as when loading); duplicate positions are renumbered. Tasks promoted or moved this way go to the end of their group.

Limits to know about:

- **Conflicts compare the whole task's `updatedAt`, not the field's.** Schema v2 has no per-field timestamps. If tab A edits a title at t=10, and tab B edits the title at t=5 and the notes at t=20, B's older title wins because B's task is newer.
- **Clock skew:** timestamps are used only when the same field is edited in both tabs, so a wrong clock cannot undo edits to other fields. But on such a conflict the tab whose clock is ahead always wins.
- **A completed parent can be reopened:** if one tab completes a task while another adds a subtask to it, the parent comes back open and the completion is lost.
- **Concurrent reorders are best effort:** the merged order may differ from both tabs' orders. Nothing is lost or duplicated.
- **If the stored data is wiped externally** (another tab, or "clear site data"), this tab writes its own copy again on the next change instead of treating the wipe as a deletion of everything. In-app **Reset all data** avoids this by writing a fresh v2 snapshot (with strictly newer `updatedAt`) through the serialized save queue before clearing backups, `themePreference`, `googleTasksClone.pruningPolicy.v1`, `googleTasksClone.ai.settings.v1`, and stored AI API keys, so other open tabs converge cleanly to the empty workspace, `"system"` theme, `"off"` pruning policy, and default unconfigured AI settings.

---

## 🚀 Getting Started

### Prerequisites

- **Node.js:** `>= 26.13.1` (pinned in [`.node-version`](.node-version) and `package.json#engines`)
- **Package Manager:** `pnpm` (`>= 12.23.0`, managed via `packageManager` / Corepack)

```bash
corepack enable pnpm
```

### Installation

```bash
git clone https://github.com/fabogit/showcase-google-tasks-clone.git
cd showcase-google-tasks-clone
pnpm install
```

### Development, Quality Checks & Build

```bash
# Start Vite+ local development server
pnpm dev

# Format, lint (Oxlint type-aware + jsx-a11y), and typecheck via Vite+
pnpm check

# Run formatting or linting individually
pnpm fmt
pnpm lint

# Run standalone TypeScript 7 project check
pnpm typecheck

# Run unit and integration test suites (Vitest)
pnpm test
pnpm test:watch

# Same suite with v8 coverage (text + HTML report in coverage/, no threshold enforced)
pnpm test:coverage

# Performance benchmarks (reducer, selectors, persistence incl. the read-merge-write save, render counts): they print timing
# tables and only assert sanity checks, never a time budget; not part of `pnpm test`
pnpm perf

# React Compiler bail-out check after upgrades: node scripts/react-compiler-diagnostics.mjs
# (see the React Compiler section below)

# Build production bundle to dist/ and preview locally
pnpm build
pnpm preview
```

#### React Compiler (experimental)

Components are auto-memoized by the native React Compiler (`oxc-transform-react`). Both oxc and
`@vitejs/plugin-react` label it experimental, so it is a **`[TECHNICAL DEBT]`** dependency:

- Pinned to an exact 0.x version (no caret). `@vitejs/plugin-react` declares a narrow peer range
  (`>=0.152 <0.157`); upgrade by hand and respect `minimumReleaseAge`.
- The dev-only "reset memo cache on HMR" option is unsupported by the Rust port: after a hot edit a stale
  memo cache can survive, so do a full reload when dev behaviour looks wrong. Production is unaffected.
- On every upgrade run `node scripts/react-compiler-diagnostics.mjs` (exits non-zero on any bail-out,
  diagnostic or if nothing is memoized), then `pnpm test`, `pnpm perf` and `pnpm build`.
- Rollback: set `compiler: false` (or remove it) in `vite.config.ts` and `vitest.perf.config.ts`; no source
  change is required because components do not depend on the compiler.

### Continuous Integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request and on pushes to `main` and `develop`: `pnpm install --frozen-lockfile`, `pnpm fmt:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm verify:dist-csp`. Third-party actions are pinned by commit SHA and the workflow has read-only `contents` permission. `pnpm perf` and `pnpm test:coverage` are not run in CI.

### Security Headers & Deployment

[`public/_headers`](public/_headers) is copied to `dist/` by the build and sets, for every path: `Content-Security-Policy` (`default-src 'self'`; `script-src 'self'` plus the SHA-256 hash of the inline theme script; `connect-src 'self' https://generativelanguage.googleapis.com`; `object-src`, `base-uri`, `frame-ancestors`, `frame-src`, `worker-src`, and `form-action` `'none'`), `Cross-Origin-Opener-Policy: same-origin`, `Strict-Transport-Security: max-age=31536000` (no `includeSubDomains` or `preload`), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and `Permissions-Policy`. It also sets `Cache-Control` (`/index.html` revalidates, `/assets/*` is immutable). The file format is the one read by Netlify and Cloudflare Pages; the repository has no deploy configuration, so other hosts must set the same headers themselves.

> **If you edit the inline `<script>` in `index.html`** (the anti-FOUC theme script), its hash changes and the browser will block it. Replace the `sha256-…` value in `script-src` of `public/_headers`. Both `src/deploy/securityHeaders.test.ts` (against source `index.html`) and post-build `pnpm verify:dist-csp` (`scripts/verify-dist-csp.mjs` against `dist/index.html` and `dist/_headers` in CI) fail with the expected value when the hash is stale.

### Release Versioning

- **Single Source of Truth:** `package.json#version` is the canonical application version (starting at `0.7.0` for Milestone M7). Client code under `src/` never imports `package.json`.
- **Build-Time Injection:** `vite.config.ts` validates `package.json#version` at Node config load time and exports `appBuildDefines` (shared with `vitest.perf.config.ts`) to inject `__APP_VERSION__` and `__APP_COMMIT_SHA__` via Vite `define`.
- **Commit SHA Precedence:** If `CF_PAGES_COMMIT_SHA` is set and non-blank, it is used directly (resolving to `null` if malformed rather than falling back to `git`). Only when `CF_PAGES_COMMIT_SHA` is unset or blank does the build query `git rev-parse --short=7 HEAD` (falling back to `null` if unavailable). Valid SHAs (`/^[0-9a-f]{7,40}$/i`) are normalized to 7 lowercase hex characters.
- **Display Location:** The formatted version metadata (`Version vX.Y.Z · <sha>` or `Version vX.Y.Z`) renders in the `SettingsModal` footer only (no `Header` clutter, unmounted when closed).
- **Release Workflow:** Bump `package.json#version` following SemVer inside the Release PR (`develop` → `main`). Create the annotated Git tag `vX.Y.Z` and corresponding GitHub Release only after the Release PR merges into `main`.

---

## 📄 License & Author

Developed by [@fabogit](https://github.com/fabogit).
