import type { Profiler as ProfilerComponent } from "react";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { TaskRepository } from "../storage/TaskRepository";
import type { RenderCounter } from "./fiberRenderCounter";

export type ScenarioName = "mount" | "search-typing" | "toggle-star" | "switch-list";

export interface ScenarioResult {
  readonly scenario: ScenarioName;
  /** Commits React produced while the scenario ran. */
  readonly commitCount: number;
  /** Component name → total renders over all commits (primary metric). */
  readonly totalRenders: Readonly<Record<string, number>>;
  /** Component name → renders per individual commit, in commit order. */
  readonly commitRenders: readonly Readonly<Record<string, number>>[];
  /** Component name → renders in the FIRST commit only (the urgent/input-visible one). */
  readonly firstCommitRenders: Readonly<Record<string, number>>;
  /** Sum of `<Profiler>` actualDuration in ms. Indicative only under jsdom. */
  readonly actualDurationMs: number;
  /** Duration of the first commit alone in ms. Indicative only under jsdom. */
  readonly firstCommitDurationMs: number;
}

export const SEARCH_INPUT_VALUES = ["b", "bu", "bud", "budg", "budge"] as const;
export const SWITCH_TARGET_LIST_TITLE = "Work";

export function createInMemoryRepository(snapshot: WorkspaceSnapshotV2): TaskRepository {
  return {
    load: () => Promise.resolve({ snapshot, source: "v2" }),
    save: (saved) => Promise.resolve({ snapshot: saved, notices: [] }),
    subscribe: () => () => {},
  };
}

function sumTallies(tallies: readonly Readonly<Record<string, number>>[]): Record<string, number> {
  const total: Record<string, number> = {};
  for (const tally of tallies) {
    for (const [name, count] of Object.entries(tally)) {
      total[name] = (total[name] ?? 0) + count;
    }
  }
  return total;
}

function getRenderCounter(): RenderCounter {
  const counter = globalThis.__PERF_RENDER_COUNTER__;
  if (!counter) {
    throw new Error("Render counter missing: run the harness with `pnpm perf`.");
  }
  return counter;
}

/**
 * Returns a runner that executes each scenario on a freshly mounted `<App>`.
 * The render counter must already be installed by `src/perf/setup.ts`.
 */
export async function createScenarioRunner(
  snapshot: WorkspaceSnapshotV2,
): Promise<(scenario: ScenarioName) => Promise<ScenarioResult>> {
  const counter = getRenderCounter();

  const { Profiler } = await import("react");
  const { render, screen, fireEvent, act } = await import("@testing-library/react");
  const { default: App } = await import("../App");

  const run = async (scenario: ScenarioName): Promise<ScenarioResult> => {
    const profilerDurations: number[] = [];
    const ProfilerRoot: typeof ProfilerComponent = Profiler;

    counter.start();
    let view: ReturnType<typeof render> | null = null;
    try {
      await act(async () => {
        view = render(
          <ProfilerRoot
            id="app"
            onRender={(_id, _phase, actualDuration) => {
              profilerDurations.push(actualDuration);
            }}
          >
            <App repository={createInMemoryRepository(snapshot)} />
          </ProfilerRoot>,
        );
      });
      await screen.findByLabelText("New task text");

      if (scenario === "mount") {
        // Mount + hydration commits are exactly what was recorded above.
      } else {
        // Drop the mount commits; only the scenario's own commits are measured.
        counter.start();
        profilerDurations.length = 0;

        if (scenario === "search-typing") {
          const input = screen.getByRole("searchbox", { name: "Search tasks" });
          for (const value of SEARCH_INPUT_VALUES) {
            fireEvent.change(input, { target: { value } });
          }
        } else if (scenario === "toggle-star") {
          fireEvent.click(screen.getAllByRole("button", { name: /^Star task "/ })[0]);
        } else {
          const target = screen
            .getAllByRole("button")
            .find((button) => button.textContent?.startsWith(SWITCH_TARGET_LIST_TITLE));
          if (!target) {
            throw new Error(`Sidebar entry "${SWITCH_TARGET_LIST_TITLE}" not found`);
          }
          fireEvent.click(target);
        }
      }

      const commits = counter.stop();
      return {
        scenario,
        commitCount: commits.length,
        totalRenders: sumTallies(commits),
        commitRenders: commits,
        firstCommitRenders: commits[0] ?? {},
        actualDurationMs: profilerDurations.reduce((sum, value) => sum + value, 0),
        firstCommitDurationMs: profilerDurations[0] ?? 0,
      };
    } finally {
      (view as ReturnType<typeof render> | null)?.unmount();
    }
  };

  return run;
}

const REPORTED_COMPONENTS = [
  "App",
  "Header",
  "Sidebar",
  "TaskList",
  "TaskTreeList",
  "SortableRootGroup",
  "SortableSubtaskItem",
  "TaskItem",
  "CompletedSection",
  "AddTaskForm",
] as const;

export function formatReport(results: readonly ScenarioResult[]): string {
  const lines = [
    "| scenario | commits | " +
      REPORTED_COMPONENTS.join(" | ") +
      " | all components | actualDuration ms (indicative) | first-commit ms |",
    "|" + "---|".repeat(REPORTED_COMPONENTS.length + 5),
  ];
  for (const result of results) {
    const cells = REPORTED_COMPONENTS.map((name) => String(result.totalRenders[name] ?? 0));
    const all = Object.values(result.totalRenders).reduce((sum, value) => sum + value, 0);
    lines.push(
      `| ${result.scenario} | ${result.commitCount} | ${cells.join(" | ")} | ${all} | ` +
        `${result.actualDurationMs.toFixed(1)} | ${result.firstCommitDurationMs.toFixed(1)} |`,
    );
  }
  lines.push("", "First-commit renders (urgent commit only):");
  for (const result of results) {
    const parts = REPORTED_COMPONENTS.map(
      (name) => `${name}=${result.firstCommitRenders[name] ?? 0}`,
    );
    lines.push(`- ${result.scenario}: ${parts.join(", ")}`);
  }
  lines.push("", "TaskItem renders per commit, in commit order:");
  for (const result of results) {
    const perCommit = result.commitRenders.map((tally) => tally["TaskItem"] ?? 0);
    lines.push(`- ${result.scenario}: [${perCommit.join(", ")}]`);
  }
  return lines.join("\n");
}
