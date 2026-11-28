import Database from "better-sqlite3";
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@limrun/api";
import { describe, expect, it, vi } from "vitest";

import { handleThreadGone, stopThreadDevices, sweep } from "../src/cleanup";
import { parseLimConfig, resolveApiKey } from "../src/key";
import { threadOf } from "../src/labels";
import { describeFailure, type LimrunGateway } from "../src/limrun";
import { MODE_MIGRATIONS, OWNED_THREAD_MIGRATIONS, createModeStore, createOwnedThreadStore } from "../src/mode";
import { MIGRATIONS, createRunStore, statusOf, LOST_AFTER_MS } from "../src/runs";
import { limrunCli } from "../src/cli";
import { CONNECTION_CACHE_MS, CONNECTION_ERROR_CACHE_MS, createService } from "../src/service";
import { createFakeGateway, stored } from "./fake-gateway";

const quiet = { info() {}, warn() {} };

describe("API key", () => {
  it("reads lim's config line, quoted or not", () => {
    expect(parseLimConfig("api-key: lim_abc\n")).toBe("lim_abc");
    expect(parseLimConfig("other: x\napi-key: 'lim_q'\n")).toBe("lim_q");
    expect(parseLimConfig('api-key: "lim_d"')).toBe("lim_d");
    expect(parseLimConfig("api-key:\n")).toBeNull();
    expect(parseLimConfig("nothing here")).toBeNull();
  });

  it("prefers the key saved in bb over the server's environment and lim's config", async () => {
    const config = async () => "api-key: lim_config\n";
    expect(
      await resolveApiKey({ fromSettings: async () => "lim_bb", env: { LIM_API_KEY: "lim_env" }, readConfig: config }),
    ).toEqual({ key: "lim_bb", source: "bb" });
    expect(
      await resolveApiKey({ fromSettings: async () => null, env: { LIM_API_KEY: "lim_env" }, readConfig: config }),
    ).toEqual({ key: "lim_env", source: "env" });
  });

  it("prefers LIM_API_KEY, then lim's config, then nothing", async () => {
    const config = async () => "api-key: lim_config\n";
    expect(await resolveApiKey({ env: { LIM_API_KEY: "lim_env" }, readConfig: config })).toEqual({
      key: "lim_env",
      source: "env",
    });
    expect(await resolveApiKey({ env: {}, readConfig: config })).toEqual({ key: "lim_config", source: "lim-config" });
    expect(await resolveApiKey({ env: { LIM_API_KEY: "  " }, readConfig: async () => null })).toBeNull();
  });
});

describe("labels", () => {
  it("accepts only thread-shaped owners", () => {
    expect(threadOf({ "bb-thread": "thr_abc123" })).toBe("thr_abc123");
    expect(threadOf({ "bb-thread": "nope" })).toBeNull();
    expect(threadOf({ bb_thread: "thr_abc123" })).toBeNull();
    expect(threadOf(undefined)).toBeNull();
  });
});

describe("runs", () => {
  function store(now = { value: 1_000_000 }) {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    return { runs: createRunStore(db, () => now.value), now };
  }

  it("walks a build from start to verdict and keeps runs per thread", () => {
    const { runs, now } = store();
    runs.start({ id: "run_a", threadId: "thr_one", kind: "build", command: "lim xcode build ." });
    expect(runs.forThread("thr_one")[0]?.status).toBe("running");
    runs.progress("thr_one", "run_a", "  Compiling   Foo.swift  ");
    expect(runs.get("thr_one", "run_a")?.lastLine).toBe("Compiling Foo.swift");
    now.value += 90_000;
    runs.end("thr_one", "run_a", 0, "** BUILD SUCCEEDED **");
    const done = runs.get("thr_one", "run_a")!;
    expect(done.status).toBe("passed");
    expect(done.endedAt! - done.startedAt).toBe(90_000);
    expect(runs.forThread("thr_two")).toEqual([]);
    // Another thread cannot end or read this run.
    expect(runs.end("thr_two", "run_a", 1, null)).toBeNull();
  });

  it("names failures, interruptions and lost runs", () => {
    expect(statusOf({ ended_at: 5, exit_code: 65, started_at: 0, last_activity_at: 5 }, 10)).toBe("failed");
    expect(statusOf({ ended_at: 5, exit_code: 130, started_at: 0, last_activity_at: 5 }, 10)).toBe("interrupted");
    expect(statusOf({ ended_at: null, exit_code: null, started_at: 0, last_activity_at: null }, LOST_AFTER_MS + 1)).toBe(
      "lost",
    );
  });

  it("keeps a long build running while it reports, and calls a quiet one lost", () => {
    const { runs, now } = store();
    runs.start({ id: "run_a", threadId: "thr_one", kind: "build", command: "a" });
    now.value += LOST_AFTER_MS - 1000;
    runs.progress("thr_one", "run_a", "Compiling");
    now.value += LOST_AFTER_MS - 1000;
    expect(runs.get("thr_one", "run_a")?.status).toBe("running");
    now.value += 2000;
    expect(runs.get("thr_one", "run_a")?.status).toBe("lost");
    // A lost run can be dismissed; a reporting one cannot.
    runs.start({ id: "run_b", threadId: "thr_one", kind: "build", command: "b" });
    expect(runs.dismissFinished("thr_one")).toBe(1);
    expect(runs.get("thr_one", "run_b")?.dismissed).toBe(false);
  });

  it("dismisses only finished runs", () => {
    const { runs } = store();
    runs.start({ id: "run_a", threadId: "thr_one", kind: "build", command: "a" });
    runs.start({ id: "run_b", threadId: "thr_one", kind: "test", command: "b" });
    runs.end("thr_one", "run_a", 1, null);
    expect(runs.dismissFinished("thr_one")).toBe(1);
    const byId = Object.fromEntries(runs.forThread("thr_one").map((run) => [run.id, run.dismissed]));
    expect(byId).toEqual({ run_a: true, run_b: false });
  });
});

describe("cleanup", () => {
  it("stops every live device of an archived thread, and nothing else", async () => {
    const { gateway, store } = createFakeGateway([
      stored({ id: "ios_a", labels: { "bb-thread": "thr_gone" } }),
      stored({ id: "sandbox_b", labels: { "bb-thread": "thr_gone" } }),
      stored({ id: "ios_c", labels: { "bb-thread": "thr_open" } }),
      stored({ id: "ios_d", labels: {} }),
    ]);
    expect(await stopThreadDevices(gateway, "thr_gone", quiet, "test")).toBe(2);
    expect(store.get("ios_a")?.state).toBe("terminated");
    expect(store.get("sandbox_b")?.state).toBe("terminated");
    expect(store.get("ios_c")?.state).toBe("ready");
    expect(store.get("ios_d")?.state).toBe("ready");
  });

  it("sweeps only this install's devices whose thread is archived or gone", async () => {
    const { gateway, store } = createFakeGateway([
      stored({ id: "ios_archived", labels: { "bb-thread": "thr_archived", "bb-install": "me" } }),
      stored({ id: "ios_deleted", labels: { "bb-thread": "thr_deleted", "bb-install": "me" } }),
      stored({ id: "ios_open", labels: { "bb-thread": "thr_open", "bb-install": "me" } }),
      stored({ id: "ios_unknown", labels: { "bb-thread": "thr_flaky", "bb-install": "me" } }),
      // Another bb's device for a thread this bb has never heard of.
      stored({ id: "ios_theirs", labels: { "bb-thread": "thr_deleted", "bb-install": "other" } }),
    ]);
    const states: Record<string, "open" | "archived" | "gone" | "unknown"> = {
      thr_archived: "archived",
      thr_deleted: "gone",
      thr_open: "open",
      thr_flaky: "unknown",
    };
    expect(await sweep(gateway, "me", async (id) => states[id] ?? "gone", quiet)).toBe(2);
    expect(store.get("ios_archived")?.state).toBe("terminated");
    expect(store.get("ios_deleted")?.state).toBe("terminated");
    expect(store.get("ios_open")?.state).toBe("ready");
    expect(store.get("ios_unknown")?.state).toBe("ready");
    expect(store.get("ios_theirs")?.state).toBe("ready");
  });

  it("handles CLI-labeled bb-thread devices safely in sweep without touching other installs", async () => {
    const { gateway, store } = createFakeGateway([
      // CLI device for a thread confirmed archived in this bb instance.
      stored({ id: "ios_cli_archived", labels: { "bb-thread": "thr_cli_archived" } }),
      // CLI device for an active thread in this bb instance (must seed ownedThreads).
      stored({ id: "ios_cli_open", labels: { "bb-thread": "thr_cli_open" } }),
      // CLI device for a thread previously known to this bb instance, now deleted.
      stored({ id: "ios_cli_known_gone", labels: { "bb-thread": "thr_cli_known_gone" } }),
      // CLI device for a thread ID this bb never heard of (could be another bb in same org!).
      stored({ id: "ios_cli_other_bb", labels: { "bb-thread": "thr_other_bb" } }),
      // Unlabeled personal device.
      stored({ id: "ios_personal", labels: {} }),
    ]);
    const states: Record<string, "open" | "archived" | "gone" | "unknown"> = {
      thr_cli_archived: "archived",
      thr_cli_open: "open",
      thr_cli_known_gone: "gone",
      thr_other_bb: "gone",
    };
    const opened: string[] = [];
    const stoppedThreads: string[] = [];
    const stopped = await sweep(gateway, "me", async (id) => states[id] ?? "gone", quiet, {
      onOpenThread: (id) => opened.push(id),
      isKnownThread: (id) => id === "thr_cli_known_gone",
      onStoppedThread: (id) => stoppedThreads.push(id),
    });
    expect(stopped).toBe(2);
    expect(store.get("ios_cli_archived")?.state).toBe("terminated");
    expect(store.get("ios_cli_known_gone")?.state).toBe("terminated");
    expect(store.get("ios_cli_open")?.state).toBe("ready");
    expect(store.get("ios_cli_other_bb")?.state).toBe("ready");
    expect(store.get("ios_personal")?.state).toBe("ready");
    expect(opened).toEqual(["thr_cli_open"]);
    expect(stoppedThreads.sort()).toEqual(["thr_cli_archived", "thr_cli_known_gone"]);
  });
});

describe("service", () => {
  function service(seed = createFakeGateway()) {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    const published: (string | null)[] = [];
    const svc = createService({
      resolveKey: async () => ({ key: "lim_test", source: "env" }),
      makeGateway: () => seed.gateway,
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => "Fix the login screen",
      threadState: async () => "open",
      publish: (threadId) => published.push(threadId),
      log: quiet,
    });
    return { svc, published, ...seed };
  }

  it("starts a labeled simulator named after the thread", async () => {
    const { svc, store } = service();
    const device = await svc.startDevice("thr_one", "ipad");
    expect(device.threadId).toBe("thr_one");
    expect(store.get(device.id)?.labels).toMatchObject({ "bb-thread": "thr_one", "bb-install": "me", "bb-model": "ipad" });
    expect(device.displayName).toBe("bb: Fix the login screen");
  });

  it("joins a start already in flight instead of starting a second device", async () => {
    const { svc, calls } = service();
    const [a, b] = await Promise.all([svc.startDevice("thr_one", "iphone"), svc.startDevice("thr_one", "iphone")]);
    expect(a.id).toBe(b.id);
    expect(calls.filter((call) => call.startsWith("create"))).toHaveLength(1);
  });

  it("streams and stops only the thread's own devices", async () => {
    const { svc } = service(
      createFakeGateway([
        stored({ id: "ios_mine", labels: { "bb-thread": "thr_one" } }),
        stored({ id: "ios_other", labels: { "bb-thread": "thr_two" } }),
      ]),
    );
    expect((await svc.stream("thr_one", "ios_mine")).token).toBe("stream-token");
    await expect(svc.stream("thr_one", "ios_other")).rejects.toThrow(/does not belong/);
    await expect(svc.stopDevice("thr_one", "ios_other")).rejects.toThrow(/does not belong/);
  });

  it("stops by id only devices this install labeled", async () => {
    const { svc, store } = service(
      createFakeGateway([
        stored({ id: "ios_mine", labels: { "bb-thread": "thr_one", "bb-install": "me" } }),
        stored({ id: "ios_victim", labels: { "bb-thread": "thr_other", "bb-install": "someone-else" } }),
      ]),
    );
    await svc.stopLabeledDevice("ios_mine");
    expect(store.get("ios_mine")?.state).toBe("terminated");
    await expect(svc.stopLabeledDevice("ios_victim")).rejects.toThrow(/another bb/i);
    expect(store.get("ios_victim")?.state).toBe("ready");
  });

  it("bb limrun stop needs a thread, so an agent can't stop another thread's device", async () => {
    const { svc, store } = service(
      createFakeGateway([stored({ id: "ios_victim", labels: { "bb-thread": "thr_victim", "bb-install": "me" } })]),
    );
    const cli = limrunCli({ service: svc, isOn: () => true });
    const signal = new AbortController().signal;
    const outside = await cli.run(["stop", "ios_victim"], { signal });
    expect(outside.exitCode).not.toBe(0);
    const other = await cli.run(["stop", "ios_victim"], { signal, threadId: "thr_attacker" });
    expect(other.exitCode).not.toBe(0);
    expect(store.get("ios_victim")?.state).toBe("ready");
  });

  it("refuses to stop a device no bb thread owns", async () => {
    const { svc } = service(createFakeGateway([stored({ id: "ios_person", labels: {} })]));
    await expect(svc.stopLabeledDevice("ios_person")).rejects.toThrow(/only stops devices labeled/);
  });

  it("caches connection() for the TTL, deduplicates concurrent probes, and invalidates on demand", async () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    const clock = { now: 1_000_000 };
    let key: { key: string; source: "bb" | "env" } | null = { key: "lim_one", source: "env" };
    let listCalls = 0;
    let releaseFirst!: () => void;
    let gate: Promise<void> | null = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fake = createFakeGateway();
    const slowGateway: LimrunGateway = {
      ...fake.gateway,
      async list(kind, options) {
        listCalls += 1;
        if (gate !== null) {
          const pending = gate;
          gate = null;
          await pending;
        }
        return fake.gateway.list(kind, options);
      },
    };

    const svc = createService({
      resolveKey: async () => key,
      makeGateway: () => slowGateway,
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => null,
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
      now: () => clock.now,
    });

    // Three concurrent callers share one single-flight probe.
    const pending = Promise.all([svc.connection(), svc.connection(), svc.connection()]);
    releaseFirst();
    const [a, b, c] = await pending;
    expect(a).toEqual({ connected: true, keySource: "env", error: null });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(listCalls).toBe(1);

    // Within TTL: served from cache with 0 API calls.
    clock.now += CONNECTION_CACHE_MS - 1;
    expect(await svc.connection()).toEqual(a);
    expect(listCalls).toBe(1);

    // Explicit fresh probe bypasses cache.
    expect(await svc.connection({ fresh: true })).toEqual(a);
    expect(listCalls).toBe(2);

    // Explicit invalidation (as on set_api_key / clear_api_key) forces re-check.
    key = { key: "lim_two", source: "bb" };
    svc.invalidateConnection();
    expect(await svc.connection()).toEqual({ connected: true, keySource: "bb", error: null });
    expect(listCalls).toBe(3);

    // Past TTL: re-probes automatically.
    clock.now += CONNECTION_CACHE_MS + 1;
    expect(await svc.connection()).toEqual({ connected: true, keySource: "bb", error: null });
    expect(listCalls).toBe(4);
  });

  it("does not let a stale in-flight connection probe overwrite a newer invalidation", async () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    let key: { key: string; source: "bb" | "env" } | null = { key: "lim_old", source: "env" };
    let releaseStale!: () => void;
    let first = true;
    const fake = createFakeGateway();
    const svc = createService({
      resolveKey: async () => key,
      makeGateway: () => ({
        ...fake.gateway,
        async list(kind, options) {
          if (first) {
            first = false;
            await new Promise<void>((resolve) => {
              releaseStale = resolve;
            });
          }
          return fake.gateway.list(kind, options);
        },
      }),
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => null,
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
    });

    const stalePromise = svc.connection();
    await new Promise((resolve) => setTimeout(resolve, 10));
    key = null;
    svc.invalidateConnection();
    const freshResult = await svc.connection();
    expect(freshResult.connected).toBe(false);
    releaseStale();
    await stalePromise;
    // Cache must still hold the post-invalidation disconnected state, not the stale probe.
    expect((await svc.connection()).connected).toBe(false);
  });

  it("does not cache NO_KEY, caches probe errors briefly, and guards resolveKey() epoch races", async () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    const clock = { now: 1_000_000 };
    let key: { key: string; source: "bb" | "env" | "lim-config" } | null = null;
    let shouldFail = false;
    let listCalls = 0;
    const fake = createFakeGateway();
    const svc = createService({
      resolveKey: async () => key,
      makeGateway: () => ({
        ...fake.gateway,
        async list(kind, options) {
          listCalls += 1;
          if (shouldFail) throw new APIConnectionTimeoutError();
          return fake.gateway.list(kind, options);
        },
      }),
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => null,
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
      now: () => clock.now,
    });

    // NO_KEY is never cached: picking up `lim login` works immediately with zero wait.
    expect(await svc.connection()).toMatchObject({ connected: false, keySource: null });
    expect(listCalls).toBe(0);
    key = { key: "lim_from_login", source: "lim-config" };
    shouldFail = true;
    expect(await svc.connection()).toMatchObject({ connected: false, keySource: "lim-config" });
    expect(listCalls).toBe(1);

    // Transient error is cached for CONNECTION_ERROR_CACHE_MS (5s), not 60s.
    clock.now += CONNECTION_ERROR_CACHE_MS - 1;
    expect(await svc.connection()).toMatchObject({ connected: false, keySource: "lim-config" });
    expect(listCalls).toBe(1);

    shouldFail = false;
    clock.now += 2;
    expect(await svc.connection()).toEqual({ connected: true, keySource: "lim-config", error: null });
    expect(listCalls).toBe(2);

    // Epoch check after resolveKey(): invalidating while resolveKey() is pending must not touch gateway.
    let releaseResolve!: () => void;
    let makeGatewayCalls = 0;
    const svc2 = createService({
      resolveKey: () =>
        new Promise((resolve) => {
          releaseResolve = () => resolve({ key: "lim_stale", source: "bb" });
        }),
      makeGateway: () => {
        makeGatewayCalls += 1;
        return fake.gateway;
      },
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => null,
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
    });
    const pending = svc2.connection();
    svc2.invalidateConnection();
    releaseResolve();
    await pending;
    expect(makeGatewayCalls).toBe(0);
  });

  it("persists ownedThreads across reloads and keeps thread marked when a stop fails", async () => {
    const db = new Database(":memory:");
    for (const statement of [
      ...MIGRATIONS.slice(0, 3),
      ...MODE_MIGRATIONS,
      ...MIGRATIONS.slice(3),
      ...OWNED_THREAD_MIGRATIONS,
    ]) {
      db.exec(statement);
    }
    const seed = createFakeGateway();
    let failRemoveOnce = true;
    const flakyGateway: LimrunGateway = {
      ...seed.gateway,
      async remove(kind, id) {
        if (failRemoveOnce) {
          failRemoveOnce = false;
          throw new APIConnectionTimeoutError();
        }
        return seed.gateway.remove(kind, id);
      },
    };
    const makeSvc = () =>
      createService({
        resolveKey: async () => ({ key: "lim_test", source: "env" }),
        makeGateway: () => flakyGateway,
        runs: createRunStore(db),
        installId: "me",
        threadTitle: async () => "Panel thread",
        threadState: async () => "open",
        publish: () => {},
        log: quiet,
        ownedThreads: createOwnedThreadStore(db),
      });

    // Start a device from the panel, then simulate a plugin reload (new service on same db).
    const svcBeforeReload = makeSvc();
    const device = await svcBeforeReload.startDevice("thr_persisted", "iphone");
    expect(svcBeforeReload.hasKnownDevice("thr_persisted")).toBe(true);

    const svcAfterReload = makeSvc();
    expect(svcAfterReload.hasKnownDevice("thr_persisted")).toBe(true);

    // First cleanup fails to delete the device: thread MUST stay tracked for retry.
    expect(await svcAfterReload.threadGone("thr_persisted", "thread archived")).toBe(0);
    expect(svcAfterReload.hasKnownDevice("thr_persisted")).toBe(true);
    expect(seed.store.get(device.id)?.state).toBe("ready");

    // Retry succeeds and evicts the persisted ownership record.
    expect(await svcAfterReload.threadGone("thr_persisted", "thread deleted")).toBe(1);
    expect(svcAfterReload.hasKnownDevice("thr_persisted")).toBe(false);
    expect(seed.store.get(device.id)?.state).toBe("terminated");
  });

  it("fetches ios and xcode lists in parallel in threadState", async () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    const started: string[] = [];
    let bothStarted!: () => void;
    const barrier = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const fake = createFakeGateway([
      stored({ id: "ios_p", labels: { "bb-thread": "thr_par" } }),
      stored({ id: "xcode_p", labels: { "bb-thread": "thr_par" } }),
    ]);
    const svc = createService({
      resolveKey: async () => ({ key: "lim_test", source: "env" }),
      makeGateway: () => ({
        ...fake.gateway,
        async list(kind, options) {
          started.push(kind);
          if (started.length === 2) bothStarted();
          // Sequential calls would deadlock waiting for the second kind to start.
          await barrier;
          return fake.gateway.list(kind, options);
        },
      }),
      runs: createRunStore(db),
      installId: "me",
      threadTitle: async () => null,
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
    });

    const state = await svc.threadState("thr_par");
    expect(started.sort()).toEqual(["ios", "xcode"]);
    expect(state.devices.map((d) => d.id).sort()).toEqual(["ios_p", "xcode_p"]);
  });

  it("gates thread.archived and thread.deleted to Limrun-relevant threads (0 API calls for unrelated threads)", async () => {
    const db = new Database(":memory:");
    for (const statement of [...MIGRATIONS.slice(0, 3), ...MODE_MIGRATIONS, ...MIGRATIONS.slice(3)]) db.exec(statement);
    const runs = createRunStore(db);
    const modes = createModeStore(db);
    const seed = createFakeGateway([
      stored({ id: "ios_mode", labels: { "bb-thread": "thr_mode", "bb-install": "me" } }),
      stored({ id: "ios_run", labels: { "bb-thread": "thr_run", "bb-install": "me" } }),
      stored({ id: "ios_panel", labels: { "bb-thread": "thr_panel", "bb-install": "me" } }),
    ]);
    const svc = createService({
      resolveKey: async () => ({ key: "lim_test", source: "env" }),
      makeGateway: () => seed.gateway,
      runs,
      installId: "me",
      threadTitle: async () => "Test",
      threadState: async () => "open",
      publish: () => {},
      log: quiet,
    });
    const refreshFollower = vi.fn();
    const deps = {
      isKnownMode: (id: string) => modes.known(id),
      forgetMode: (id: string) => modes.forget(id),
      hasRuns: (id: string) => runs.forThread(id, 1).length > 0,
      hasKnownDevice: (id: string) => svc.hasKnownDevice(id),
      threadGone: (id: string, reason: string) => svc.threadGone(id, reason),
      refreshFollower,
      log: quiet,
    };

    // 1. Unrelated thread: 0 gateway calls, 0 follower refreshes.
    expect(await handleThreadGone("thr_unrelated_1", "thread archived", false, deps)).toBe(false);
    expect(await handleThreadGone("thr_unrelated_2", "thread deleted", true, deps)).toBe(false);
    expect(seed.calls).toEqual([]);
    expect(refreshFollower).not.toHaveBeenCalled();

    // 2. Thread with Build on Limrun enabled, then deleted: forgets mode AND stops devices.
    modes.set("thr_mode", true);
    expect(await handleThreadGone("thr_mode", "thread deleted", true, deps)).toBe(true);
    expect(modes.known("thr_mode")).toBe(false);
    expect(seed.store.get("ios_mode")?.state).toBe("terminated");
    expect(refreshFollower).toHaveBeenCalledTimes(1);

    // 3. Thread with recorded build runs (no mode row): still stops devices.
    runs.start({ id: "run_1", threadId: "thr_run", kind: "build", command: "lim xcode build ." });
    expect(await handleThreadGone("thr_run", "thread archived", false, deps)).toBe(true);
    expect(seed.store.get("ios_run")?.state).toBe("terminated");
    expect(refreshFollower).toHaveBeenCalledTimes(2);

    // 4. Thread where a device was started from the Limrun panel without toggling mode: stops devices.
    const started = await svc.startDevice("thr_panel", "iphone");
    expect(svc.hasKnownDevice("thr_panel")).toBe(true);
    expect(await handleThreadGone("thr_panel", "thread archived", false, deps)).toBe(true);
    expect(seed.store.get(started.id)?.state).toBe("terminated");
    expect(seed.store.get("ios_panel")?.state).toBe("terminated");
    expect(svc.hasKnownDevice("thr_panel")).toBe(false);
  });
});

describe("describeFailure", () => {
  it("formats connection, timeout, abort and status-less API errors without 'HTTP ?'", () => {
    const timeout = describeFailure(new APIConnectionTimeoutError());
    expect(timeout.code).toBe("unavailable");
    expect(timeout.message).toMatch(/timed out/i);
    expect(timeout.message).not.toContain("HTTP ?");

    const dnsCause = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.limrun.com"), { code: "ENOTFOUND" }),
    });
    const conn = describeFailure(new APIConnectionError({ cause: dnsCause }));
    expect(conn.code).toBe("unavailable");
    expect(conn.message).toContain("ENOTFOUND");
    expect(conn.message).not.toContain("HTTP ?");

    const plainConn = describeFailure(new APIConnectionError({ message: "Connection error." }));
    expect(plainConn.code).toBe("unavailable");
    expect(plainConn.message).toMatch(/Could not reach Limrun/i);
    expect(plainConn.message).not.toContain("HTTP ?");

    const aborted = describeFailure(new APIUserAbortError());
    expect(aborted.code).toBe("failed");
    expect(aborted.message).toMatch(/cancelled/i);
    expect(aborted.message).not.toContain("HTTP ?");

    const noStatus = describeFailure(new APIError(undefined, undefined, "socket hang up", undefined));
    expect(noStatus.code).toBe("unavailable");
    expect(noStatus.message).toContain("socket hang up");
    expect(noStatus.message).not.toContain("HTTP ?");
  });

  it("keeps HTTP status mapping intact for real HTTP responses", () => {
    const headers = new Headers();
    expect(describeFailure(new APIError(401, { message: "bad key" }, undefined, headers)).code).toBe("key-rejected");
    expect(describeFailure(new APIError(404, { message: "missing" }, undefined, headers)).code).toBe("not-found");
    expect(describeFailure(new APIError(429, { message: "slow down" }, undefined, headers)).code).toBe("rate-limited");
    const serverErr = describeFailure(new APIError(503, { message: "oops" }, undefined, headers));
    expect(serverErr.code).toBe("unavailable");
    expect(serverErr.message).toContain("HTTP 503");
    const badReq = describeFailure(new APIError(400, { message: "bad" }, undefined, headers));
    expect(badReq.code).toBe("failed");
    expect(badReq.message).toContain("HTTP 400");
  });
});
