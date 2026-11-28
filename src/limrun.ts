/**
 * The plugin's only door to Limrun: list, start, label and stop instances,
 * hand out one instance's stream credentials, and read usage.
 *
 * Everything above this file talks in `Device`, a flat record with no tokens,
 * so nothing that reaches RPC, the CLI or a log can carry a credential by
 * accident. `stream()` is the one method that returns a token, and only the
 * stream-only token when Limrun provides one.
 */
import Limrun, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@limrun/api";

import { installOf, threadOf } from "./labels";

export type DeviceKind = "ios" | "xcode";

export interface Device {
  id: string;
  kind: DeviceKind;
  threadId: string | null;
  installId: string | null;
  displayName: string | null;
  /** `iphone` or `ipad` when bb started it; agents' devices may not say. */
  model: string | null;
  state: string;
  region: string | null;
  createdAt: string;
  endedAt: string | null;
  terminationReason: string | null;
  errorMessage: string | null;
}

/** One simulator's stream: its WebSocket URL and Limrun's stream-only token. */
export interface StreamCredentials {
  url: string;
  token: string;
}

export interface UsageTotals {
  billedMinutes: number;
  runtimeMinutes: number;
  cost: number;
  count: number;
}

export interface Usage {
  from: string;
  to: string;
  ios: UsageTotals;
  xcode: UsageTotals;
}

export interface ListOptions {
  labelSelector?: string;
  /** Only creating, assigned and ready instances. */
  live?: boolean;
  /** Upper bound on records read; Limrun pages its lists. */
  max?: number;
}

export interface CreateIosOptions {
  labels: Record<string, string>;
  displayName: string;
  model: "iphone" | "ipad";
}

/** One remote build or test run on an Xcode sandbox, as Limrun reports it. */
export interface BuildState {
  execId: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  exitCode: number | null;
}

export interface BuildEvent {
  type: string;
  data: string;
}

export interface LimrunGateway {
  list(kind: DeviceKind, options?: ListOptions): Promise<Device[]>;
  get(kind: DeviceKind, id: string): Promise<Device | null>;
  createIos(options: CreateIosOptions): Promise<Device>;
  /** Deletes; an instance that is already gone counts as deleted. */
  remove(kind: DeviceKind, id: string): Promise<void>;
  stream(id: string): Promise<StreamCredentials | null>;
  usage(options: { from: string; to: string }): Promise<Usage>;
  /**
   * The sandbox's latest build. Without `follow` it answers at once (replaying
   * what the sandbox holds); with it, it streams to the build's end. Null when
   * the sandbox has no build yet or is gone.
   */
  latestBuild(
    sandboxId: string,
    options: { execId?: string; follow: boolean; onEvent?: (event: BuildEvent) => void; signal?: AbortSignal },
  ): Promise<BuildState | null>;
  /** The tail of a build's log: the live stream while running, the stored log after. */
  buildLog(sandboxId: string, execId: string): Promise<string | null>;
  /** When a finished build started and ended, as Limrun recorded it. */
  buildTimes(sandboxId: string, execId: string): Promise<{ startedAt: number; endedAt: number } | null>;
}

export const LIVE_STATES = ["creating", "assigned", "ready"] as const;
export const MODEL_LABEL = "bb-model";

/** A Limrun error worth showing to a person, without the raw response. */
export class LimrunFailure extends Error {
  constructor(
    message: string,
    readonly code: "key-rejected" | "not-found" | "rate-limited" | "unavailable" | "failed",
  ) {
    super(message);
    this.name = "LimrunFailure";
  }
}

function connectionDetail(error: APIConnectionError): string | null {
  let current: unknown = error.cause;
  const seen = new Set<unknown>();
  let fallbackMessage: string | null = null;
  while (current !== null && current !== undefined && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof record.code === "string" && record.code.length > 0) return record.code;
    if (typeof record.message === "string") {
      const msg = record.message.trim();
      if (msg.length > 0 && !/^fetch failed$/i.test(msg)) fallbackMessage = msg;
    }
    current = record.cause;
  }
  if (fallbackMessage !== null) return fallbackMessage;
  const own = error.message.trim();
  if (own.length > 0 && own !== "Connection error.") return own;
  return null;
}

export function describeFailure(cause: unknown): LimrunFailure {
  if (cause instanceof LimrunFailure) return cause;
  // In @limrun/api, timeout, abort and connection errors subclass APIError with
  // status === undefined; handle them before HTTP status checks so they never
  // fall through as "HTTP ?".
  if (cause instanceof APIConnectionTimeoutError) {
    return new LimrunFailure("The Limrun request timed out. Try again shortly.", "unavailable");
  }
  if (cause instanceof APIUserAbortError) {
    return new LimrunFailure("The Limrun request was cancelled.", "failed");
  }
  if (cause instanceof APIConnectionError) {
    const detail = connectionDetail(cause);
    return new LimrunFailure(
      detail === null
        ? "Could not reach Limrun. Check the network connection."
        : `Could not reach Limrun (${detail}). Check the network connection.`,
      "unavailable",
    );
  }
  if (cause instanceof APIError) {
    const status = cause.status;
    if (status === undefined) {
      const detail = cause.message.trim();
      return new LimrunFailure(
        detail.length > 0 && detail !== "(no status code or body)"
          ? `Could not reach Limrun (${detail}). Check the network connection.`
          : "Could not reach Limrun. Check the network connection.",
        "unavailable",
      );
    }
    if (status === 401 || status === 403) {
      return new LimrunFailure(
        "Limrun rejected this API key. Check it at console.limrun.com under Settings, API Keys, and paste it again on bb's Limrun page.",
        "key-rejected",
      );
    }
    if (status === 404) return new LimrunFailure("That Limrun instance no longer exists.", "not-found");
    if (status === 429) return new LimrunFailure("Limrun is rate limiting requests. Try again in a minute.", "rate-limited");
    if (status >= 500) {
      return new LimrunFailure(`Limrun is having trouble (HTTP ${status}). Try again shortly.`, "unavailable");
    }
    return new LimrunFailure(`Limrun refused the request (HTTP ${status}).`, "failed");
  }
  if (
    cause instanceof Error &&
    /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|UND_ERR_/i.test(cause.message)
  ) {
    return new LimrunFailure("Could not reach Limrun. Check the network connection.", "unavailable");
  }
  return new LimrunFailure("The Limrun request failed.", "failed");
}

interface RawInstance {
  metadata: {
    id: string;
    createdAt: string;
    displayName?: string;
    labels?: Record<string, string>;
    terminatedAt?: string;
  };
  spec?: { region?: string };
  status: {
    state: string;
    terminationReason?: string;
    errorMessage?: string;
  };
}

export function toDevice(kind: DeviceKind, raw: RawInstance): Device {
  const labels = raw.metadata.labels;
  return {
    id: raw.metadata.id,
    kind,
    threadId: threadOf(labels),
    installId: installOf(labels),
    displayName: raw.metadata.displayName ?? null,
    model: labels?.[MODEL_LABEL] ?? null,
    state: raw.status.state,
    region: raw.spec?.region ?? null,
    createdAt: raw.metadata.createdAt,
    endedAt: raw.metadata.terminatedAt ?? null,
    terminationReason: raw.status.terminationReason ?? null,
    errorMessage: raw.status.errorMessage ?? null,
  };
}

function emptyTotals(): UsageTotals {
  return { billedMinutes: 0, runtimeMinutes: 0, cost: 0, count: 0 };
}

/** Sums one platform's summary, which Limrun keys by region or model. */
export function sumTotals(group: Record<string, Partial<UsageTotals>> | undefined): UsageTotals {
  const totals = emptyTotals();
  for (const entry of Object.values(group ?? {})) {
    totals.billedMinutes += entry.billedMinutes ?? 0;
    totals.runtimeMinutes += entry.runtimeMinutes ?? 0;
    totals.cost += entry.cost ?? 0;
    totals.count += entry.count ?? 0;
  }
  return totals;
}

export function createLimrunGateway(apiKey: string): LimrunGateway {
  const client = new Limrun({ apiKey, maxRetries: 1, timeout: 120_000 });
  type XcodeClient = Awaited<ReturnType<typeof client.xcodeInstances.createClient>>;
  const xcodeClients = new Map<string, Promise<XcodeClient>>();
  const xcodeClient = (sandboxId: string): Promise<XcodeClient> => {
    let pending = xcodeClients.get(sandboxId);
    if (pending === undefined) {
      pending = client.xcodeInstances
        .get(sandboxId)
        .then((instance) => client.xcodeInstances.createClient({ instance, logLevel: "none" }));
      pending.catch(() => xcodeClients.delete(sandboxId));
      xcodeClients.set(sandboxId, pending);
    }
    return pending;
  };
  const resource = (kind: DeviceKind) => (kind === "ios" ? client.iosInstances : client.xcodeInstances);

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      throw describeFailure(cause);
    }
  }

  async function getRaw(kind: DeviceKind, id: string) {
    try {
      return await resource(kind).get(id);
    } catch (cause) {
      if (cause instanceof APIError && cause.status === 404) return null;
      throw describeFailure(cause);
    }
  }

  return {
    list: (kind, options = {}) =>
      guarded(async () => {
        const max = options.max ?? 500;
        const devices: Device[] = [];
        const query = {
          ...(options.labelSelector ? { labelSelector: options.labelSelector } : {}),
          ...(options.live ? { state: LIVE_STATES.join(",") } : {}),
          limit: 100,
        };
        for await (const raw of resource(kind).list(query)) {
          devices.push(toDevice(kind, raw as RawInstance));
          if (devices.length >= max) break;
        }
        return devices;
      }),

    async get(kind, id) {
      const found = await getRaw(kind, id);
      return found === null ? null : toDevice(kind, found as RawInstance);
    },

    createIos: (options) =>
      guarded(async () => {
        const raw = await client.iosInstances.create({
          wait: true,
          metadata: {
            displayName: options.displayName,
            labels: { ...options.labels, [MODEL_LABEL]: options.model },
          },
          spec: { model: options.model },
        });
        return toDevice("ios", raw as RawInstance);
      }),

    async remove(kind, id) {
      try {
        await resource(kind).delete(id);
      } catch (cause) {
        if (cause instanceof APIError && cause.status === 404) return;
        throw describeFailure(cause);
      }
    },

    async stream(id) {
      const found = await getRaw("ios", id);
      if (found === null) return null;
      const status = found.status as { state: string; endpointWebSocketUrl?: string; streamToken?: string };
      // Only the stream-only token goes to a browser, never the full-control `token`.
      if (status.state !== "ready" || !status.endpointWebSocketUrl || !status.streamToken) return null;
      return { url: status.endpointWebSocketUrl, token: status.streamToken };
    },

    async latestBuild(sandboxId, options) {
      try {
        const xcode = await xcodeClient(sandboxId);
        const result = await xcode.observeBuildLogs(options.execId ?? "latest", {
          follow: options.follow,
          ...(options.onEvent ? { onEvent: (event) => options.onEvent!({ type: event.type, data: event.data }) } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return { execId: result.execId, status: result.status, exitCode: result.exitCode ?? null };
      } catch (cause) {
        if (cause instanceof APIError && cause.status === 404) xcodeClients.delete(sandboxId);
        return null;
      }
    },

    async buildLog(sandboxId, execId) {
      const chunks: string[] = [];
      const live = await this.latestBuild(sandboxId, {
        execId,
        follow: false,
        onEvent: (event) => {
          if (event.type === "stdout" || event.type === "stderr") chunks.push(event.data);
        },
      });
      if (live !== null && chunks.length > 0) return chunks.join("").slice(-64 * 1024);
      try {
        const stored = (await client.xcodeInstances.listBuildLogs(sandboxId)).find((log) => log.id === execId);
        if (stored?.downloadUrl === undefined) return null;
        const response = await fetch(stored.downloadUrl);
        return response.ok ? (await response.text()).slice(-64 * 1024) : null;
      } catch {
        return null;
      }
    },

    async buildTimes(sandboxId, execId) {
      try {
        const log = (await client.xcodeInstances.listBuildLogs(sandboxId)).find((entry) => entry.id === execId);
        const startedAt = log?.startedAt === undefined ? NaN : Date.parse(log.startedAt);
        const endedAt = log?.finishedAt === undefined ? NaN : Date.parse(log.finishedAt);
        return Number.isFinite(startedAt) && Number.isFinite(endedAt) ? { startedAt, endedAt } : null;
      } catch {
        return null;
      }
    },

    usage: (options) =>
      guarded(async () => {
        const response = await client.analytics.get({
          from: options.from,
          to: options.to,
          bucket: "day",
        });
        const summary = response.summary as unknown as {
          ios?: Record<string, Partial<UsageTotals>>;
          xcode?: Record<string, Partial<UsageTotals>>;
        };
        return {
          from: options.from,
          to: options.to,
          ios: sumTotals(summary.ios),
          xcode: sumTotals(summary.xcode),
        };
      }),
  };
}
