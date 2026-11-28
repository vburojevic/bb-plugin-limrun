import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CHANGED_CHANNEL } from "../src/channel";
import { createFakeGateway } from "./fake-gateway";

const hoisted = vi.hoisted(() => ({
  gatewayFactory: vi.fn(),
}));

vi.mock("../src/limrun", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/limrun")>();
  return {
    ...actual,
    createLimrunGateway: hoisted.gatewayFactory,
  };
});

import plugin from "../server";

describe("server plugin settings.onChange wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("invalidates connection cache, publishes global event on settings.onChange, and cleans up on dispose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "limrun-server-test-"));
    const db = new Database(join(dir, "data.db"));
    try {
      const kv = new Map<string, unknown>();
      let currentApiKey: string | null = "lim_initial";
      let settingsListener: ((next: { apiKey?: string | null }, prev: { apiKey?: string | null }) => void) | null = null;
      const settingsUnsub = vi.fn();
      const disposers: Array<() => void> = [];
      const published: Array<{ channel: string; payload: unknown }> = [];
      const handlers: Record<string, (input: unknown) => Promise<unknown> | unknown> = {};

      const fake = createFakeGateway();
      hoisted.gatewayFactory.mockImplementation(() => fake.gateway);

      const bb = {
        pluginId: "limrun",
        storage: {
          database: () => db,
          migrate: (database: Database.Database, statements: string[]) => {
            for (const statement of statements) database.exec(statement);
          },
          kv: {
            get: async <T,>(key: string) => kv.get(key) as T | undefined,
            set: async (key: string, value: unknown) => {
              kv.set(key, value);
            },
          },
        },
        log: { info() {}, warn() {} },
        settings: {
          define: () => ({
            get: async () => ({ apiKey: currentApiKey }),
            experimental_set: async (patch: { apiKey: string | null }) => {
              currentApiKey = patch.apiKey;
            },
            onChange: (listener: typeof settingsListener) => {
              settingsListener = listener;
              return settingsUnsub;
            },
          }),
        },
        realtime: {
          publish: (channel: string, payload: unknown) => {
            published.push({ channel, payload });
          },
        },
        sdk: {
          threads: {
            get: async () => ({ title: "Test", archivedAt: null }),
          },
        },
        onDispose: (fn: () => void) => {
          disposers.push(fn);
        },
        http: { route() {} },
        providers: { experimental_contributeEnv() {} },
        agents: { contributeInstructions() {} },
        experimental_hooks: { on() {} },
        rpc: {
          register: (_contract: unknown, map: typeof handlers) => {
            Object.assign(handlers, map);
          },
        },
        cli: { register() {} },
        events: { on() {} },
        background: { service() {} },
      };

      await plugin(bb as never);

      expect(settingsListener).not.toBeNull();
      // First overview probes Limrun once; second hits the 60s cache.
      expect(await handlers.overview!(null)).toEqual({ connected: true, keySource: "bb", error: null });
      expect(await handlers.overview!(null)).toEqual({ connected: true, keySource: "bb", error: null });
      expect(fake.calls).toHaveLength(1);

      // Editing apiKey via bb's Plugin Settings UI fires settings.onChange -> invalidates cache + publishes global.
      currentApiKey = "lim_rotated";
      settingsListener!({ apiKey: "lim_rotated" }, { apiKey: "lim_initial" });
      expect(published).toContainEqual({
        channel: CHANGED_CHANNEL,
        payload: { scope: "global", threadId: null },
      });

      // Next overview re-probes Limrun with the updated key instead of serving stale cache.
      expect(await handlers.overview!(null)).toEqual({ connected: true, keySource: "bb", error: null });
      expect(fake.calls).toHaveLength(2);
      expect(hoisted.gatewayFactory).toHaveBeenCalledWith("lim_rotated");

      // Disposing the plugin runs the settings.onChange unsubscriber.
      for (const dispose of disposers) dispose();
      expect(settingsUnsub).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
