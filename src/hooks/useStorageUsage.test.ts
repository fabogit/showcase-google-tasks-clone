import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as storageMaintenance from "../storage/storageMaintenance";
import { useStorageUsage } from "./useStorageUsage";

describe("useStorageUsage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("inspects storage usage only once on initial mount", () => {
    const spy = vi.spyOn(storageMaintenance, "inspectStorageUsage");
    const storage: Storage = {
      length: 0,
      clear: () => {},
      getItem: () => null,
      key: () => null,
      removeItem: () => {},
      setItem: () => {},
    };

    const { rerender } = renderHook(({ version }) => useStorageUsage(storage, version), {
      initialProps: { version: 3 },
    });

    expect(spy).toHaveBeenCalledTimes(1);

    // Same version does not trigger another inspection.
    rerender({ version: 3 });
    expect(spy).toHaveBeenCalledTimes(1);

    // Advancing persistVersion triggers a single refresh.
    rerender({ version: 4 });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
