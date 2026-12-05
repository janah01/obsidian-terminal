import type { ITerminalAddon, Terminal } from "@xterm/xterm";
import {
  ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { Server } from "node:net";
import { PassThrough } from "node:stream";
import { App } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalPlugin } from "../../../src/main.js";
import {
  DisposerAddon,
  RendererAddon,
} from "../../../src/terminal/emulator-addons.js";
import {
  whileExperimentEnabled,
  type ExperimentSettings,
} from "../../../src/experiments.js";
import { XtermTerminalEmulator } from "../../../src/terminal/emulator.js";
import * as environment from "../../../src/terminal/environment.js";
import {
  ConPtyControlError,
  ConPtyHostPool,
  ConPtyPseudoterminal,
  type Pseudoterminal,
  RefPsuedoterminal,
  WindowsNamedPipeControlChannel,
} from "../../../src/terminal/pseudoterminal.js";
import { writePromise } from "../../../src/terminal/utils.js";
import { microtasks, tick } from "../../support/helpers.js";

// ConPTY consumes the plugin's context; plugin loading and UI setup are outside
// this lifecycle test and would eagerly load unrelated rendering addons.
vi.mock("../../../src/main.js", () => ({
  TerminalPlugin: class {
    // A ConPTY terminal registers its quit hook here.
    public readonly app = {
      workspace: { offref: vi.fn(), on: vi.fn(() => ({})) },
    };

    public readonly register = vi.fn();
    public readonly language = { value: { t: vi.fn((key: string) => key) } };
    public readonly settings = {
      value: { errorNoticeTimeout: 0, prewarmConPty: false },
    };
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
});

class TestAddon implements ITerminalAddon {
  public activate(_terminal: Terminal): void {}
  public dispose(): void {}
}

interface StubDimensions {
  readonly cols: number;
  readonly rows: number;
}
type StubAddons = {
  readonly fit: TestAddon & {
    readonly proposeDimensions: () => StubDimensions | undefined;
  };
  readonly serialize: TestAddon & { readonly serialize: () => string };
};

function stubAddons(
  proposeDimensions: () => StubDimensions | undefined = (): undefined =>
    undefined,
  fit: TestAddon = new TestAddon(),
): StubAddons {
  return {
    fit: Object.assign(fit, { proposeDimensions }),
    serialize: Object.assign(new TestAddon(), { serialize: (): string => "" }),
  };
}

describe("Smooth resize", () => {
  type Backend = "conpty" | "conhost" | "unix";
  const backends: readonly Backend[] = ["conpty", "conhost", "unix"],
    smoothBackends: readonly Backend[] = ["conpty", "unix"];
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    try {
      await close?.();
    } finally {
      close = undefined;
      vi.useRealTimers();
    }
  });

  function openSession(
    on: boolean,
    backend: Backend = "conpty",
    options: {
      readonly pipe?: () => Promise<void>;
      readonly resizable?: boolean;
      readonly webglHook?: boolean;
    } = {},
  ) {
    vi.useFakeTimers();
    let size = { cols: 80, rows: 24 },
      enabled = on;
    const changed = vi.fn<() => void>(),
      event = vi.fn(() => ({ dispose: vi.fn() })),
      canvas = {
        activate: vi.fn(),
        dispose: vi.fn(),
        clearTextureAtlas: vi.fn(),
        onAddTextureAtlasCanvas: event,
        onChangeTextureAtlas: event,
      },
      pixels = document.createElement("canvas"),
      device = {
        _canvas: pixels,
        _setCanvasDevicePixelDimensions:
          vi.fn<(width: number, height: number) => void>(),
      },
      webgl = {
        ...canvas,
        ...(options.webglHook === false ? {} : { _renderer: device }),
        onContextLoss: event,
        onRemoveTextureAtlasCanvas: event,
      },
      renderer = new RendererAddon(
        () => canvas,
        () => webgl,
      ),
      resize = vi
        .fn<(cols: number, rows: number) => Promise<void>>()
        .mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn(() => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: options.pipe ?? vi.fn().mockResolvedValue(undefined),
          ...(options.resizable === false ? {} : { resize }),
          resizeIsAcknowledged: backend === "conpty",
          ...(backend === "conpty" ? { resizeRepaints: true } : {}),
          ...(backend === "unix" ? { resizeSignalsChange: true } : {}),
        })),
        undefined,
        undefined,
        { ...stubAddons(() => size), renderer },
      ),
      enable = vi.spyOn(emulator, "startSmoothResize"),
      redraw = vi.spyOn(renderer, "watchResize"),
      subscribe = vi.fn(emulator.terminal.onResize),
      settings: ExperimentSettings<"smoothResize"> = {
        get value(): ExperimentSettings<"smoothResize">["value"] {
          return { experiments: enabled ? { smoothResize: true } : {} };
        },
        onMutate(accessor, callback) {
          changed.mockImplementation(() => {
            callback(accessor(settings.value));
          });
          return vi.fn(() => {
            changed.mockReset();
          });
        },
      };
    device._setCanvasDevicePixelDimensions.mockImplementation(
      (width, height) => {
        if (pixels.width === width && pixels.height === height) return;
        pixels.width = width;
        pixels.height = height;
        emulator.terminal.refresh(0, emulator.terminal.rows - 1);
      },
    );
    // xterm exposes this event as a getter. Keep its real subscription behind the spy.
    Object.defineProperty(emulator.terminal, "onResize", {
      configurable: true,
      value: subscribe,
    });
    const dispose = whileExperimentEnabled(settings, "smoothResize", () =>
      emulator.startSmoothResize(renderer),
    );
    close = async () => {
      await emulator.close(false);
      dispose();
    };
    return {
      emulator,
      resize,
      enable,
      redraw,
      subscribe,
      renderer,
      device,
      disable() {
        enabled = false;
        changed();
      },
      report(cols: number, rows = 24, required = true) {
        size = { cols, rows };
        return emulator.resize(required);
      },
    };
  }

  async function write(terminal: Terminal, data: string): Promise<void> {
    const parsed = writePromise(terminal, data);
    await vi.advanceTimersByTimeAsync(1);
    await parsed;
  }

  async function enterAlternate(terminal: Terminal): Promise<void> {
    await write(terminal, "\u001b[?1049h");
    expect(terminal.buffer.active.type).toBe("alternate");
  }

  it.each([false, true])(
    "runs the same width drag with the experiment set to %s",
    async (on) => {
      const session = openSession(on);
      await session.emulator.pseudoterminal;
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const mid = session.report(90),
        last = session.report(100);
      expect(session.emulator.terminal.cols).toBe(80);
      expect(session.enable).toHaveBeenCalledTimes(on ? 1 : 0);
      expect(session.redraw).toHaveBeenCalledTimes(on ? 1 : 0);
      if (!on) expect(session.subscribe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(session.emulator.terminal.cols).toBe(100);
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 24],
      ]);
      await vi.advanceTimersByTimeAsync(49);
      const repeat = session.report(100);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 24],
      ]);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([mid, last, repeat]);
    },
  );

  it("sends the latest width with a row change on the 100 ms rhythm", async () => {
    const session = openSession(true);
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const width = session.report(90);
    await vi.advanceTimersByTimeAsync(20);
    const height = session.report(95, 30);
    await vi.advanceTimersByTimeAsync(79);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([width, height]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [95, 30],
    ]);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenCalledTimes(2);
  });

  it("holds the alternate-screen PTY until 150 ms after the last WebGL grid change", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    session.renderer.use("webgl");
    await enterAlternate(terminal);
    await vi.advanceTimersByTimeAsync(16);
    await session.report(80);
    const painted = vi.fn(() => [terminal.cols, session.device._canvas.width]),
      resized = vi.fn(() => {
        terminal.refresh(0, terminal.rows - 1);
      });
    terminal.onResize(resized);
    terminal.onRender(painted);
    const first = session.report(90);
    expect(terminal.cols).toBe(90);
    expect(painted).toHaveBeenCalledAfter(resized);
    painted.mockClear();
    session.device._setCanvasDevicePixelDimensions(321, 201);
    expect(painted).toHaveBeenCalledOnce();
    expect(painted).toHaveLastReturnedWith([90, 321]);
    await vi.advanceTimersByTimeAsync(100);
    const second = session.report(100);
    expect(terminal.cols).toBe(100);
    await vi.advanceTimersByTimeAsync(100);
    const third = session.report(110);
    expect(terminal.cols).toBe(110);
    await vi.advanceTimersByTimeAsync(149);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second, third]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [110, 24],
    ]);
  });

  it.each(smoothBackends)(
    "sends normal-screen columns on the 100 ms rhythm with %s",
    async (backend) => {
      const session = openSession(true, backend),
        { terminal } = session.emulator;
      await session.emulator.pseudoterminal;
      await session.report(80);
      for (const cols of [90, 100, 110]) {
        const current = session.report(cols);
        await vi.advanceTimersByTimeAsync(99);
        expect(terminal.cols).toBe(backend === "unix" ? cols : cols - 10);
        expect(session.resize).toHaveBeenLastCalledWith(cols - 10, 24);
        await vi.advanceTimersByTimeAsync(1);
        await current;
        expect(terminal.cols).toBe(cols);
        expect(session.resize).toHaveBeenLastCalledWith(cols, 24);
      }
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [100, 24],
        [110, 24],
      ]);
    },
  );

  it("sends rows 100 ms apart during a drag and finishes at its last height", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const start = self.performance.now(),
      writes: (StubDimensions & { readonly time: number })[] = [],
      reports: Promise<void>[] = [];
    session.resize.mockImplementation((cols, rows) => {
      writes.push({ time: self.performance.now() - start, cols, rows });
      return Promise.resolve();
    });
    for (let rows = 25; rows <= 31; rows++) {
      if (rows > 25) await vi.advanceTimersByTimeAsync(40);
      reports.push(session.report(80, rows));
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(writes).toEqual([
      { time: 100, cols: 80, rows: 27 },
      { time: 200, cols: 80, rows: 29 },
    ]);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all(reports);
    expect(writes).toEqual([
      { time: 100, cols: 80, rows: 27 },
      { time: 200, cols: 80, rows: 29 },
      { time: 300, cols: 80, rows: 31 },
    ]);
  });

  it("flushes a held Unix width when the program leaves the alternate screen", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const width = session.report(94);
    await vi.advanceTimersByTimeAsync(20);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    await write(terminal, "\u001b[?1049l");
    expect(terminal.buffer.active.type).toBe("normal");
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [94, 24],
    ]);
    await width;
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "keeps ConPTY in step after alternate-screen exit (xterm already resized: %s)",
    async (gridMoved) => {
      const session = openSession(true),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      await session.report(80);
      await vi.advanceTimersByTimeAsync(19);
      const fit = session.report(100, 30);
      // xterm can change the grid independently while the reported fit is queued.
      if (gridMoved) terminal.resize(100, 30);
      await write(terminal, "\u001b[?1049l");
      expect(terminal.buffer.active.type).toBe("normal");
      for (let ms = 0; ms <= 100; ++ms) {
        expect(session.resize.mock.calls.at(-1)).toEqual([
          terminal.cols,
          terminal.rows,
        ]);
        await vi.advanceTimersByTimeAsync(1);
      }
      await fit;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
      ]);
    },
  );

  it("restores the Unix rows immediately when the shell returns during a redraw", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(151);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await write(terminal, "\u001b[?1049l");
    expect(terminal.buffer.active.type).toBe("normal");
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 24],
    ]);
    await Promise.all([away, back]);
    await vi.advanceTimersByTimeAsync(250);
    expect(session.resize).toHaveBeenCalledTimes(3);
  });

  it.each(backends)(
    "handles repeated reports at a settled size with %s",
    async (backend) => {
      const session = openSession(true, backend);
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const repeat = session.report(80);
      await vi.advanceTimersByTimeAsync(99);
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      await vi.advanceTimersByTimeAsync(1);
      await repeat;
      expect(session.resize.mock.calls).toEqual(
        backend === "conpty"
          ? [[80, 24]]
          : [
              [80, 24],
              [80, 24],
            ],
      );
    },
  );

  it.each([false, true])(
    "returns to the original width on the alternate screen with ConPTY (option %s)",
    async (on) => {
      const session = openSession(on),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      await session.report(80);
      await write(terminal, `\u001b[H${"X".repeat(80)}`);
      const grid = [[terminal.cols, terminal.rows]],
        gridTimes: number[] = [],
        writeTimes: number[] = [];
      terminal.onResize(({ cols, rows }) => {
        grid.push([cols, rows]);
        gridTimes.push(self.performance.now());
      });
      session.resize.mockImplementation(() => {
        writeTimes.push(self.performance.now());
        return Promise.resolve();
      });
      for (const cols of [70, 60, 70, 80]) {
        const fit = session.report(cols);
        await vi.advanceTimersByTimeAsync(110);
        await fit;
      }
      expect(session.resize.mock.calls).toEqual(grid);
      expect(writeTimes).toEqual(gridTimes);
      expect(grid).toEqual([
        [80, 24],
        [70, 24],
        [60, 24],
        [70, 24],
        [80, 24],
      ]);
    },
  );

  it.each<Backend>(["unix", "conhost"])(
    "returns to the original width on the alternate screen with %s",
    async (backend) => {
      const session = openSession(true, backend);
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const away = session.report(70);
      expect(session.emulator.terminal.cols).toBe(
        backend === "conhost" ? 80 : 70,
      );
      const back = session.report(80);
      if (backend === "conhost") {
        expect(session.redraw).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(99);
        expect(session.resize.mock.calls).toEqual([[80, 24]]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([away, back]);
        await vi.advanceTimersByTimeAsync(250);
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [80, 24],
        ]);
        return;
      }
      await vi.advanceTimersByTimeAsync(149);
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.resize.mock.calls[1]).toEqual([80, 23]);
      await vi.advanceTimersByTimeAsync(59);
      expect(session.resize).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls.at(-1)).toEqual([80, 24]);
      expect(session.resize).toHaveBeenCalledTimes(3);
    },
  );

  it("restores the latest grid even when the temporary write is still pending at one row", async () => {
    const session = openSession(true, "unix"),
      pending = Promise.withResolvers<undefined>();
    await enterAlternate(session.emulator.terminal);
    await session.report(80, 1);
    session.resize.mockReturnValueOnce(pending.promise);
    const away = session.report(90, 1),
      back = session.report(80, 1);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 2);
    const next = session.report(92, 3);
    await vi.advanceTimersByTimeAsync(60);
    await Promise.all([away, back, next]);
    expect(session.resize.mock.calls).toEqual([
      [80, 1],
      [80, 2],
      [92, 3],
    ]);
    pending.resolve(undefined);
  });

  it("waits 250 ms between Unix redraw writes when a program prints during the width hold", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(99);
    await write(session.emulator.terminal, "progress");
    await vi.advanceTimersByTimeAsync(50);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await vi.advanceTimersByTimeAsync(249);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 24],
    ]);
  });

  it("avoids a temporary Unix height when xterm reflows the normal screen", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await session.report(80);
    const away = session.report(70);
    expect(terminal.cols).toBe(70);
    const back = session.report(80);
    expect(terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
  });

  it("restores the visible Unix grid while a trailing canvas resize is queued", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 23);
    session.renderer.use("canvas");
    const current = session.report(91, 26),
      trailing = session.report(95, 29);
    await vi.advanceTimersByTimeAsync(60);
    expect(terminal.cols).toBe(91);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [91, 26],
    ]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([away, back, current, trailing]);
    expect(terminal.cols).toBe(95);
    expect(session.resize).toHaveBeenLastCalledWith(95, 29);
  });

  it("signals again if a second drag ends at the temporary Unix height", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(90),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    const next = session.report(80, 23);
    await vi.advanceTimersByTimeAsync(149);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
    await vi.advanceTimersByTimeAsync(61);
    await Promise.all([away, back, next]);
    expect(session.resize.mock.calls.slice(2)).toEqual([
      [80, 22],
      [80, 23],
    ]);
  });

  it.each(["disable", "close"])(
    "cleans up a half-finished Unix redraw on %s",
    async (action) => {
      const session = openSession(true, "unix");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      const away = session.report(90),
        back = session.report(80);
      await vi.advanceTimersByTimeAsync(150);
      if (action === "disable") session.disable();
      else {
        await close?.();
        close = undefined;
      }
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls).toEqual(
        action === "disable"
          ? [
              [80, 24],
              [80, 23],
              [80, 24],
            ]
          : [
              [80, 24],
              [80, 23],
            ],
      );
    },
  );

  it.each([
    { action: "disable", gap: 60 },
    { action: "disable", gap: 250 },
    { action: "close", gap: 0 },
  ])(
    "handles $action before the temporary Unix height is sent (redraw gap $gap ms)",
    async ({ action, gap }) => {
      const session = openSession(true, "unix"),
        { terminal } = session.emulator;
      await enterAlternate(terminal);
      // Entering the alternate screen itself counts as parsed output.
      await vi.advanceTimersByTimeAsync(150);
      await session.report(80);
      const away = session.report(70),
        back = session.report(80);
      await vi.advanceTimersByTimeAsync(50);
      if (gap === 250) await write(terminal, "progress");
      expect(session.resize.mock.calls).toEqual([[80, 24]]);
      if (action === "disable") {
        session.disable();
        expect(session.resize.mock.calls).toEqual([
          [80, 24],
          [80, 23],
        ]);
        await vi.advanceTimersByTimeAsync(gap - 1);
        expect(session.resize).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(session.resize).toHaveBeenLastCalledWith(80, 24);
      } else {
        await close?.();
        close = undefined;
      }
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([away, back]);
      expect(session.resize.mock.calls).toEqual(
        action === "disable"
          ? [
              [80, 24],
              [80, 23],
              [80, 24],
            ]
          : [[80, 24]],
      );
    },
  );

  it("cancels the Unix restore when the terminal closes after a live disable", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    session.disable();
    await close?.();
    close = undefined;
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([away, back]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
    ]);
  });

  it("redraws a Unix grid that lands on the temporary height after disable", async () => {
    const session = openSession(true, "unix");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const away = session.report(70),
      back = session.report(80);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.resize).toHaveBeenLastCalledWith(80, 23);
    session.disable();
    const shorter = session.report(80, 23);
    await vi.advanceTimersByTimeAsync(59);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.resize).toHaveBeenLastCalledWith(80, 22);
    await vi.advanceTimersByTimeAsync(59);
    expect(session.resize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([away, back, shorter]);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [80, 23],
      [80, 22],
      [80, 23],
    ]);
  });

  it("restores the ordinary resize method, acknowledgment and grid timing on disable", async () => {
    const session = openSession(true),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const settled = session.report(90);
    await vi.advanceTimersByTimeAsync(150);
    await settled;
    expect(Object.hasOwn(terminal, "resize")).toBe(true);
    session.disable();
    expect(Object.hasOwn(terminal, "resize")).toBe(false);
    await session.report(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
    const next = session.report(100);
    await vi.advanceTimersByTimeAsync(99);
    expect(terminal.cols).toBe(90);
    expect(session.resize).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [100, 24],
    ]);
  });

  it("keeps the canvas grid at 100 ms and discards a trailing canvas size after switching to DOM", async () => {
    const session = openSession(true, "unix");
    session.renderer.use("canvas");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const first = session.report(90),
      second = session.report(100);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(99);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.emulator.terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    const next = session.report(110),
      trailing = session.report(115);
    expect(session.emulator.terminal.cols).not.toBe(115);
    session.renderer.use("dom");
    const dom = session.report(120);
    expect(session.emulator.terminal.cols).toBe(120);
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([first, second, next, trailing, dom]);
    expect(session.emulator.terminal.cols).toBe(120);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [120, 24],
    ]);
  });

  it("uses the ordinary grid and PTY rhythm if the WebGL internals are missing", async () => {
    const session = openSession(true, "unix", { webglHook: false });
    session.renderer.use("webgl");
    // Alternate-screen WebGL would otherwise fit the grid immediately.
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const width = session.report(90);
    await vi.advanceTimersByTimeAsync(99);
    expect(session.emulator.terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(1);
    await width;
    expect(session.emulator.terminal.cols).toBe(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
  });

  it("a trailing ordinary resize cannot overwrite a newer experimental size", async () => {
    const session = openSession(false);
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    const older = session.report(90);
    session.emulator.startSmoothResize(session.renderer);
    const newer = session.report(100);
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([older, newer]);
    expect(session.emulator.terminal.cols).toBe(100);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [100, 24],
    ]);
  });

  it("does not nudge Unix rows when an ordinary width lands after enabling smooth resize", async () => {
    const session = openSession(false, "unix"),
      { terminal } = session.emulator;
    await enterAlternate(terminal);
    await session.report(80);
    const ordinary = session.report(90);
    expect(terminal.cols).toBe(80);
    session.emulator.startSmoothResize(session.renderer);
    await vi.advanceTimersByTimeAsync(100);
    await ordinary;
    expect(terminal.cols).toBe(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
    ]);
    const repeat = session.report(90);
    await vi.advanceTimersByTimeAsync(500);
    await repeat;
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [90, 24],
    ]);
  });

  it.each(backends)(
    "fits the grid while %s piping is pending and delivers only its last size",
    async (backend) => {
      const piped = Promise.withResolvers<undefined>(),
        session = openSession(true, backend, {
          pipe: vi.fn(() => piped.promise),
        }),
        { terminal } = session.emulator,
        fit = vi.spyOn(terminal, "resize");
      await microtasks();
      const first = session.report(90),
        firstWidth = terminal.cols,
        last = session.report(101, 28);
      try {
        expect(firstWidth).toBe(90);
        await vi.advanceTimersByTimeAsync(200);
        expect([terminal.cols, terminal.rows]).toEqual([101, 28]);
        expect(session.resize).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
      }
      await Promise.all([first, last]);
      await vi.advanceTimersByTimeAsync(200);
      expect(session.resize.mock.calls).toEqual([[101, 28]]);
      if (backend === "conhost")
        expect(fit.mock.calls).toEqual([
          [90, 24],
          [101, 28],
        ]);
    },
  );

  it("discards a queued grid fit when the terminal closes during startup", async () => {
    const piped = Promise.withResolvers<undefined>(),
      session = openSession(true, "unix", { pipe: vi.fn(() => piped.promise) }),
      fit = vi.spyOn(session.emulator.terminal, "resize");
    await microtasks();
    const first = session.report(90),
      trailing = session.report(101),
      closing = close?.();
    piped.resolve(undefined);
    await closing;
    close = undefined;
    expect(fit.mock.calls).toEqual([[90, 24]]);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([first, trailing]);
    expect(fit.mock.calls).toEqual([[90, 24]]);
    expect(session.resize).not.toHaveBeenCalled();
  });

  it("rejects required reports and settles optional ones when the PTY fails to start", async () => {
    const debug = vi.spyOn(self.console, "debug").mockImplementation(vi.fn()),
      piped = Promise.withResolvers<undefined>(),
      error = new Error("pipe failed"),
      session = openSession(true, "unix", { pipe: vi.fn(() => piped.promise) }),
      required = expect(session.report(90)).rejects.toBe(error),
      optional = expect(
        session.report(100, 24, false),
      ).resolves.toBeUndefined();
    piped.reject(error);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([required, optional]);
    expect(debug).toHaveBeenCalledWith(error);
    debug.mockClear();
    // Reports can keep arriving after a failed launch, including a mixed batch.
    await session.report(102, 25, false);
    expect(debug).toHaveBeenCalledWith(error);
    expect(session.emulator.terminal.cols).toBe(102);
    expect(session.emulator.terminal.rows).toBe(25);
    const laterRequired = expect(session.report(110)).rejects.toBe(error),
      laterOptional = session.report(110, 24, false);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([laterRequired, laterOptional]);
    expect(session.emulator.terminal.cols).toBe(110);
    expect(session.resize).not.toHaveBeenCalled();
  });

  it("keeps smooth resize stopped after the first renderer notification fails", async () => {
    const session = openSession(true, "unix"),
      { terminal } = session.emulator,
      error = new Error("listener failed"),
      debug = vi.spyOn(console, "debug").mockImplementation(vi.fn());
    const dispose = vi.fn();
    session.subscribe.mockReturnValueOnce({ dispose });
    Object.defineProperty(terminal, "onWriteParsed", {
      value: vi.fn(terminal.onWriteParsed).mockImplementationOnce(() => {
        throw error;
      }),
    });
    await session.emulator.pseudoterminal;
    expect(debug).toHaveBeenCalledWith(error);
    session.disable();
    expect(dispose).toHaveBeenCalledOnce();
    session.renderer.use("dom");
    // A notification already captured by the renderer must also be inert.
    session.redraw.mock.calls[0]?.[0]("dom");
    await enterAlternate(terminal);
    const lead = session.report(80),
      trailing = session.report(95);
    expect(terminal.cols).toBe(80);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([lead, trailing]);
    expect(terminal.cols).toBe(95);
    expect(session.subscribe).toHaveBeenCalledOnce();
  });

  it("rejects every queued report when xterm cannot apply the canvas grid", async () => {
    const session = openSession(true, "unix"),
      error = new Error("grid resize failed");
    session.renderer.use("canvas");
    await session.report(80);
    vi.spyOn(session.emulator.terminal, "resize").mockImplementationOnce(() => {
      throw error;
    });
    const required = expect(session.report(90)).rejects.toBe(error),
      optional = expect(session.report(100, 24, false)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([required, optional]);
    expect(session.resize.mock.calls).toEqual([[80, 24]]);
    expect(session.emulator.terminal.cols).toBe(80);
  });

  it("settles an alternate-screen drag immediately when the PTY has no resize method", async () => {
    const session = openSession(true, "unix", { resizable: false }),
      { terminal } = session.emulator,
      pty = await session.emulator.pseudoterminal,
      getResize = vi.fn<() => undefined>();
    Object.defineProperty(pty, "resize", { get: getResize });
    await enterAlternate(terminal);
    await session.report(92, 28);
    const settled = vi.fn(),
      reports = Promise.all([session.report(80, 28), session.report(92, 28)]);
    void reports.then(settled);
    await microtasks();
    expect(settled).toHaveBeenCalledOnce();
    expect(getResize).toHaveReturnedWith(undefined);
    expect([terminal.cols, terminal.rows]).toEqual([92, 28]);
    const checks = getResize.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(getResize).toHaveBeenCalledTimes(checks);
  });

  it.each([true, false])(
    "retries after an ordinary ConHost write fails (required %s)",
    async (required) => {
      const session = openSession(true, "conhost"),
        error = new Error("ConHost resize failed");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      session.resize.mockRejectedValueOnce(error);
      const report = session.report(90, 24, required),
        outcome = required
          ? expect(report).rejects.toBe(error)
          : expect(report).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      await outcome;
      const retry = session.report(90);
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [90, 24],
      ]);
    },
  );

  it.each([true, false])(
    "matches ordinary resize acknowledgements with the option off (older write rejects first: %s)",
    async (rejectFirst) => {
      const session = openSession(false),
        older = Promise.withResolvers<undefined>(),
        newer = Promise.withResolvers<undefined>(),
        error = new Error("older resize failed"),
        writes = [
          [90, 24],
          [100, 24],
        ];
      await session.emulator.pseudoterminal;
      session.resize
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);
      const first = session.report(90, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      const second = session.report(100, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      expect(session.resize.mock.calls).toEqual(writes);
      if (rejectFirst) {
        older.reject(error);
        newer.resolve(undefined);
      } else {
        newer.resolve(undefined);
        older.reject(error);
      }
      await Promise.all([first, second]);
      await session.report(100, 24, false);
      expect(session.resize.mock.calls).toEqual(
        rejectFirst ? writes : [...writes, [100, 24]],
      );
    },
  );

  it("forgets the PTY size when the grid resize fails, with the option off", async () => {
    const session = openSession(false),
      error = new Error("grid resize failed");
    await session.emulator.pseudoterminal;
    await session.report(90, 24, false);
    await vi.advanceTimersByTimeAsync(150);
    vi.spyOn(session.emulator.terminal, "resize").mockImplementationOnce(() => {
      throw error;
    });
    await session.report(100, 24, false).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(150);
    await session.report(90, 24, false);
    await vi.advanceTimersByTimeAsync(150);
    // 3.30.1 sends the size again after any failure.
    expect(session.resize.mock.calls).toEqual([
      [90, 24],
      [90, 24],
    ]);
  });

  it("a late PTY failure cannot invalidate a newer acknowledgment of the same size", async () => {
    const session = openSession(true),
      pending = Promise.withResolvers<undefined>(),
      error = new Error("old size failed");
    await enterAlternate(session.emulator.terminal);
    await session.report(80);
    session.resize.mockReturnValueOnce(pending.promise);
    const first = expect(session.report(90)).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(150);
    const retry = session.report(90);
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    pending.reject(error);
    await first;
    await session.report(90);
    expect(session.resize.mock.calls).toEqual([
      [80, 24],
      [90, 24],
      [90, 24],
    ]);
  });

  it.each(smoothBackends)(
    "reports a failed %s write to required callers and retries the current size",
    async (backend) => {
      const session = openSession(true, backend),
        error = new Error("resize failed");
      await enterAlternate(session.emulator.terminal);
      await session.report(80);
      session.resize.mockRejectedValueOnce(error);
      const required = expect(session.report(90)).rejects.toBe(error),
        optional = session.report(90, 24, false);
      await vi.advanceTimersByTimeAsync(150);
      await Promise.all([required, optional]);
      const retry = session.report(90);
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(session.resize.mock.calls).toEqual([
        [80, 24],
        [90, 24],
        [90, 24],
      ]);
    },
  );
});

describe("XtermTerminalEmulator lifecycle", () => {
  it.each([
    {
      description: "restores a mid-page scroll position",
      scrollLine: (baseY: number): number => baseY - 2,
      expectedLine: (baseY: number): number => baseY - 2,
    },
    {
      description: "restores the bottom sentinel to the bottom",
      scrollLine: (): number => XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM,
      expectedLine: (baseY: number): number => baseY,
    },
    {
      description: "clamps a scroll position beyond the buffer",
      scrollLine: (baseY: number): number => baseY + 1,
      expectedLine: (baseY: number): number => baseY,
    },
  ])("$description", async ({ scrollLine, expectedLine }) => {
    const baseY = 92;
    const state: XtermTerminalEmulator.State = {
        columns: 80,
        data: Array.from(
          { length: 101 },
          (_, line) => `${String(line)}\r\n`,
        ).join(""),
        rows: 10,
        scrollLine: scrollLine(baseY),
      },
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((terminal: Terminal): Pseudoterminal => {
          expect(terminal.buffer.active.baseY).toBe(baseY);
          return {
            kill: vi.fn(),
            onExit: Promise.resolve(0),
            pipe: vi.fn(),
          };
        }),
        state,
        undefined,
        stubAddons(),
      );
    const scrollToLine = vi.spyOn(emulator.terminal, "scrollToLine"),
      scrollToBottom = vi.spyOn(emulator.terminal, "scrollToBottom");
    try {
      await emulator.pseudoterminal;
      expect(emulator.terminal.buffer.active.baseY).toBe(baseY);
      if (
        scrollLine(baseY) === XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
      ) {
        expect(scrollToBottom).toHaveBeenCalledOnce();
      } else {
        expect(scrollToLine).toHaveBeenCalledWith(expectedLine(baseY));
      }
    } finally {
      await emulator.close(false);
    }
  });

  it("waits for piping before exposing or resizing the pseudoterminal", async () => {
    const created = Promise.withResolvers<Pseudoterminal>(),
      piped = Promise.withResolvers<undefined>(),
      pipeStarted = Promise.withResolvers<undefined>(),
      pseudoterminal: Pseudoterminal = {
        kill: vi.fn(),
        onExit: Promise.resolve(0),
        pipe: vi.fn(() => {
          pipeStarted.resolve(undefined);
          return piped.promise;
        }),
        resize: vi.fn().mockResolvedValue(undefined),
      };
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn(() => created.promise),
      undefined,
      undefined,
      stubAddons(() => ({ cols: 80, rows: 24 })),
    );
    const ready = vi.fn(),
      resized = emulator.resize(true);
    void emulator.pseudoterminal.then(ready);
    try {
      // A pre-session resize must wait for the pseudoterminal instead of
      // reaching a backend that does not exist yet.
      await tick();
      expect(pseudoterminal.resize).not.toHaveBeenCalled();
      created.resolve(pseudoterminal);
      await pipeStarted.promise;
      await tick();
      expect(ready).not.toHaveBeenCalled();
      expect(pseudoterminal.resize).not.toHaveBeenCalled();
      piped.resolve(undefined);
      await resized;
      expect(ready).toHaveBeenCalledWith(pseudoterminal);
      expect(pseudoterminal.resize).toHaveBeenCalledWith(80, 24);
    } finally {
      created.resolve(pseudoterminal);
      piped.resolve(undefined);
      await resized;
      await emulator.close(false);
    }
  });

  it.each([true, false])(
    "kills while piping is pending and joins piping before disposal (required: %s)",
    async (mustClosePseudoterminal) => {
      const pipeStarted = Promise.withResolvers<undefined>(),
        piped = Promise.withResolvers<undefined>(),
        exit = Promise.withResolvers<number>(),
        element = document.body.appendChild(document.createElement("div")),
        lateAddon = new TestAddon(),
        disposeLateAddon = vi.spyOn(lateAddon, "dispose"),
        kill = vi.fn(),
        emulator = new XtermTerminalEmulator(
          element,
          vi.fn((): Pseudoterminal => ({
            kill,
            onExit: exit.promise,
            pipe: vi.fn(async (terminal: Terminal) => {
              pipeStarted.resolve(undefined);
              await piped.promise;
              terminal.loadAddon(lateAddon);
            }),
          })),
          undefined,
          undefined,
          stubAddons(),
        );
      await pipeStarted.promise;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        settled = vi.fn(),
        closing = emulator.close(mustClosePseudoterminal);
      void closing.then(settled);
      try {
        expect(element.isConnected).toBe(false);
        await tick();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();

        piped.resolve(undefined);
        await tick();
        expect(dispose).toHaveBeenCalledOnce();
        expect(disposeLateAddon).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
        exit.resolve(0);
        await closing;
        element.remove();
      }
    },
  );

  it.each(["aborted", "returned", "failed"])(
    "aborts a pending factory and handles its %s result",
    async (result) => {
      const created = Promise.withResolvers<Pseudoterminal>(),
        factory = vi.fn(
          (_terminal: Terminal, _addons: unknown, _signal?: AbortSignal) =>
            created.promise,
        ),
        kill = vi.fn(),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          factory,
          undefined,
          undefined,
          stubAddons(),
        );
      await tick();
      const signal = factory.mock.calls[0]?.[2],
        dispose = vi.spyOn(emulator.terminal, "dispose"),
        closing = emulator.close(true),
        outcome = closing.catch((error: unknown) => error),
        error = new Error("factory failed during close");
      try {
        expect(signal?.aborted).toBe(true);
      } finally {
        if (result === "returned") {
          created.resolve({ kill, onExit: Promise.resolve(0), pipe: vi.fn() });
        } else {
          created.reject(
            result === "aborted" ? new ConPtyControlError("aborted") : error,
          );
        }
        await outcome;
      }
      if (result === "failed") await expect(closing).rejects.toBe(error);
      else await expect(closing).resolves.toBeUndefined();
      expect(kill).toHaveBeenCalledTimes(result === "returned" ? 1 : 0);
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("aborts a warm ConPTY before hello without starting a cold host", async () => {
    // Keep the real control promises, but avoid opening a native pipe or process.
    const server = new Server();
    vi.spyOn(server, "listen").mockImplementation(() => {
      server.emit("listening");
      return server;
    });
    vi.spyOn(environment, "applyEnv").mockResolvedValue({});
    const control = await WindowsNamedPipeControlChannel.create({
        createServer: vi.fn(() => server),
        randomUUID: vi.fn(() => "emulator-test"),
        deferred: true,
      }),
      start = vi.spyOn(control, "start").mockResolvedValue(undefined),
      stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough(),
      host = Object.assign(new ChildProcess(), {
        stdin,
        stdout,
        stderr,
        stdio: [
          stdin,
          stdout,
          stderr,
          null,
          null,
        ] satisfies ChildProcessWithoutNullStreams["stdio"],
      }),
      killHost = vi.spyOn(host, "kill").mockImplementation(() => {
        // Model the process exit observed after an early termination request.
        Object.defineProperty(host, "signalCode", { value: "SIGTERM" });
        host.emit("exit", null, "SIGTERM");
        return true;
      }),
      pool = new ConPtyHostPool(),
      context = new TerminalPlugin(new App(), {
        id: "emulator-test",
        name: "Emulator test",
        version: "0.0.0",
        minAppVersion: "1.4.11",
        description: "Emulator lifecycle test",
        author: "test",
      }),
      dependencies = {
        // A regression must fail promptly instead of hanging in a cold handshake.
        createControl: vi
          .fn()
          .mockRejectedValue(new Error("unexpected cold host")),
        materializeSource: vi.fn().mockResolvedValue("test-host.py"),
        source: Promise.resolve("test host"),
        spawn: vi.fn().mockResolvedValue(host),
        pool,
      };
    vi.spyOn(pool, "acquire").mockReturnValue({ control, host, generation: 0 });
    const pty = new ConPtyPseudoterminal(
        context,
        { executable: "cmd.exe", pythonExecutable: "test-python" },
        dependencies,
      ),
      kill = vi.spyOn(pty, "kill"),
      pipe = vi.spyOn(pty, "pipe"),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn(() => new RefPsuedoterminal(pty)),
        undefined,
        undefined,
        stubAddons(),
      );
    await tick();
    const closing = emulator.close();
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(pipe).toHaveBeenCalledOnce();
      await tick();
      expect(kill).toHaveBeenCalledOnce();
      await closing;
      await expect(emulator.pseudoterminal).rejects.toMatchObject({
        reason: "aborted",
      });
      await expect(pty.shell).rejects.toMatchObject({ reason: "aborted" });
      await expect(pty.onExit).rejects.toMatchObject({ reason: "aborted" });
      expect(killHost).toHaveBeenCalled();
      expect(dependencies.createControl).not.toHaveBeenCalled();
      expect(dependencies.spawn).not.toHaveBeenCalled();
    } finally {
      await control.dispose();
      await closing.catch(vi.fn());
      pool.dispose();
      host.stdin.destroy();
      host.stdout.destroy();
      host.stderr.destroy();
    }
  });

  it("disposes after a pending pipe rejects during close", async () => {
    const pipeStarted = Promise.withResolvers<undefined>(),
      piped = Promise.withResolvers<undefined>(),
      kill = vi.fn(),
      error = new Error("pipe failed"),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill,
          onExit: Promise.resolve(0),
          pipe: vi.fn(() => {
            pipeStarted.resolve(undefined);
            return piped.promise;
          }),
        })),
        undefined,
        undefined,
        stubAddons(),
      );
    await pipeStarted.promise;
    const dispose = vi.spyOn(emulator.terminal, "dispose"),
      closing = emulator.close(false);
    try {
      piped.reject(error);
      await expect(emulator.pseudoterminal).rejects.toBe(error);
      await closing;
      expect(kill).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      piped.reject(error);
      await closing;
    }
  });

  it.each([true, false])(
    "handles a kill failure (required: %s)",
    async (mustClosePseudoterminal) => {
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      const piped = Promise.withResolvers<undefined>(),
        pipeStarted = Promise.withResolvers<undefined>(),
        pipe = vi.fn(() => {
          pipeStarted.resolve(undefined);
          return piped.promise;
        }),
        kill = vi.fn().mockRejectedValue(new Error("seeded kill failure")),
        pseudoterminal: Pseudoterminal = {
          kill,
          onExit: new Promise<number>(() => {}),
          pipe,
        },
        factory = vi.fn(() => pseudoterminal),
        addons = stubAddons(),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          factory,
          undefined,
          undefined,
          addons,
        );

      await pipeStarted.promise;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        closing = emulator.close(mustClosePseudoterminal),
        outcome = closing.catch((error: unknown) => error);
      try {
        await tick();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        piped.resolve(undefined);
        await outcome;
      }
      if (mustClosePseudoterminal)
        await expect(closing).rejects.toThrow("seeded kill failure");
      else await expect(closing).resolves.toBeUndefined();

      expect(factory).toHaveBeenCalledWith(
        expect.anything(),
        emulator.addons,
        expect.any(AbortSignal),
      );
      expect(pipe).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("detaches during startup but lets piping finish before disposal", async () => {
    let resolvePty = (_pty: Pseudoterminal): void => {};
    const element = document.body.appendChild(document.createElement("div")),
      emulator = new XtermTerminalEmulator(
        element,
        () =>
          new Promise<Pseudoterminal>((resolve) => {
            resolvePty = resolve;
          }),
        undefined,
        undefined,
        stubAddons(),
      );
    // Start the asynchronous factory, leaving its result pending.
    await Promise.resolve();
    const dispose = vi.spyOn(emulator.terminal, "dispose"),
      pipe = vi.fn(() => {
        expect(dispose).not.toHaveBeenCalled();
      }),
      kill = vi.fn(),
      closing = emulator.close();
    try {
      expect(element.isConnected).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      resolvePty({ kill, onExit: Promise.resolve(0), pipe });
      await closing;
      element.remove();
    }
    expect(pipe).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("closes cleanly after the pseudoterminal factory fails", async () => {
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn(() => {
        throw new Error("factory failed");
      }),
      undefined,
      undefined,
      stubAddons(),
    );
    const dispose = vi.spyOn(emulator.terminal, "dispose");

    await expect(emulator.pseudoterminal).rejects.toThrow("factory failed");
    await emulator.close(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "detaches before kill settles and disposes before exit (required: %s)",
    async (mustClosePseudoterminal) => {
      let resolveKill = (): void => {},
        resolveExit = (_exit: number): void => {};
      const killed = new Promise<void>((resolve) => {
          resolveKill = resolve;
        }),
        onExit = new Promise<number>((resolve) => {
          resolveExit = resolve;
        }),
        element = document.body.appendChild(document.createElement("div")),
        disposer = new DisposerAddon(() => {
          element.remove();
        }),
        kill = vi.fn(() => killed),
        emulator = new XtermTerminalEmulator(
          element,
          vi.fn((): Pseudoterminal => ({
            kill,
            onExit,
            pipe: vi.fn(),
          })),
          undefined,
          undefined,
          { ...stubAddons(), disposer },
        );

      await emulator.pseudoterminal;
      const dispose = vi.spyOn(emulator.terminal, "dispose"),
        disposeAddon = vi.spyOn(disposer, "dispose"),
        settled = vi.fn(),
        closing = emulator.close(mustClosePseudoterminal);
      void closing.then(settled);
      try {
        expect(element.isConnected).toBe(false);
        await Promise.resolve();
        expect(kill).toHaveBeenCalledOnce();
        expect(dispose).not.toHaveBeenCalled();

        resolveKill();
        await vi.waitFor(() => {
          expect(dispose).toHaveBeenCalledOnce();
        });
        expect(disposeAddon).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
      } finally {
        resolveKill();
        resolveExit(0);
        await closing;
        element.remove();
      }
      expect(settled).toHaveBeenCalledOnce();
    },
  );

  it("applies each xterm resize before sending it to the PTY", async () => {
    const order: string[] = [],
      resize = vi.fn(() => {
        order.push("pty");
        return Promise.resolve();
      }),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
        })),
        undefined,
        undefined,
        stubAddons(() => ({ cols: 132, rows: 43 })),
      );
    await emulator.pseudoterminal;
    const xtermResize = vi
      .spyOn(emulator.terminal, "resize")
      .mockImplementation(() => {
        order.push("xterm");
      });
    vi.useFakeTimers();
    try {
      const resizing = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await resizing;

      expect(xtermResize).toHaveBeenCalledWith(132, 43);
      expect(resize).toHaveBeenCalledWith(132, 43);
      expect(order).toEqual(["xterm", "pty"]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it("coalesces resize requests down to the applied sizes", async () => {
    const dimensions: readonly {
        readonly cols: number;
        readonly rows: number;
      }[] = [
        { cols: 80, rows: 24 },
        { cols: 100, rows: 30 },
        { cols: 132, rows: 43 },
      ],
      resize = vi.fn().mockResolvedValue(undefined);
    let dimensionIndex = 0;
    const emulator = new XtermTerminalEmulator(
      document.createElement("div"),
      vi.fn((): Pseudoterminal => ({
        kill: vi.fn(),
        onExit: Promise.resolve(0),
        pipe: vi.fn(),
        resize,
      })),
      undefined,
      undefined,
      stubAddons(() => dimensions[dimensionIndex]),
    );
    await emulator.pseudoterminal;
    const xtermResize = vi
      .spyOn(emulator.terminal, "resize")
      .mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const first = emulator.resize();
      dimensionIndex = 1;
      const second = emulator.resize();
      dimensionIndex = 2;
      const third = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, second, third]);

      // The throttle drops the middle request; the trailing size still lands.
      expect(xtermResize.mock.calls).toEqual([
        [80, 24],
        [132, 43],
      ]);
      expect(resize).toHaveBeenLastCalledWith(132, 43);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it("repeats identical PTY sizes without resize acknowledgment", async () => {
    const resize = vi.fn().mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
        })),
        undefined,
        undefined,
        stubAddons(() => ({ cols: 80, rows: 24 })),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [80, 24],
      ]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it.each([
    { cols: 100, rows: 24 },
    { cols: 80, rows: 30 },
  ])("skips unchanged PTY sizes and sends $cols by $rows", async (changed) => {
    const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
      resize = vi.fn().mockResolvedValue(undefined),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
          resizeIsAcknowledged: true,
        })),
        undefined,
        undefined,
        stubAddons(dimensions),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([[80, 24]]);

      dimensions.mockReturnValue(changed);
      const resizing = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await resizing;
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [changed.cols, changed.rows],
      ]);
    } finally {
      vi.useRealTimers();
      await emulator.close(false);
    }
  });

  it.each([true, false])(
    "forgets the last PTY size after rejection and retries (required: %s)",
    async (required) => {
      vi.spyOn(console, "debug").mockImplementation(vi.fn());
      const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
        resize = vi.fn().mockResolvedValue(undefined),
        emulator = new XtermTerminalEmulator(
          document.createElement("div"),
          vi.fn((): Pseudoterminal => ({
            kill: vi.fn(),
            onExit: Promise.resolve(0),
            pipe: vi.fn(),
            resize,
            resizeIsAcknowledged: true,
          })),
          undefined,
          undefined,
          stubAddons(dimensions),
        );
      await emulator.pseudoterminal;
      vi.useFakeTimers();
      try {
        const first = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await first;

        const error = new Error("resize failed");
        resize.mockRejectedValueOnce(error);
        dimensions.mockReturnValue({ cols: 100, rows: 30 });
        const failed = emulator
          .resize(required)
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await failed).toBe(required ? error : undefined);

        // A failed resize may have partially applied, invalidating the old size.
        dimensions.mockReturnValue({ cols: 80, rows: 24 });
        const restored = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await restored;
        dimensions.mockReturnValue({ cols: 100, rows: 30 });
        const retry = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await retry;
        const repeated = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await repeated;
        expect(resize.mock.calls).toEqual([
          [80, 24],
          [100, 30],
          [80, 24],
          [100, 30],
        ]);
      } finally {
        vi.useRealTimers();
        await emulator.close(false);
      }
    },
  );

  it("sends a return to the previous size while another PTY resize is pending", async () => {
    const dimensions = vi.fn(() => ({ cols: 80, rows: 24 })),
      resize = vi.fn().mockResolvedValue(undefined),
      pending = Promise.withResolvers<undefined>(),
      emulator = new XtermTerminalEmulator(
        document.createElement("div"),
        vi.fn((): Pseudoterminal => ({
          kill: vi.fn(),
          onExit: Promise.resolve(0),
          pipe: vi.fn(),
          resize,
          resizeIsAcknowledged: true,
        })),
        undefined,
        undefined,
        stubAddons(dimensions),
      );
    await emulator.pseudoterminal;
    vi.useFakeTimers();
    try {
      const first = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await first;

      resize.mockReturnValueOnce(pending.promise);
      dimensions.mockReturnValue({ cols: 100, rows: 30 });
      const delayed = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      dimensions.mockReturnValue({ cols: 80, rows: 24 });
      const restored = emulator.resize();
      await vi.advanceTimersByTimeAsync(1_000);
      await restored;
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
        [80, 24],
      ]);

      // A late completion cannot replace the most recently sent size.
      pending.resolve(undefined);
      await delayed;
      dimensions.mockReturnValue({ cols: 100, rows: 30 });
      for (let count = 0; count < 2; ++count) {
        const resizing = emulator.resize();
        await vi.advanceTimersByTimeAsync(1_000);
        await resizing;
      }
      expect(resize.mock.calls).toEqual([
        [80, 24],
        [100, 30],
        [80, 24],
        [100, 30],
      ]);
    } finally {
      pending.resolve(undefined);
      vi.useRealTimers();
      await emulator.close(false);
    }
  });
});
