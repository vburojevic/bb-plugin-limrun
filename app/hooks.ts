import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";

import { CHANGED_CHANNEL } from "../src/channel";
import type { RpcContract } from "../src/contract";

export function useLimrunRpc() {
  return useRpc<RpcContract>();
}

export function errorText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) return String(cause.message);
  return String(cause);
}

/** A ticking clock for elapsed times; ticks only while `active`. */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

export interface ChangedPayload {
  threadId?: string | null;
  scope?: "global" | "thread" | "devices";
}

export type QueryScope = "global" | "any";

/**
 * Decides whether a realtime event on `CHANGED_CHANNEL` should trigger a
 * refetch for a query:
 * - Global queries (`scope: "global"`, or `threadId: null` without `"any"`)
 *   refetch only on global connection/config events (`scope === "global"` or
 *   legacy `{ threadId: null }`), never on per-thread activity.
 * - `"any"` queries (the org overview page) refetch on every event.
 * - Thread-scoped queries refetch on their own thread, global, or sweep events.
 */
export function shouldRefetchForEvent(
  options: { threadId: string | null; scope?: QueryScope },
  payload: unknown,
): boolean {
  const event = (payload ?? null) as ChangedPayload | null;
  const changed = event?.threadId ?? null;
  const isGlobal = event?.scope === "global" || (event?.scope === undefined && changed === null);

  if (options.scope === "any") return true;
  if (options.scope === "global" || options.threadId === null) {
    return isGlobal;
  }
  return isGlobal || changed === null || changed === options.threadId;
}

/**
 * One RPC read, refetched on matching plugin change signals and, optionally,
 * on a visibility-aware timer that pauses while the document is hidden or
 * `pollPaused` is true.
 */
export function useLimrunQuery<T>(
  load: () => Promise<T>,
  options: {
    threadId: string | null;
    scope?: QueryScope;
    pollMs?: number;
    pollPaused?: boolean;
    deps: unknown[];
  },
) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const pausedRef = useRef(options.pollPaused === true);
  pausedRef.current = options.pollPaused === true;
  // Every fetch gets a number; only the newest one may set state, so an
  // answer for the previous thread never lands in the next one.
  const generation = useRef(0);

  const refetch = useCallback(() => {
    const mine = ++generation.current;
    loadRef.current().then(
      (value) => {
        if (mine !== generation.current) return;
        setData(value);
        setError(null);
      },
      (cause) => {
        if (mine !== generation.current) return;
        setError(errorText(cause));
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, options.deps);

  useEffect(() => {
    setData(null);
    refetch();
  }, [refetch]);

  useRealtime(CHANGED_CHANNEL, (payload: unknown) => {
    if (pausedRef.current) return;
    if (shouldRefetchForEvent({ threadId: options.threadId, scope: options.scope }, payload)) {
      refetch();
    }
  });

  useEffect(() => {
    if (!options.pollMs || options.pollPaused) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer !== null || document.visibilityState === "hidden") return;
      timer = setInterval(() => {
        if (document.visibilityState !== "hidden") refetch();
      }, options.pollMs);
    };
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else {
        refetch();
        start();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [options.pollMs, options.pollPaused, refetch]);

  return { data, error, refetch };
}
