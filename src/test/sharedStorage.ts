/**
 * Several "tabs" over ONE storage area, like browser tabs on the same origin. A write from one
 * tab queues a `storage` event for every other tab (never for the writer, as in browsers); the
 * queue is delivered by hand so tests control the latency, including late and stale events.
 */
type EventTargetLike = Pick<Window, "addEventListener" | "removeEventListener"> & EventTarget;

export interface SimulatedTab {
  readonly storage: Storage;
  readonly eventTarget: EventTargetLike;
  /** Values this tab wrote, in order. */
  readonly writes: string[];
  /** Events queued for this tab and not delivered yet. */
  readonly pendingEvents: string[];
  /** Delivers the queued events (all of them, oldest first). */
  readonly deliverEvents: () => void;
}

export interface SharedStore {
  readonly createTab: () => SimulatedTab;
  /** Every write by any tab, in order. */
  readonly allWrites: string[];
  readonly read: (key: string) => string | null;
  /** Writes without notifying anyone, e.g. to prepare the initial content. */
  readonly seed: (key: string, value: string) => void;
  /** Delivers the queued events of every tab, repeatedly, until none is left. */
  readonly settle: () => void;
}

export function createSharedStore(storageKey: string): SharedStore {
  const store = new Map<string, string>();
  const tabs: SimulatedTab[] = [];
  const allWrites: string[] = [];

  function createTab(): SimulatedTab {
    const eventTarget = new EventTarget() as EventTargetLike;
    const writes: string[] = [];
    const pendingEvents: string[] = [];

    const storage: Storage = {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      getItem: (key) => store.get(key) ?? null,
      key: (index) => Array.from(store.keys())[index] ?? null,
      removeItem(key) {
        store.delete(key);
      },
      setItem(key, value) {
        store.set(key, value);
        if (key !== storageKey) {
          return;
        }
        writes.push(value);
        allWrites.push(value);
        for (const other of tabs) {
          if (other !== tab) {
            other.pendingEvents.push(value);
          }
        }
      },
    };

    const tab: SimulatedTab = {
      storage,
      eventTarget,
      writes,
      pendingEvents,
      deliverEvents() {
        for (const newValue of pendingEvents.splice(0)) {
          eventTarget.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue }));
        }
      },
    };
    tabs.push(tab);
    return tab;
  }

  return {
    createTab,
    allWrites,
    read: (key) => store.get(key) ?? null,
    seed: (key, value) => {
      store.set(key, value);
    },
    settle() {
      // Delivering an event can make a tab write again (that is what "ping-pong" would be), so
      // keep going until the system is quiet. The bound turns an endless exchange into a failure.
      for (let round = 0; round < 50; round += 1) {
        if (tabs.every((tab) => tab.pendingEvents.length === 0)) {
          return;
        }
        for (const tab of tabs) {
          tab.deliverEvents();
        }
      }
      throw new Error("Tabs did not settle: events keep being exchanged (ping-pong).");
    },
  };
}
