// @vitest-environment jsdom
/**
 * The build card, rendered by the SDK's own slot harness with a fake RPC.
 */
import { act } from "@testing-library/react";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DevicePanel } from "../app/DevicePanel";
import { shouldRefetchForEvent } from "../app/hooks";
import { ModeToggle } from "../app/ModeToggle";
import { RunsBanner } from "../app/RunsBanner";
import { CHANGED_CHANNEL } from "../src/channel";

installTestPluginRuntime();

const LOST_AFTER_MS = 20 * 60 * 1000;

function run(threadId: string, command: string, at: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `run_${threadId.slice(4)}`,
    threadId,
    kind: "build",
    command,
    startedAt: at,
    endedAt: null,
    exitCode: null,
    status: "running",
    lastLine: null,
    lastActivityAt: at,
    dismissed: false,
    ...overrides,
  };
}

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

describe("build card", () => {
  it("shows the new thread's runs when the thread changes during a fetch", async () => {
    const calls: string[] = [];
    const view = renderSlot({ component: RunsBanner }, {}, {
      composer: { scope: { kind: "thread", threadId: "thr_a" } as never },
      rpc: {
        thread_runs: async ({ threadId }: { threadId: string }) => {
          calls.push(threadId);
          await new Promise((resolve) => setTimeout(resolve, threadId === "thr_a" ? 200 : 0));
          return { runs: threadId === "thr_a" ? [run("thr_a", "lim xcode build THREAD-A-ONLY", Date.now())] : [] };
        },
      } as never,
    });
    await settle(20);
    await view.setComposerScope({ kind: "thread", threadId: "thr_b" } as never);
    await settle(400);
    expect(calls).toContain("thr_b");
    expect(view.container.textContent ?? "").not.toContain("THREAD-A-ONLY");
  });

  it("stops claiming a build runs once bb has stopped hearing from it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const started = Date.now();
    const view = renderSlot({ component: RunsBanner }, {}, {
      composer: { scope: { kind: "thread", threadId: "thr_q" } as never },
      rpc: {
        // The server works the status out from the clock when it answers.
        thread_runs: async () => {
          const quiet = Date.now() - started > LOST_AFTER_MS;
          return { runs: [run("thr_q", "lim xcode build .", started, quiet ? { status: "lost" } : {})] };
        },
      } as never,
    });
    await settle(50);
    expect(view.container.textContent).toContain("Building on Limrun");
    // 25 quiet minutes: no longer "Building", shown as lost and dismissable.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    });
    await settle(50);
    expect(view.container.textContent).not.toContain("Building on Limrun");
    expect(view.container.textContent).toContain("lost track");
    // 45 quiet minutes: gone, like any finished run after 30 minutes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    });
    await settle(50);
    expect(view.container.textContent).toBe("");
  });
});

describe("CHANGED_CHANNEL scoping and visibility-aware polling", () => {
  it("filters realtime payloads by global, thread, devices, and any scopes", () => {
    expect(shouldRefetchForEvent({ threadId: null, scope: "global" }, { scope: "thread", threadId: "thr_a" })).toBe(false);
    expect(shouldRefetchForEvent({ threadId: null, scope: "global" }, { threadId: "thr_a" })).toBe(false);
    expect(shouldRefetchForEvent({ threadId: null, scope: "global" }, { scope: "devices", threadId: null })).toBe(false);
    expect(shouldRefetchForEvent({ threadId: null, scope: "global" }, { scope: "global", threadId: null })).toBe(true);
    expect(shouldRefetchForEvent({ threadId: null, scope: "global" }, { threadId: null })).toBe(true);

    expect(shouldRefetchForEvent({ threadId: null, scope: "any" }, { scope: "thread", threadId: "thr_a" })).toBe(true);
    expect(shouldRefetchForEvent({ threadId: "thr_a" }, { scope: "thread", threadId: "thr_b" })).toBe(false);
    expect(shouldRefetchForEvent({ threadId: "thr_a" }, { scope: "thread", threadId: "thr_a" })).toBe(true);
    expect(shouldRefetchForEvent({ threadId: "thr_a" }, { scope: "devices", threadId: null })).toBe(true);
    expect(shouldRefetchForEvent({ threadId: "thr_a" }, { scope: "global", threadId: null })).toBe(true);
  });

  it("does not refetch overview in ModeToggle on per-thread publishes, only on global changes", async () => {
    let overviewCalls = 0;
    const view = renderSlot({ component: ModeToggle }, {}, {
      composer: { scope: { kind: "thread", threadId: "thr_a" } as never },
      rpc: {
        overview: async () => {
          overviewCalls += 1;
          return { connected: true, keySource: "env", error: null };
        },
        thread_mode: async () => ({ on: false }),
      } as never,
    });
    await settle(30);
    expect(overviewCalls).toBe(1);

    // Per-thread activity for this or any other thread must not refetch overview.
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "thread", threadId: "thr_a" });
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "thread", threadId: "thr_b" });
    await view.emitRealtime(CHANGED_CHANNEL, { threadId: "thr_c" });
    await settle(30);
    expect(overviewCalls).toBe(1);

    // Global config change refetches overview.
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "global", threadId: null });
    await settle(30);
    expect(overviewCalls).toBe(2);
  });

  it("pauses DevicePanel 10s polling when document is hidden and resumes when visible", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let stateCalls = 0;
    let overviewCalls = 0;
    const view = renderSlot({ component: DevicePanel }, { threadId: "thr_dev" }, {
      rpc: {
        overview: async () => {
          overviewCalls += 1;
          return { connected: true, keySource: "env", error: null };
        },
        thread_state: async () => {
          stateCalls += 1;
          return { devices: [], starting: [], error: null };
        },
        thread_mode: async () => ({ on: false }),
      } as never,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(stateCalls).toBe(1);
    expect(overviewCalls).toBe(1);

    // Per-thread publish does not refetch overview in DevicePanel either.
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "thread", threadId: "thr_other" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(overviewCalls).toBe(1);
    expect(stateCalls).toBe(1);

    // While visible, 10s poll runs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(stateCalls).toBe(2);

    // Hide document: polling pauses completely (0 calls over 30s).
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(stateCalls).toBe(2);

    // Visible again: immediate refresh + resumes 10s interval.
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(stateCalls).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(stateCalls).toBe(4);
  });

  it("skips realtime thread_state refetches in DevicePanel while tab is hidden (pollPaused)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let stateCalls = 0;
    const view = renderSlot({ component: DevicePanel }, { threadId: "thr_hidden_tab" }, {
      tabVisible: false,
      rpc: {
        overview: async () => ({ connected: true, keySource: "env", error: null }),
        thread_state: async () => {
          stateCalls += 1;
          return { devices: [], starting: [], error: null };
        },
        thread_mode: async () => ({ on: true }),
      } as never,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(stateCalls).toBe(1);

    // Active build publishes on this thread and polling time passes: hidden tab makes 0 extra calls.
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "thread", threadId: "thr_hidden_tab" });
    await view.emitRealtime(CHANGED_CHANNEL, { scope: "thread", threadId: "thr_hidden_tab" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(stateCalls).toBe(1);
  });
});
