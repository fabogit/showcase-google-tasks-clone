// Perf-harness test setup. Order matters: the render counter must be installed before
// React/ReactDOM are first evaluated, so nothing here may import them (no Testing Library).
import { vi } from "vite-plus/test";
import { installRenderCounter } from "./fiberRenderCounter";

installRenderCounter();

Object.defineProperty(window, "matchMedia", {
  writable: true,
  configurable: true,
  value: vi.fn<(query: string) => MediaQueryList>((query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })),
});
