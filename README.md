# google-tasks-clone

> A Google Tasks clone engineered with React 19.3, TypeScript 7, Vite+ (`vp`), and a Material Design 3 interface, featuring a pure domain reducer, 1-level subtasks, timezone-safe due dates, accessible drag-and-drop reordering, and a pluggable asynchronous `TaskRepository` architecture.

**Inception (First Commit):** `2025-04-08` • **Batch / Horizon:** `2025–2026` • **Architecture Domain:** `Frontend State Management / Productivity Clone`

---

## 📌 Architecture & Overview

`google-tasks-clone` is a client-side Single Page Application (SPA) reproducing the core Google Tasks workflow without heavy UI component frameworks. Domain logic, runtime schema validation, and persistence contracts are strictly decoupled from React components so the storage backend can be swapped (e.g., from `localStorage` to IndexedDB + `BroadcastChannel` + JSON Import/Export) without rewriting state transitions or UI code.

- **Key Patterns:**
  - **Pure Domain & Reducer Core (`src/domain/`):** `workspaceReducer` enforces list/task invariants (last-list deletion guard, 1-level subtask depth, cascading completion/reopen rules, atomic parent+subtask deletion and cross-list moves, single-step undo snapshots).
  - **Runtime Schema Validation & Automatic Migration (`src/domain/schema.ts`):** Untrusted storage payloads are validated with explicit type guards (zero unsafe `as` casts), and legacy v1 `gugleTascTasks` arrays are automatically migrated on load.
  - **Pluggable Async Persistence (`src/storage/TaskRepository.ts`):** `useWorkspace` coordinates async hydration, typed `StorageError` recovery banners, and cross-tab `storage` synchronization behind an IndexedDB-ready `TaskRepository` interface.
  - **Timezone-Safe Local Calendar Dates (`src/domain/calendarDate.ts`):** Due dates use local `YYYY-MM-DD` strings rather than UTC timestamps to prevent timezone off-by-one shifts. `CalendarDate` is a branded type: a plain `string` does not compile where one is expected, and values come from `isCalendarDate()` (type guard), `toCalendarDate(Date)` or the validating constructor `calendarDate("YYYY-MM-DD")`, which throws on impossible dates.
  - **Shared Clock & Stable Render Inputs:** `useToday` (`src/hooks/useToday.ts`) is the single "today" source (one midnight timer shared by all subscribers, re-checked on `visibilitychange` and `focus`); `useMediaQuery` (`src/hooks/useMediaQuery.ts`) drives the mobile drawer; `stableListGroups` (`src/domain/stableListGroups.ts`) keeps unchanged per-list task groups referentially stable between renders, so memoized list components can skip them.
  - **Material Design 3 & Anti-FOUC Theming:** Native CSS custom properties in `src/styles/tokens.css` paired with an inline blocking `<head>` script in `index.html` and a hardened `useTheme` hook (`light` | `dark` | `system`).

### Component Hierarchy & Data Flow

```
┌──────────────────────────────────────────────────────────────────────┐
│                               App.tsx                                │
│  - useTheme()        (light / dark / system + cross-tab sync)        │
│  - useWorkspace()    (workspaceReducer + async TaskRepository)       │
│  - View & Search     (active list, Starred view, global search)      │
└───────┬──────────────────────────┬───────────────────────┬───────────┘
        │                          │                       │
        ▼                          ▼                       ▼
┌────────────────┐      ┌──────────────────────┐   ┌───────────────────┐
│   Header.tsx   │      │     Sidebar.tsx      │   │ UndoSnackbar.tsx  │
│ - Global Search│      │ - Starred Counter    │   │ - <output> live   │
│ - Theme Select │      │ - Lists CRUD & Guard │   │ - Auto-dismiss    │
└────────────────┘      └──────────────────────┘   └───────────────────┘
                                   │
                                   ▼
                ┌──────────────────────────────────────┐
                │            Task Workspace            │
                ├──────────────────────────────────────┤
                │ - AddTaskForm.tsx  (isolated input)  │
                │ - TaskTreeList.tsx (@dnd-kit + subs) │
                │ - TaskList.tsx     (Starred/Search)  │
                │ - TaskItem.tsx     (TaskDetailsEditor│
                │   notes, CalendarDate, move to list) │
                │ - CompletedSection (collapsible)     │
                └──────────────────────────────────────┘
                                   │
                                   ▼
                ┌──────────────────────────────────────┐
                │   TaskRepository (async contract)    │
                │   └─ LocalStorageTaskRepository      │
                │      (v1→v2 migration, cross-tab,    │
                │       typed StorageError mapping)    │
                └──────────────────────────────────────┘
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
- **Sorting & Accessible Reordering:** Per-list sorting (`My order`, `Date`, `Title`) plus pointer and keyboard drag-and-drop reordering (`@dnd-kit`) for both root tasks and subtasks.
- **Global Search:** Live case-insensitive search across all lists matching task titles and notes, preserving subtask and list context badges.
- **Completed Section & Undo Snackbar:** Collapsible `Completed (N)` section preserving parent/subtask hierarchy (plus parent context badges for completed subtasks of open parents), single-click cascading restore, and `Delete all completed`, paired with an accessible `<output>` Undo Snackbar. Undo is single-step and covers task and list deletion, completion, `Delete all completed`, move to another list, indent, outdent, and a drag reorder that implicitly switches a list from `Date`/`Title` to `My order`. The auto-hide timer (5 s) does not run while the pointer is over the snackbar or keyboard focus is inside it.
- **Extensibility Roadmap:** The async `TaskRepository` interface and `parseWorkspaceSnapshotV2` runtime validator allow drop-in future support for an `IndexedDbTaskRepository`, `BroadcastChannel` multi-tab sync, validated JSON Import/Export, and optional offline PWA caching.

### ⌨️ Keyboard Shortcuts

| Context                       | Shortcut                            | Action                                                                                                                                                                         |
| ----------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Active root task row          | `Ctrl + ]` / `Cmd + ]`              | Indent task into a subtask under the previous root task. Not available (and the Indent button is hidden) for the first root task, completed tasks and tasks that have subtasks |
| Active subtask row            | `Ctrl + [` / `Cmd + [`              | Promote subtask back to top-level task                                                                                                                                         |
| Task details editor           | `Escape` / `Enter` (title field)    | Close the editor **and save** the changes (autosave, the only button is `Done`)                                                                                                |
| List and subtask inline forms | `Enter` / `Escape`                  | Create or rename / cancel without saving                                                                                                                                       |
| Sidebar drawer (mobile)       | `Escape`                            | Close the drawer and return focus to the menu button                                                                                                                           |
| Reorder drag handle           | `Space` then `↑` / `↓` then `Space` | Pick up, move, and drop task or subtask                                                                                                                                        |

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

| Storage Key                                        | Format                                 | Description                                                                                                                                         |
| -------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `googleTasksClone.workspace.v2`                    | `WorkspaceSnapshotV2` (JSON)           | Validated v2 lists and tasks workspace.                                                                                                             |
| `gugleTascTasks`                                   | `LegacyTaskV1[]` (JSON)                | Legacy v1 task array, automatically migrated to v2 on first load.                                                                                   |
| `themePreference`                                  | `"light"` \| `"dark"` \| `"system"`    | User theme preference synced across tabs and OS preferences.                                                                                        |
| `googleTasksClone.workspace.v2.backup-<timestamp>` | Raw string (the unreadable v2 payload) | Copy of a v2 payload that failed validation, written before it is replaced by a fresh or migrated workspace. `<timestamp>` is `Date.now()` at load. |

#### Load Safety (`src/storage/LocalStorageTaskRepository.ts`, `src/hooks/useWorkspace.ts`)

- **Unreadable payload:** the raw text is copied to a backup key before the fallback workspace is saved over it. If the backup cannot be written, the original is left untouched and persistence is disabled for the session.
- **Newer schema version:** a payload written by a newer version of the app (e.g. after a deploy rollback) is never overwritten: the session starts from a fresh workspace (one default `My Tasks` list, no tasks), shows a warning and does not save (persistence is disabled).
- **Failed load:** `load()` is attempted 3 times (initial try plus retries after 250 ms and 500 ms). If all fail, the stored data is left untouched, a warning is shown and persistence is disabled for the session.

> **Known limitation: multi-tab editing.** Tabs stay in sync through `storage` events, but every save writes the whole workspace snapshot under a single key (last-writer-wins, no merge). If two tabs edit concurrently, the later write replaces the earlier one and a change can be lost. The open details editor no longer overwrites remote edits to fields you did not touch (see Task Details above). The remaining whole-snapshot case is tracked in [#8](https://github.com/fabogit/showcase-google-tasks-clone/issues/8) (field-level three-way merge, no tombstones).
>
> **Other known limitations**
>
> - Reopening a parent only reopens subtasks stamped with that completion's exact `completedAt`. A subtask closed by an _earlier_ cascade (e.g. parent completed, one subtask reopened, parent completed again) keeps the older timestamp, so it stays completed when the parent is reopened.
> - Backup keys (`googleTasksClone.workspace.v2.backup-<timestamp>`) are never deleted by the app; remove them by hand from the browser storage if they pile up.
> - The "last visited list" used for tasks created from the Starred view lives in memory only: it is lost on reload and the first list is used.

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

# Performance benchmarks (reducer, selectors, persistence, render counts): they print timing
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

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request and on pushes to `main` and `develop`: `pnpm install --frozen-lockfile`, `pnpm fmt:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`. Third-party actions are pinned by commit SHA and the workflow has read-only `contents` permission. `pnpm perf` and `pnpm test:coverage` are not run in CI.

### Security Headers & Deployment

[`public/_headers`](public/_headers) is copied to `dist/` by the build and sets, for every path: `Content-Security-Policy` (`default-src 'self'`; `script-src 'self'` plus the SHA-256 hash of the inline theme script; `object-src`, `base-uri` and `form-action` `'none'`; `frame-ancestors 'none'`), `Strict-Transport-Security: max-age=31536000` (no `includeSubDomains` or `preload`), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and `Permissions-Policy`. It also sets `Cache-Control` (`/index.html` revalidates, `/assets/*` is immutable). The file format is the one read by Netlify and Cloudflare Pages; the repository has no deploy configuration, so other hosts must set the same headers themselves.

> **If you edit the inline `<script>` in `index.html`** (the anti-FOUC theme script), its hash changes and the browser will block it. Replace the `sha256-…` value in `script-src` of `public/_headers`. `src/deploy/securityHeaders.test.ts` fails with the expected value when the hash is stale. The test hashes the source `index.html`, so it must be pointed at `dist/index.html` if a build step ever rewrites the inline script.

---

## 📄 License & Author

Developed by [@fabogit](https://github.com/fabogit).
