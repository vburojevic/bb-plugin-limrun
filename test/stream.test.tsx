// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const controlMessages: ArrayBuffer[] = [];
  const keyEvents: unknown[] = [];
  let onStateChange: ((state: { connection: string; videoReady: boolean; controlReady: boolean; duo: boolean; duoState: null }) => void) | undefined;
  let onConnectionStateChange: ((state: string) => void) | undefined;
  const mockStream = {
    start: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(),
    reconnect: vi.fn(),
    bumpActivity: vi.fn(),
    attachVideo: vi.fn(() => vi.fn()),
    updateOptions: vi.fn(),
    getState: vi.fn(() => ({
      connection: "connected" as string,
      videoReady: true,
      controlReady: true,
      duo: false,
      duoState: null,
    })),
    sendControl: vi.fn((data: ArrayBuffer) => controlMessages.push(data)),
    sendKeyEvent: vi.fn((event: unknown) => keyEvents.push(event)),
  };
  const createDeviceStream = vi.fn((options: { onStateChange?: typeof onStateChange; onConnectionStateChange?: typeof onConnectionStateChange }) => {
    onStateChange = options.onStateChange;
    onConnectionStateChange = options.onConnectionStateChange;
    return mockStream;
  });
  return {
    controlMessages,
    keyEvents,
    mockStream,
    createDeviceStream,
    emitState: (state: { connection: string; videoReady: boolean; controlReady: boolean; duo: boolean; duoState: null }) => {
      onStateChange?.(state);
      if (state.connection !== "idle") onConnectionStateChange?.(state.connection);
    },
  };
});

vi.mock("@limrun/ui/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@limrun/ui/core")>();
  return {
    ...actual,
    createDeviceStream: hoisted.createDeviceStream,
  };
});

import { FlatStreamView } from "../app/FlatStreamView";

describe("FlatStreamView", () => {
  beforeEach(() => {
    hoisted.controlMessages.length = 0;
    hoisted.keyEvents.length = 0;
    vi.clearAllMocks();
  });

  it("attaches video, maps mouse touches and keyboard events, resets input on disconnect, and lets Retry taps click cleanly", () => {
    const states: string[] = [];
    let controlReady = true;
    hoisted.mockStream.getState.mockImplementation(() => ({
      connection: controlReady ? ("connected" as const) : ("reconnecting" as const),
      videoReady: controlReady,
      controlReady,
      duo: false,
      duoState: null,
    }));
    const { container, getByRole, unmount } = render(
      <FlatStreamView
        url="wss://fake/ios_1"
        token="stream-token"
        className="limrun-stream"
        autoReconnect
        onConnectionStateChange={(s) => states.push(s)}
      />,
    );

    expect(hoisted.createDeviceStream).toHaveBeenCalledTimes(1);
    expect(hoisted.mockStream.attachVideo).toHaveBeenCalledTimes(1);
    expect(hoisted.mockStream.start).toHaveBeenCalledTimes(1);

    const root = container.firstElementChild as HTMLDivElement;
    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { value: 400, configurable: true });
    Object.defineProperty(video, "videoHeight", { value: 800, configurable: true });
    const rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(rect);
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect);

    // Mouse down -> move -> up sends 3 touch control messages and focuses video.
    fireEvent.mouseDown(root, { button: 0, clientX: 100, clientY: 200 });
    fireEvent.mouseMove(root, { clientX: 110, clientY: 220 });
    fireEvent.mouseUp(root, { button: 0, clientX: 110, clientY: 220 });
    expect(hoisted.controlMessages).toHaveLength(3);
    expect(document.activeElement).toBe(video);

    // R4: Dropping controlReady mid-drag clears active pointers so reconnect does not emit stale moves.
    fireEvent.mouseDown(root, { button: 0, clientX: 100, clientY: 200 });
    expect(hoisted.controlMessages).toHaveLength(4);
    controlReady = false;
    act(() => {
      hoisted.emitState({ connection: "reconnecting", videoReady: false, controlReady: false, duo: false, duoState: null });
    });
    controlReady = true;
    fireEvent.mouseMove(root, { clientX: 120, clientY: 240 });
    expect(hoisted.controlMessages).toHaveLength(4);

    // Keyboard input forwards to sendKeyEvent when video is focused.
    fireEvent.keyDown(video, { key: "a", code: "KeyA", shiftKey: false });
    fireEvent.keyUp(video, { key: "a", code: "KeyA", shiftKey: false });
    expect(hoisted.keyEvents).toEqual([
      { type: "keydown", code: "KeyA", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false },
      { type: "keyup", code: "KeyA", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false },
    ]);

    // Failed state renders Retry button; R5: pointer/touch on Retry must NOT call preventDefault.
    controlReady = false;
    act(() => {
      hoisted.emitState({ connection: "failed", videoReady: false, controlReady: false, duo: false, duoState: null });
    });
    expect(states).toContain("failed");
    const retryBtn = getByRole("button", { name: "Retry" });
    const touchDown = new Event("touchstart", { bubbles: true, cancelable: true });
    retryBtn.dispatchEvent(touchDown);
    expect(touchDown.defaultPrevented).toBe(false);
    fireEvent.click(retryBtn);
    expect(hoisted.mockStream.reconnect).toHaveBeenCalledTimes(1);

    // Terminated state renders status banner.
    act(() => {
      hoisted.emitState({ connection: "terminated", videoReady: false, controlReady: false, duo: false, duoState: null });
    });
    expect(container.textContent).toContain("Instance terminated");

    unmount();
    expect(hoisted.mockStream.dispose).toHaveBeenCalledTimes(1);
  });
});
