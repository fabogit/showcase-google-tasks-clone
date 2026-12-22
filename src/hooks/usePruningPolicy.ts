import { useCallback, useEffect, useState } from "react";
import { DEFAULT_PRUNING_POLICY, isPruningPolicy, type PruningPolicy } from "../domain/pruning";
import { PRUNING_POLICY_STORAGE_KEY } from "../storage/storageKeys";
import {
  clearPruningPolicy,
  readPruningPolicy,
  writePruningPolicy,
} from "../storage/storageMaintenance";

function parsePruningPolicyEventValue(newValue: string | null): PruningPolicy {
  if (newValue === null) {
    return DEFAULT_PRUNING_POLICY;
  }
  try {
    const parsed: unknown = JSON.parse(newValue);
    return isPruningPolicy(parsed) ? parsed : DEFAULT_PRUNING_POLICY;
  } catch {
    return DEFAULT_PRUNING_POLICY;
  }
}

/**
 * Manages the assist-only completed-task pruning policy, persisting changes safely
 * and synchronizing across browser tabs via `storage` events.
 */
export function usePruningPolicy(): [PruningPolicy, (policy: PruningPolicy) => void, () => void] {
  const [pruningPolicy, setPruningPolicyState] = useState<PruningPolicy>(() => readPruningPolicy());

  const setPruningPolicy = useCallback((policy: PruningPolicy) => {
    if (!isPruningPolicy(policy)) {
      return;
    }
    writePruningPolicy(policy);
    setPruningPolicyState(policy);
  }, []);

  const resetPruningPolicy = useCallback(() => {
    clearPruningPolicy();
    setPruningPolicyState(DEFAULT_PRUNING_POLICY);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === null) {
        setPruningPolicyState(DEFAULT_PRUNING_POLICY);
        return;
      }
      if (event.key !== PRUNING_POLICY_STORAGE_KEY) {
        return;
      }
      setPruningPolicyState(parsePruningPolicyEventValue(event.newValue));
    };

    window.addEventListener("storage", handleStorageChange);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);

  return [pruningPolicy, setPruningPolicy, resetPruningPolicy];
}
