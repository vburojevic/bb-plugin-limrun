/**
 * Flat iOS simulator stream view built directly on `@limrun/ui/core`.
 *
 * `@limrun/ui/lite`'s `RemoteControl` lazily imports the 3D foldable Duo view
 * (Three.js + GLTFLoader), which single-file plugin bundlers inline (~600 KB).
 * Using `createDeviceStream` and the control message helpers from
 * `@limrun/ui/core` keeps full touch, multi-touch/Alt-pinch, wheel scrolling,
 * keyboard, paste, and reconnect support with zero Three.js code in the bundle.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type TouchEvent } from "react";
import {
  AMOTION_EVENT,
  ANDROID_KEYS,
  createDeviceStream,
  createInjectKeycodeMessage,
  createSetClipboardMessage,
  createTouchControlMessage,
  createTwoFingerTouchControlMessage,
  type DeviceStream,
  type RemoteControlConnectionState,
} from "@limrun/ui/core";

export interface FlatStreamViewProps {
  url: string;
  token: string;
  className?: string;
  autoReconnect?: boolean;
  onConnectionStateChange?: (state: RemoteControlConnectionState) => void;
}

interface VideoGeometry {
  videoWidth: number;
  videoHeight: number;
  videoRect: DOMRect;
  containerRect: DOMRect;
  actualWidth: number;
  actualHeight: number;
  offsetX: number;
  offsetY: number;
}

interface VideoPoint {
  videoX: number;
  videoY: number;
  videoWidth: number;
  videoHeight: number;
}

interface AltPreview extends VideoPoint {
  containerX: number;
  containerY: number;
  mirrorContainerX: number;
  mirrorContainerY: number;
  mirrorVideoX: number;
  mirrorVideoY: number;
}

interface TwoFingerSession {
  finger0: { x: number; y: number };
  finger1: { x: number; y: number };
  videoSize: { width: number; height: number };
  source: "real-touch" | "alt-mouse";
}

const MOUSE_POINTER_ID = -1;
const WHEEL_POINTER_ID = -3;
const WHEEL_END_MS = 150;

function makeSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function sameStyle(a: CSSProperties, b: CSSProperties): boolean {
  const keysA = Object.keys(a) as (keyof CSSProperties)[];
  return keysA.length === Object.keys(b).length && keysA.every((key) => a[key] === b[key]);
}

export function FlatStreamView({
  url,
  token,
  className,
  autoReconnect = true,
  onConnectionStateChange,
}: FlatStreamViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<DeviceStream | null>(null);
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const altHeldRef = useRef(false);
  const twoFingerRef = useRef<TwoFingerSession | null>(null);
  const wheelStateRef = useRef<{ pos: VideoPoint; endTimer: number } | null>(null);
  const wheelHandlersRef = useRef<{ handle: (event: WheelEvent) => void; end: () => void }>({
    handle: () => {},
    end: () => {},
  });
  const onConnectionRef = useRef(onConnectionStateChange);
  onConnectionRef.current = onConnectionStateChange;

  const [videoReady, setVideoReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [terminated, setTerminated] = useState(false);
  const [videoStyle, setVideoStyle] = useState<CSSProperties>({});
  const [altHeld, setAltHeld] = useState(false);
  const [altPreview, setAltPreview] = useState<AltPreview | null>(null);

  const sessionId = useMemo(makeSessionId, []);
  const sendControl = (data: ArrayBuffer) => streamRef.current?.sendControl(data);

  const getGeometry = (): VideoGeometry | null => {
    const video = videoRef.current;
    const container = containerRef.current;
    if (!video || !container) return null;
    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    if (!videoWidth || !videoHeight) return null;
    const videoRect = video.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const rectWidth = videoRect.width;
    const rectHeight = videoRect.height;
    if (!rectWidth || !rectHeight) return null;
    const videoAspect = videoWidth / videoHeight;
    const rectAspect = rectWidth / rectHeight;
    let actualWidth = rectWidth;
    let actualHeight = rectHeight;
    if (videoAspect > rectAspect) {
      actualHeight = rectWidth / videoAspect;
    } else {
      actualWidth = rectHeight * videoAspect;
    }
    return {
      videoWidth,
      videoHeight,
      videoRect,
      containerRect,
      actualWidth,
      actualHeight,
      offsetX: (rectWidth - actualWidth) / 2,
      offsetY: (rectHeight - actualHeight) / 2,
    };
  };

  const toVideoPoint = (geom: VideoGeometry, clientX: number, clientY: number): VideoPoint => {
    const localX = Math.max(0, Math.min(geom.actualWidth, clientX - geom.videoRect.left - geom.offsetX));
    const localY = Math.max(0, Math.min(geom.actualHeight, clientY - geom.videoRect.top - geom.offsetY));
    return {
      videoX: Math.max(0, Math.min(geom.videoWidth, (localX / geom.actualWidth) * geom.videoWidth)),
      videoY: Math.max(0, Math.min(geom.videoHeight, (localY / geom.actualHeight) * geom.videoHeight)),
      videoWidth: geom.videoWidth,
      videoHeight: geom.videoHeight,
    };
  };

  const toAltPreview = (geom: VideoGeometry, clientX: number, clientY: number): AltPreview => {
    const localX = Math.max(0, Math.min(geom.actualWidth, clientX - geom.videoRect.left - geom.offsetX));
    const localY = Math.max(0, Math.min(geom.actualHeight, clientY - geom.videoRect.top - geom.offsetY));
    const videoX = Math.max(0, Math.min(geom.videoWidth, (localX / geom.actualWidth) * geom.videoWidth));
    const videoY = Math.max(0, Math.min(geom.videoHeight, (localY / geom.actualHeight) * geom.videoHeight));
    const originX = geom.videoRect.left + geom.offsetX - geom.containerRect.left;
    const originY = geom.videoRect.top + geom.offsetY - geom.containerRect.top;
    return {
      containerX: originX + localX,
      containerY: originY + localY,
      mirrorContainerX: originX + (geom.actualWidth - localX),
      mirrorContainerY: originY + (geom.actualHeight - localY),
      videoX,
      videoY,
      mirrorVideoX: geom.videoWidth - videoX,
      mirrorVideoY: geom.videoHeight - videoY,
      videoWidth: geom.videoWidth,
      videoHeight: geom.videoHeight,
    };
  };

  const sendSingleTouch = (pointerId: number, phase: "down" | "move" | "up" | "cancel", point: VideoPoint) => {
    const { videoX, videoY, videoWidth, videoHeight } = point;
    let action: number | null = null;
    let pos: { x: number; y: number } | null = null;
    const pointers = activePointersRef.current;

    switch (phase) {
      case "down":
        if (pointerId !== WHEEL_POINTER_ID) wheelHandlersRef.current.end();
        action = pointers.size === 0 ? AMOTION_EVENT.ACTION_DOWN : AMOTION_EVENT.ACTION_POINTER_DOWN;
        pos = { x: videoX, y: videoY };
        pointers.set(pointerId, pos);
        if (pointerId === MOUSE_POINTER_ID) videoRef.current?.focus();
        break;
      case "move":
        if (pointers.has(pointerId)) {
          action = AMOTION_EVENT.ACTION_MOVE;
          pos = { x: videoX, y: videoY };
          pointers.set(pointerId, pos);
        }
        break;
      case "up":
      case "cancel":
        if (pointers.has(pointerId)) {
          pos = pointers.get(pointerId) ?? null;
          pointers.delete(pointerId);
          action =
            phase === "cancel"
              ? AMOTION_EVENT.ACTION_CANCEL
              : pointers.size === 0
                ? AMOTION_EVENT.ACTION_UP
                : AMOTION_EVENT.ACTION_POINTER_UP;
        }
        break;
    }

    if (action !== null && pos !== null) {
      const buffer = createTouchControlMessage(
        action,
        pointerId,
        videoWidth,
        videoHeight,
        pos.x,
        pos.y,
        1,
        AMOTION_EVENT.BUTTON_PRIMARY,
        AMOTION_EVENT.BUTTON_PRIMARY,
      );
      if (buffer) sendControl(buffer);
    } else if (phase === "up" || phase === "cancel") {
      pointers.delete(pointerId);
    }
  };

  const sendTwoFinger = (
    phase: "down" | "move" | "up",
    videoWidth: number,
    videoHeight: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ) => {
    if (phase === "down") wheelHandlersRef.current.end();
    const action =
      phase === "down"
        ? AMOTION_EVENT.ACTION_DOWN
        : phase === "move"
          ? AMOTION_EVENT.ACTION_MOVE
          : AMOTION_EVENT.ACTION_UP;
    sendControl(createTwoFingerTouchControlMessage(action, videoWidth, videoHeight, x0, y0, x1, y1));
  };

  const handleAltMouse = (phase: "down" | "move" | "up" | "cancel", point: VideoPoint) => {
    const { videoX, videoY, videoWidth, videoHeight } = point;
    const mirrorX = videoWidth - videoX;
    const mirrorY = videoHeight - videoY;
    if (phase === "down") {
      twoFingerRef.current = {
        finger0: { x: videoX, y: videoY },
        finger1: { x: mirrorX, y: mirrorY },
        videoSize: { width: videoWidth, height: videoHeight },
        source: "alt-mouse",
      };
      videoRef.current?.focus();
      sendTwoFinger("down", videoWidth, videoHeight, videoX, videoY, mirrorX, mirrorY);
      return;
    }
    if (phase === "move") {
      if (twoFingerRef.current?.source === "alt-mouse") {
        twoFingerRef.current.finger0 = { x: videoX, y: videoY };
        twoFingerRef.current.finger1 = { x: mirrorX, y: mirrorY };
        sendTwoFinger("move", videoWidth, videoHeight, videoX, videoY, mirrorX, mirrorY);
      }
      return;
    }
    const active = twoFingerRef.current;
    if (active?.source === "alt-mouse") {
      sendTwoFinger(
        "up",
        active.videoSize.width,
        active.videoSize.height,
        active.finger0.x,
        active.finger0.y,
        active.finger1.x,
        active.finger1.y,
      );
      twoFingerRef.current = null;
    }
  };

  const endWheel = () => {
    const active = wheelStateRef.current;
    if (!active) return;
    window.clearTimeout(active.endTimer);
    sendSingleTouch(WHEEL_POINTER_ID, "up", active.pos);
    wheelStateRef.current = null;
  };

  const handleWheel = (event: WheelEvent) => {
    if (!streamRef.current?.getState().controlReady || event.ctrlKey || altHeldRef.current || twoFingerRef.current) {
      return;
    }
    const activeCount = activePointersRef.current.size;
    if (activeCount > 1 || (activeCount === 1 && !activePointersRef.current.has(WHEEL_POINTER_ID))) return;
    const geom = getGeometry();
    if (!geom) return;
    const localX = event.clientX - geom.videoRect.left - geom.offsetX;
    const localY = event.clientY - geom.videoRect.top - geom.offsetY;
    if (localX < 0 || localX > geom.actualWidth || localY < 0 || localY > geom.actualHeight) return;

    const point = toVideoPoint(geom, event.clientX, event.clientY);
    event.preventDefault();
    const scaleX = (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? geom.actualWidth : 1) * (geom.videoWidth / geom.actualWidth);
    const scaleY = (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? geom.actualHeight : 1) * (geom.videoHeight / geom.actualHeight);
    const dx = -event.deltaX * scaleX;
    const dy = -event.deltaY * scaleY;
    const armTimer = (entry: { pos: VideoPoint; endTimer: number }) => {
      window.clearTimeout(entry.endTimer);
      entry.endTimer = window.setTimeout(endWheel, WHEEL_END_MS);
    };

    if (dx === 0 && dy === 0) {
      if (wheelStateRef.current) armTimer(wheelStateRef.current);
      return;
    }

    const startPoint = (): VideoPoint => ({
      videoWidth: point.videoWidth,
      videoHeight: point.videoHeight,
      videoX:
        Math.abs(dx) > Math.abs(dy)
          ? Math.min(Math.max(point.videoX, point.videoWidth * 0.2), point.videoWidth * 0.8)
          : point.videoX,
      videoY:
        Math.abs(dy) >= Math.abs(dx)
          ? Math.min(Math.max(point.videoY, point.videoHeight * 0.2), point.videoHeight * 0.8)
          : point.videoY,
    });
    const stepPoint = (from: VideoPoint): VideoPoint => ({
      ...from,
      videoX: Math.min(Math.max(from.videoX + dx, 0), from.videoWidth),
      videoY: Math.min(Math.max(from.videoY + dy, 0), from.videoHeight),
    });

    let state = wheelStateRef.current;
    if (state) {
      window.clearTimeout(state.endTimer);
    } else {
      const origin = startPoint();
      sendSingleTouch(WHEEL_POINTER_ID, "down", origin);
      state = { pos: origin, endTimer: 0 };
      wheelStateRef.current = state;
    }

    let current = state.pos;
    let next = stepPoint(current);
    if (next.videoX === current.videoX && next.videoY === current.videoY) {
      sendSingleTouch(WHEEL_POINTER_ID, "up", current);
      current = startPoint();
      sendSingleTouch(WHEEL_POINTER_ID, "down", current);
      next = stepPoint(current);
    }
    sendSingleTouch(WHEEL_POINTER_ID, "move", next);
    state.pos = next;
    armTimer(state);
  };

  useEffect(() => {
    wheelHandlersRef.current = { handle: handleWheel, end: endWheel };
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => wheelHandlersRef.current.handle(event);
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      wheelHandlersRef.current.end();
      container.removeEventListener("wheel", onWheel);
    };
  }, []);

  useEffect(() => {
    const setAlt = (next: boolean) => {
      if (altHeldRef.current === next) return;
      altHeldRef.current = next;
      setAltHeld(next);
      if (!next) setAltPreview(null);
      if (streamRef.current?.getState().controlReady) {
        const msg = createInjectKeycodeMessage(
          next ? ANDROID_KEYS.ACTION_DOWN : ANDROID_KEYS.ACTION_UP,
          ANDROID_KEYS.KEYCODE_ALT_LEFT,
          0,
          ANDROID_KEYS.META_NONE,
        );
        if (msg) sendControl(msg);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Alt") setAlt(true);
    };
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Alt") setAlt(false);
    };
    const onBlur = () => setAlt(false);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const resetInputState = () => {
    if (wheelStateRef.current !== null) {
      window.clearTimeout(wheelStateRef.current.endTimer);
      wheelStateRef.current = null;
    }
    activePointersRef.current.clear();
    twoFingerRef.current = null;
  };

  useEffect(() => {
    resetInputState();
    lastSizeRef.current = null;
    setVideoStyle({});
  }, [url]);

  useEffect(() => {
    const stream = createDeviceStream({
      url,
      token,
      sessionId,
      autoReconnect,
      onStateChange: (state) => {
        if (!state.controlReady) resetInputState();
        if (
          state.videoReady ||
          state.connection === "idle" ||
          state.connection === "connecting" ||
          state.connection === "reconnecting"
        ) {
          setVideoReady(state.videoReady);
        }
        setFailed(state.connection === "failed");
        setTerminated(state.connection === "terminated");
      },
      onConnectionStateChange: (state) => onConnectionRef.current?.(state),
    });
    streamRef.current = stream;
    const detach = videoRef.current ? stream.attachVideo(videoRef.current) : undefined;
    stream.start();
    return () => {
      resetInputState();
      stream.dispose();
      detach?.();
      streamRef.current = null;
    };
    // Reconnect only when the endpoint URL changes; token and autoReconnect
    // update live through updateOptions below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, sessionId]);

  useEffect(() => {
    streamRef.current?.updateOptions({ token, autoReconnect });
  }, [token, autoReconnect]);

  useEffect(() => {
    const video = videoRef.current;
    const container = containerRef.current;
    if (!video) return;
    const updateSizing = () => {
      const hasSize = video.videoWidth > 0 && video.videoHeight > 0;
      if (hasSize) lastSizeRef.current = { width: video.videoWidth, height: video.videoHeight };
      const last = lastSizeRef.current;
      const next: CSSProperties =
        !hasSize && last
          ? {
              aspectRatio: `${last.width} / ${last.height}`,
              contain: "size",
              containIntrinsicSize: `${last.width}px ${last.height}px`,
            }
          : {};
      setVideoStyle((current) => (sameStyle(current, next) ? current : next));
    };
    const onResize = () => streamRef.current?.bumpActivity();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(updateSizing) : null;
    observer?.observe(video);
    if (container) observer?.observe(container);
    video.addEventListener("loadedmetadata", updateSizing);
    video.addEventListener("resize", updateSizing);
    video.addEventListener("resize", onResize);
    updateSizing();
    return () => {
      observer?.disconnect();
      video.removeEventListener("loadedmetadata", updateSizing);
      video.removeEventListener("resize", updateSizing);
      video.removeEventListener("resize", onResize);
    };
  }, [url]);

  const handlePointer = (event: MouseEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>) => {
    const target = event.target as Element | null;
    if (target !== null && typeof target.closest === "function" && target.closest("button")) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const geom = getGeometry();
    if (!("touches" in event) && geom) {
      if (event.type === "mousemove") {
        setAltPreview(altHeldRef.current ? toAltPreview(geom, event.clientX, event.clientY) : null);
      } else if (event.type === "mouseleave") {
        setAltPreview(null);
      }
    }
    if (!streamRef.current?.getState().controlReady) {
      resetInputState();
      return;
    }
    if (!videoRef.current || !geom) return;

    if ("touches" in event) {
      const touches = event.touches;
      const changed = event.changedTouches;
      let phase: "down" | "move" | "up" | "cancel";
      switch (event.type) {
        case "touchstart":
          phase = "down";
          break;
        case "touchmove":
          phase = "move";
          break;
        case "touchend":
          phase = "up";
          break;
        case "touchcancel":
          phase = "cancel";
          break;
        default:
          return;
      }
      if (touches.length === 2) {
        const t0 = touches[0]!;
        const t1 = touches[1]!;
        const p0 = toVideoPoint(geom, t0.clientX, t0.clientY);
        const p1 = toVideoPoint(geom, t1.clientX, t1.clientY);
        if (twoFingerRef.current) {
          if (twoFingerRef.current.source === "real-touch") {
            twoFingerRef.current.finger0 = { x: p0.videoX, y: p0.videoY };
            twoFingerRef.current.finger1 = { x: p1.videoX, y: p1.videoY };
            sendTwoFinger("move", p0.videoWidth, p0.videoHeight, p0.videoX, p0.videoY, p1.videoX, p1.videoY);
          }
        } else {
          twoFingerRef.current = {
            finger0: { x: p0.videoX, y: p0.videoY },
            finger1: { x: p1.videoX, y: p1.videoY },
            videoSize: { width: p0.videoWidth, height: p0.videoHeight },
            source: "real-touch",
          };
          sendTwoFinger("down", p0.videoWidth, p0.videoHeight, p0.videoX, p0.videoY, p1.videoX, p1.videoY);
        }
        return;
      }
      if (touches.length < 2 && twoFingerRef.current?.source === "real-touch") {
        const active = twoFingerRef.current;
        sendTwoFinger(
          "up",
          active.videoSize.width,
          active.videoSize.height,
          active.finger0.x,
          active.finger0.y,
          active.finger1.x,
          active.finger1.y,
        );
        twoFingerRef.current = null;
        return;
      }
      if (touches.length > 2) return;
      const touch = changed[0];
      if (touch) {
        sendSingleTouch(touch.identifier, phase, toVideoPoint(geom, touch.clientX, touch.clientY));
      }
      return;
    }

    const inAltMode = twoFingerRef.current?.source === "alt-mouse";
    let phase: "down" | "move" | "up" | null = null;
    switch (event.type) {
      case "mousedown":
        if (event.button === 0) phase = "down";
        break;
      case "mousemove":
        if (inAltMode || activePointersRef.current.has(MOUSE_POINTER_ID)) phase = "move";
        break;
      case "mouseup":
        if (event.button === 0) phase = "up";
        break;
      case "mouseleave":
        if (inAltMode || activePointersRef.current.has(MOUSE_POINTER_ID)) phase = "up";
        break;
    }
    if (!phase) return;
    const point = toVideoPoint(geom, event.clientX, event.clientY);
    if (altHeldRef.current || inAltMode) {
      handleAltMouse(phase, point);
    } else {
      sendSingleTouch(MOUSE_POINTER_ID, phase, point);
    }
  };

  const handleKey = (event: KeyboardEvent<HTMLVideoElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (document.activeElement !== videoRef.current) return;
    if (!streamRef.current?.getState().controlReady) return;

    if (event.type === "keydown") {
      if (event.key.toLowerCase() === "v" && (event.metaKey || event.ctrlKey)) {
        navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) sendControl(createSetClipboardMessage(text, true));
          })
          .catch(() => {});
        return;
      }
      if (event.key.toLowerCase() === "m" && (event.metaKey || event.ctrlKey)) {
        sendControl(createInjectKeycodeMessage(ANDROID_KEYS.ACTION_DOWN, ANDROID_KEYS.MENU, 0, ANDROID_KEYS.META_NONE));
        sendControl(createInjectKeycodeMessage(ANDROID_KEYS.ACTION_UP, ANDROID_KEYS.MENU, 0, ANDROID_KEYS.META_NONE));
        return;
      }
    }

    const isLetter = event.code >= "KeyA" && event.code <= "KeyZ";
    const capsLock = typeof event.getModifierState === "function" && event.getModifierState("CapsLock");
    const shiftKey = isLetter ? event.shiftKey !== capsLock : event.shiftKey;
    streamRef.current.sendKeyEvent({
      type: event.type === "keydown" ? "keydown" : "keyup",
      code: event.code,
      shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    });
  };

  return (
    <div
      ref={containerRef}
      className={["rc-container", className].filter(Boolean).join(" ")}
      style={{ touchAction: "none" }}
      onMouseDown={handlePointer}
      onMouseMove={handlePointer}
      onMouseUp={handlePointer}
      onMouseLeave={handlePointer}
      onTouchStart={handlePointer}
      onTouchMove={handlePointer}
      onTouchEnd={handlePointer}
      onTouchCancel={handlePointer}
    >
      {altHeld && altPreview !== null ? (
        <>
          <div
            className="rc-touch-indicator"
            style={{ left: `${altPreview.containerX}px`, top: `${altPreview.containerY}px` }}
          />
          <div
            className="rc-touch-indicator"
            style={{ left: `${altPreview.mirrorContainerX}px`, top: `${altPreview.mirrorContainerY}px` }}
          />
        </>
      ) : null}
      <video
        ref={videoRef}
        className={["rc-video", "rc-video-frameless", !videoReady && "rc-video-loading"].filter(Boolean).join(" ")}
        style={videoStyle}
        autoPlay
        playsInline
        muted
        tabIndex={0}
        onKeyDown={handleKey}
        onKeyUp={handleKey}
        onClick={() => videoRef.current?.focus()}
        onFocus={() => {
          if (videoRef.current) videoRef.current.style.outline = "none";
        }}
        onBlur={() => {
          if (videoRef.current) videoRef.current.style.outline = "none";
        }}
      />
      {terminated ? (
        <div className="rc-terminated" role="status">
          <div className="rc-terminated-title">Instance terminated</div>
          <div className="rc-terminated-message">This instance no longer exists and can't be reconnected.</div>
        </div>
      ) : failed ? (
        <button
          type="button"
          className="rc-retry-button"
          onClick={(event) => {
            event.stopPropagation();
            streamRef.current?.reconnect();
          }}
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}
