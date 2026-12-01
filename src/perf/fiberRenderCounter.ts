/**
 * Counts how many times each component actually rendered per commit.
 *
 * !! Depends on React INTERNALS, not public API !!
 * This is the only file in the repo that does. It installs a minimal fake of the React DevTools
 * global hook (`__REACT_DEVTOOLS_GLOBAL_HOOK__`) and walks the committed fiber tree using the
 * private fiber shape (`tag`, `flags`, `child`, `sibling`, `alternate`) and the numeric work tags
 * / `PerformedWork` flag below. It may break on any React upgrade; if render counts suddenly read
 * zero or look wrong after bumping React, fix it here first.
 *
 * Why not just `<Profiler>`: it reports one callback per commit, not per component.
 * Constraint: React reads the hook once at module load, so `installRenderCounter()` must run
 * BEFORE `react-dom` is first evaluated. `src/perf/setup.ts` (the perf-only vitest setup file)
 * does that; nothing imported before it may pull in React or Testing Library.
 */

type RenderTally = Record<string, number>;

interface Fiber {
  readonly tag: number;
  readonly type: unknown;
  readonly elementType: unknown;
  readonly flags: number;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly alternate: Fiber | null;
}

interface FiberRoot {
  readonly current: Fiber;
}

const FUNCTION_COMPONENT = 0;
const CLASS_COMPONENT = 1;
const FORWARD_REF = 11;
const SIMPLE_MEMO_COMPONENT = 15;
const PERFORMED_WORK = 0b1;

const COMPONENT_TAGS: ReadonlySet<number> = new Set([
  FUNCTION_COMPONENT,
  CLASS_COMPONENT,
  FORWARD_REF,
  SIMPLE_MEMO_COMPONENT,
]);

function resolveName(fiber: Fiber): string {
  const type = fiber.type ?? fiber.elementType;
  if (typeof type === "function") {
    const named = type as { displayName?: string; name?: string };
    return named.displayName || named.name || "Anonymous";
  }
  if (typeof type === "object" && type !== null) {
    const wrapped = type as { displayName?: string; render?: { name?: string } };
    return wrapped.displayName || wrapped.render?.name || "Anonymous";
  }
  return "Anonymous";
}

export interface RenderCounter {
  /** Starts a new recording window; clears previously collected commits. */
  start(): void;
  /** Stops recording and returns one tally (component name → render count) per commit. */
  stop(): readonly RenderTally[];
}

declare global {
  var __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown;
  var __PERF_RENDER_COUNTER__: RenderCounter | undefined;
}

export function installRenderCounter(): RenderCounter {
  let commits: RenderTally[] = [];
  let isRecording = false;

  const walk = (fiber: Fiber, previous: Fiber | null, tally: RenderTally): void => {
    if (COMPONENT_TAGS.has(fiber.tag) && (previous === null || fiber.flags & PERFORMED_WORK)) {
      const name = resolveName(fiber);
      tally[name] = (tally[name] ?? 0) + 1;
    }

    // Same child pointer as the previous tree means React bailed out of the whole subtree.
    if (previous !== null && fiber.child === previous.child) {
      return;
    }
    for (let child = fiber.child; child !== null; child = child.sibling) {
      walk(child, child.alternate, tally);
    }
  };

  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    checkDCE: () => {},
    onScheduleFiberRoot: () => {},
    onPostCommitFiberRoot: () => {},
    onCommitFiberUnmount: () => {},
    onCommitFiberRoot: (_rendererId: number, root: FiberRoot) => {
      if (!isRecording) {
        return;
      }
      const tally: RenderTally = {};
      walk(root.current, root.current.alternate, tally);
      commits.push(tally);
    },
  };

  const counter: RenderCounter = {
    start() {
      commits = [];
      isRecording = true;
    },
    stop() {
      isRecording = false;
      return commits;
    },
  };
  globalThis.__PERF_RENDER_COUNTER__ = counter;
  return counter;
}
