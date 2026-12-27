import type { ReactElement, RefObject } from "react";
import type { PruningPolicy, PruningPreview } from "../../domain/pruning";
import { pluralize } from "../../utils/pluralize";
import { PRUNING_DAY_PRESETS, PRUNING_GROUP_PRESETS, buildPresetOptions } from "./shared";

export interface CleanupSectionProps {
  readonly pruningPolicy: PruningPolicy;
  readonly pruningPreview: PruningPreview;
  readonly canPrune: boolean;
  readonly pruningModeSelectRef: RefObject<HTMLSelectElement | null>;
  readonly onPruningModeChange: (mode: string) => void;
  readonly onPruningDaysChange: (days: number) => void;
  readonly onPruningGroupsChange: (maxCompletedGroups: number) => void;
  readonly onPruneNow: () => void;
}

export function CleanupSection({
  pruningPolicy,
  pruningPreview,
  canPrune,
  pruningModeSelectRef,
  onPruningModeChange,
  onPruningDaysChange,
  onPruningGroupsChange,
  onPruneNow,
}: CleanupSectionProps): ReactElement {
  return (
    <section className="settings-modal-section" aria-labelledby="settings-cleanup-heading">
      <h3 id="settings-cleanup-heading">Cleanup</h3>
      <p className="settings-section-note">
        Assist-only pruning for completed task groups across all lists. Tasks are never removed
        automatically, and pruning supports one-click Undo.
      </p>

      <div className="settings-row">
        <label htmlFor="settings-pruning-mode-select">Pruning rule</label>
        <select
          ref={pruningModeSelectRef}
          id="settings-pruning-mode-select"
          className="settings-select"
          value={pruningPolicy.mode}
          onChange={(event) => onPruningModeChange(event.target.value)}
        >
          <option value="off">Off</option>
          <option value="olderThanDays">Older than N days</option>
          <option value="keepLatest">Keep latest N completed groups</option>
        </select>
      </div>

      {pruningPolicy.mode === "olderThanDays" ? (
        <div className="settings-row">
          <label htmlFor="settings-pruning-days-select">Age threshold</label>
          <select
            id="settings-pruning-days-select"
            className="settings-select"
            value={pruningPolicy.days}
            onChange={(event) => onPruningDaysChange(Number(event.target.value))}
          >
            {buildPresetOptions(PRUNING_DAY_PRESETS, pruningPolicy.days).map((days) => (
              <option key={days} value={days}>
                {days} {pluralize(days, "day")}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {pruningPolicy.mode === "keepLatest" ? (
        <div className="settings-row">
          <label htmlFor="settings-pruning-groups-select">Groups to keep</label>
          <select
            id="settings-pruning-groups-select"
            className="settings-select"
            value={pruningPolicy.maxCompletedGroups}
            onChange={(event) => onPruningGroupsChange(Number(event.target.value))}
          >
            {buildPresetOptions(PRUNING_GROUP_PRESETS, pruningPolicy.maxCompletedGroups).map(
              (groups) => (
                <option key={groups} value={groups}>
                  {groups} {pluralize(groups, "group")}
                </option>
              ),
            )}
          </select>
        </div>
      ) : null}

      <div className="settings-cleanup-preview">
        <p className="settings-section-note" aria-live="polite" aria-atomic="true">
          {pruningPolicy.mode === "off"
            ? "Choose a pruning rule above to preview completed tasks eligible for removal."
            : pruningPreview.eligibleTaskCount === 0
              ? "No completed tasks match the current cleanup rule."
              : `${pruningPreview.eligibleGroupCount} completed ${pluralize(pruningPreview.eligibleGroupCount, "group")} (${pruningPreview.eligibleTaskCount} ${pluralize(pruningPreview.eligibleTaskCount, "task")}) eligible for pruning.`}
        </p>
        {pruningPreview.protectedSubtaskCount > 0 ? (
          <p className="settings-protected-note">
            {pruningPreview.protectedSubtaskCount} completed{" "}
            {pluralize(pruningPreview.protectedSubtaskCount, "subtask")} under active parents or
            protected groups will not be pruned.
          </p>
        ) : null}
        <div>
          <button
            type="button"
            className="btn-secondary"
            onClick={onPruneNow}
            disabled={
              pruningPolicy.mode === "off" || pruningPreview.eligibleTaskCount === 0 || !canPrune
            }
          >
            Prune now
          </button>
        </div>
      </div>
    </section>
  );
}
