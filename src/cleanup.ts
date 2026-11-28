/**
 * Stopping devices nobody needs any more, which is the plugin's main job
 * after showing them: Limrun bills every minute a device runs.
 *
 * Two paths:
 *
 * - `stopThreadDevices` runs on `thread.archived` and `thread.deleted`. It
 *   deletes every live instance labeled with that thread, whoever started it.
 * - `sweep` runs at startup and on a schedule, because bb does not replay
 *   events a plugin missed while it was unloaded. It only considers devices
 *   this installation labeled (`bb-install`), so it never stops a device
 *   another bb or another person in the same Limrun org owns.
 */
import { INSTALL_LABEL, threadSelector } from "./labels";
import type { Device, DeviceKind, LimrunGateway } from "./limrun";

export type ThreadState = "open" | "archived" | "gone" | "unknown";

export interface CleanupLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

const KINDS: DeviceKind[] = ["ios", "xcode"];

async function removeAll(gateway: LimrunGateway, devices: Device[], log: CleanupLog, reason: string) {
  let stopped = 0;
  for (const device of devices) {
    try {
      await gateway.remove(device.kind, device.id);
      stopped += 1;
      log.info("stopped device", { id: device.id, kind: device.kind, threadId: device.threadId, reason });
    } catch (cause) {
      log.warn("could not stop device", {
        id: device.id,
        kind: device.kind,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  return stopped;
}

export async function stopThreadDevices(
  gateway: LimrunGateway,
  threadId: string,
  log: CleanupLog,
  reason: string,
): Promise<number> {
  const selector = threadSelector(threadId);
  const lists = await Promise.all(KINDS.map((kind) => gateway.list(kind, { labelSelector: selector, live: true })));
  return removeAll(gateway, lists.flat(), log, reason);
}

export async function sweep(
  gateway: LimrunGateway,
  installId: string,
  threadState: (threadId: string) => Promise<ThreadState>,
  log: CleanupLog,
  onOpenThread?: (threadId: string) => void,
): Promise<number> {
  const selector = `${INSTALL_LABEL}=${installId}`;
  const lists = await Promise.all(KINDS.map((kind) => gateway.list(kind, { labelSelector: selector, live: true })));
  const devices = lists.flat();
  const states = new Map<string, ThreadState>();
  const doomed: Device[] = [];
  for (const device of devices) {
    // A device labeled by this install but naming no thread is the person's
    // own; leave it.
    if (device.threadId === null || device.installId !== installId) continue;
    let state = states.get(device.threadId);
    if (state === undefined) {
      state = await threadState(device.threadId);
      states.set(device.threadId, state);
    }
    if (state === "archived" || state === "gone") {
      doomed.push(device);
    } else if (state === "open") {
      onOpenThread?.(device.threadId);
    }
  }
  return removeAll(gateway, doomed, log, "sweep");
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
