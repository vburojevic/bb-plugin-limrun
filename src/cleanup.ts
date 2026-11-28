/**
 * Stopping devices nobody needs any more, which is the plugin's main job
 * after showing them: Limrun bills every minute a device runs.
 *
 * Two paths:
 *
 * - `stopThreadDevices` runs on `thread.archived` and `thread.deleted`. It
 *   deletes every live instance labeled with that thread, whoever started it.
 * - `sweep` runs at startup and on a schedule, because bb does not replay
 *   events a plugin missed while it was unloaded. It stops devices this
 *   installation labeled (`bb-install`) whose thread is archived or gone, and
 *   CLI-labeled devices (`bb-thread` without `bb-install`) whose thread is
 *   confirmed archived or previously known to this bb instance, while seeding
 *   active `bb-thread` owners and never touching another bb's devices.
 */
import { threadSelector } from "./labels";
import type { Device, DeviceKind, LimrunGateway } from "./limrun";

export type ThreadState = "open" | "archived" | "gone" | "unknown";

export interface CleanupLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface RemoveResult {
  stopped: number;
  failed: number;
  failedThreads: Set<string>;
}

export interface SweepOptions {
  /** Called for live devices whose thread is confirmed open in this bb instance. */
  onOpenThread?: (threadId: string) => void;
  /** True when this bb instance previously owned or tracked `threadId`. */
  isKnownThread?: (threadId: string) => boolean;
  /** Called for threads whose doomed devices all stopped without failure. */
  onStoppedThread?: (threadId: string) => void;
}

const KINDS: DeviceKind[] = ["ios", "xcode"];

async function removeAll(
  gateway: LimrunGateway,
  devices: Device[],
  log: CleanupLog,
  reason: string,
): Promise<RemoveResult> {
  let stopped = 0;
  let failed = 0;
  const failedThreads = new Set<string>();
  for (const device of devices) {
    try {
      await gateway.remove(device.kind, device.id);
      stopped += 1;
      log.info("stopped device", { id: device.id, kind: device.kind, threadId: device.threadId, reason });
    } catch (cause) {
      failed += 1;
      if (device.threadId !== null) failedThreads.add(device.threadId);
      log.warn("could not stop device", {
        id: device.id,
        kind: device.kind,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  return { stopped, failed, failedThreads };
}

export async function stopThreadDevicesDetailed(
  gateway: LimrunGateway,
  threadId: string,
  log: CleanupLog,
  reason: string,
): Promise<RemoveResult> {
  const selector = threadSelector(threadId);
  const lists = await Promise.all(KINDS.map((kind) => gateway.list(kind, { labelSelector: selector, live: true })));
  return removeAll(gateway, lists.flat(), log, reason);
}

export async function stopThreadDevices(
  gateway: LimrunGateway,
  threadId: string,
  log: CleanupLog,
  reason: string,
): Promise<number> {
  return (await stopThreadDevicesDetailed(gateway, threadId, log, reason)).stopped;
}

export async function sweep(
  gateway: LimrunGateway,
  installId: string,
  threadState: (threadId: string) => Promise<ThreadState>,
  log: CleanupLog,
  options: SweepOptions = {},
): Promise<number> {
  const lists = await Promise.all(KINDS.map((kind) => gateway.list(kind, { live: true })));
  const devices = lists.flat();
  const states = new Map<string, ThreadState>();
  const doomed: Device[] = [];
  const doomedThreads = new Set<string>();
  for (const device of devices) {
    // Unlabeled personal devices and devices explicitly owned by another bb install are off-limits.
    if (device.threadId === null) continue;
    if (device.installId !== null && device.installId !== installId) continue;
    let state = states.get(device.threadId);
    if (state === undefined) {
      state = await threadState(device.threadId);
      states.set(device.threadId, state);
    }
    if (device.installId === installId) {
      if (state === "archived" || state === "gone") {
        doomed.push(device);
        doomedThreads.add(device.threadId);
      } else if (state === "open") {
        options.onOpenThread?.(device.threadId);
      }
    } else {
      // CLI/MCP device with `bb-thread` only (no `bb-install`).
      // Never delete on an unconfirmed 404 ("gone") because another bb install in
      // the same Limrun org may own that thread id.
      if (state === "archived" || (state === "gone" && options.isKnownThread?.(device.threadId) === true)) {
        doomed.push(device);
        doomedThreads.add(device.threadId);
      } else if (state === "open") {
        options.onOpenThread?.(device.threadId);
      }
    }
  }
  const result = await removeAll(gateway, doomed, log, "sweep");
  for (const threadId of doomedThreads) {
    if (!result.failedThreads.has(threadId)) options.onStoppedThread?.(threadId);
  }
  return result.stopped;
}

export interface ThreadGoneDeps {
  isKnownMode(threadId: string): boolean;
  forgetMode(threadId: string): void;
  hasRuns(threadId: string): boolean;
  hasKnownDevice(threadId: string): boolean;
  threadGone(threadId: string, reason: string): Promise<number>;
  refreshFollower(): void;
  log: CleanupLog;
}

/**
 * Handles `thread.archived` and `thread.deleted`, skipping threads that never
 * touched Limrun so unrelated thread churn fires zero Limrun API calls.
 */
export async function handleThreadGone(
  threadId: string,
  reason: string,
  forget: boolean,
  deps: ThreadGoneDeps,
): Promise<boolean> {
  const known = deps.isKnownMode(threadId);
  const relevant = known || deps.hasKnownDevice(threadId) || deps.hasRuns(threadId);
  if (forget && known) deps.forgetMode(threadId);
  if (!relevant) return false;
  try {
    await deps.threadGone(threadId, reason);
  } catch (cause) {
    deps.log.warn("could not stop a thread's devices", {
      threadId,
      reason,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
  deps.refreshFollower();
  return true;
}
