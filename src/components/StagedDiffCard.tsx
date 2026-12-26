import { useMemo, useState, type ReactElement } from "react";
import { validateChangePlan, type ChangePlan, type RiskTier } from "../ai/changePlan";
import type { WorkspaceSnapshotV2 } from "../domain/types";
import type { BatchableWorkspaceAction } from "../domain/workspaceReducer";

export interface StagedDiffCardProps {
  readonly plan: ChangePlan;
  readonly workspaceSnapshot: WorkspaceSnapshotV2;
  readonly isApplying?: boolean;
  readonly disabledReason?: string | null;
  readonly onApply: (selectedActions: readonly BatchableWorkspaceAction[], summary: string) => void;
  readonly onDiscard: () => void;
}

const RISK_LABEL: Readonly<Record<RiskTier, string>> = {
  SAFE: "Safe",
  MUTATIVE: "Mutative",
  DESTRUCTIVE: "Destructive",
};

const RISK_CLASS: Readonly<Record<RiskTier, string>> = {
  SAFE: "risk-badge--safe",
  MUTATIVE: "risk-badge--mutative",
  DESTRUCTIVE: "risk-badge--destructive",
};

/**
 * Interactive confirmation card for a proposed `ChangePlan`.
 * Re-validates the user's currently selected items against the live workspace snapshot
 * using optimistic concurrency (`updatedAt`) and dry-run batch execution.
 */
export function StagedDiffCard({
  plan,
  workspaceSnapshot,
  isApplying = false,
  disabledReason = null,
  onApply,
  onDiscard,
}: StagedDiffCardProps): ReactElement {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(plan.items.map((item) => item.id)),
  );

  const validation = useMemo(
    () => validateChangePlan(plan, workspaceSnapshot, selectedIds),
    [plan, workspaceSnapshot, selectedIds],
  );

  const selectedCount = selectedIds.size;
  const totalCount = plan.items.length;
  const isNoOp = validation.ok && selectedCount > 0 && validation.appliedCount === 0;
  const canApply =
    !isApplying &&
    !disabledReason &&
    selectedCount > 0 &&
    validation.ok &&
    validation.appliedCount > 0;

  const handleToggleItem = (itemId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  };

  const handleApply = () => {
    if (!canApply) {
      return;
    }
    const selectedActions = plan.items
      .filter((item) => selectedIds.has(item.id))
      .map((item) => item.action);
    onApply(selectedActions, plan.summary);
  };

  return (
    <section
      className="staged-diff-card"
      aria-label={`Proposed changes: ${plan.summary}`}
      data-plan-id={plan.id}
    >
      <div className="staged-diff-header">
        <div className="staged-diff-title-group">
          <h3 className="staged-diff-summary">{plan.summary}</h3>
          <span className="staged-diff-count">
            {selectedCount} of {totalCount} selected
          </span>
        </div>
        <span className={`risk-badge ${RISK_CLASS[plan.riskTier]}`}>
          {RISK_LABEL[plan.riskTier]}
        </span>
      </div>

      {disabledReason ? (
        <output className="staged-diff-banner staged-diff-banner--stale">{disabledReason}</output>
      ) : null}

      {validation.isStale ? (
        <output className="staged-diff-banner staged-diff-banner--stale">
          Workspace changed since this plan was drafted. Review the items carefully before applying.
        </output>
      ) : null}

      {isNoOp ? (
        <output className="staged-diff-banner staged-diff-banner--stale">
          Selected changes no longer modify the workspace (already up to date).
        </output>
      ) : null}

      {!validation.ok ? (
        <div className="staged-diff-banner staged-diff-banner--error" role="alert">
          {validation.reason}
        </div>
      ) : null}

      <ul className="staged-diff-list" aria-label="Proposed change items">
        {plan.items.map((item) => {
          const isChecked = selectedIds.has(item.id);
          const isConflict = !validation.ok && validation.failedItemId === item.id;
          const checkboxId = `staged-diff-item-${item.id}`;

          return (
            <li
              key={item.id}
              className={`staged-diff-item ${isConflict ? "staged-diff-item--conflict" : ""}`}
              data-conflict={isConflict ? "true" : undefined}
            >
              <label htmlFor={checkboxId} className="staged-diff-item-label">
                <input
                  id={checkboxId}
                  type="checkbox"
                  className="staged-diff-checkbox"
                  checked={isChecked}
                  disabled={isApplying}
                  onChange={() => handleToggleItem(item.id)}
                />
                <span className="staged-diff-item-text">{item.description}</span>
              </label>
              <div className="staged-diff-item-badges">
                {isConflict ? (
                  <span className="risk-badge risk-badge--conflict">Conflict</span>
                ) : null}
                <span className={`risk-badge ${RISK_CLASS[item.riskTier]}`}>
                  {RISK_LABEL[item.riskTier]}
                </span>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="staged-diff-actions">
        <button type="button" className="btn-secondary" onClick={onDiscard} disabled={isApplying}>
          Discard
        </button>
        <button type="button" className="btn-primary" onClick={handleApply} disabled={!canApply}>
          Apply
        </button>
      </div>
    </section>
  );
}
