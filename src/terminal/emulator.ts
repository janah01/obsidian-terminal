import {
  type Fixed,
  SI_PREFIX_SCALE,
  activeSelf,
  anyToError,
  asyncDebounce,
  deepFreeze,
  dynamicRequire,
  dynamicRequireLazy,
  fixTyped,
  importable,
  launderUnchecked,
  markFixed,
} from "@polyipseity/obsidian-plugin-library";
import type {
  IDisposable,
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal,
} from "@xterm/xterm";
import get from "es-toolkit/compat/get";
import { noop, throttle } from "es-toolkit/function";
import type { ChildProcessByStdio } from "node:child_process";
import type { AsyncOrSync } from "ts-essentials";
import { BUNDLE } from "../imports.js";
import {
  TERMINAL_EMULATOR_RESIZE_WAIT,
  TERMINAL_PTY_REDRAW_WAIT,
  TERMINAL_PTY_REDRAW_WAIT_BUSY,
  TERMINAL_PTY_RESIZE_WAIT,
  TERMINAL_PTY_SETTLE_WAIT,
} from "../magic.js";
import { spawnPromise } from "../utils.js";
import { ConPtyReflow } from "./conpty-reflow.js";
import type { RendererAddon } from "./emulator-addons.js";
import { applyEnv } from "./environment.js";
import { ConPtyControlError, type Pseudoterminal } from "./pseudoterminal.js";
import { writePromise } from "./utils.js";

const childProcess = dynamicRequire<typeof import("node:child_process")>(
    BUNDLE,
    "node:child_process",
  ),
  xterm = dynamicRequireLazy<typeof import("@xterm/xterm")>(
    BUNDLE,
    "@xterm/xterm",
  ),
  xtermAddonFit = dynamicRequireLazy<typeof import("@xterm/addon-fit")>(
    BUNDLE,
    "@xterm/addon-fit",
  ),
  xtermAddonSerialize = dynamicRequireLazy<
    typeof import("@xterm/addon-serialize")
  >(BUNDLE, "@xterm/addon-serialize");

export const SUPPORTS_EXTERNAL_TERMINAL_EMULATOR = importable(
  BUNDLE,
  "node:child_process",
);

export interface ExternalTerminalSpawnOptions {
  readonly cwd?: string | undefined;
  readonly environment?: readonly (readonly [string, string])[] | undefined;
}

/** An addons.serialize override must depend only on state covered by the cache key. */
interface HistorySnapshot {
  readonly state: XtermTerminalEmulator.State;
  readonly baseY: number;
  readonly length: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly writeKey: string;
}

/**
 * An unknown xterm representation falls back to fresh serialization.
 * Do not call serialize() synchronously from an empty chunk's write callback
 * or from an xterm event listener during reset().
 */
function historyWriteKey(terminal: Terminal): string | undefined {
  const core: unknown = get(terminal, ["_core"]);
  if (terminal.buffer.active.type === "normal") {
    // A non-empty chunk still counts as pending during its write callback,
    // so the callback sees fresh output before onWriteParsed fires.
    return get(core, ["_writeBuffer", "_pendingData"]) === 0
      ? "normal"
      : undefined;
  }
  // SerializeAddon 0.14 appends the current SGR even with both exclusions.
  // These attributes are shared by the normal and alternate screens.
  const attrs: unknown = get(core, ["_inputHandler", "_curAttrData"]),
    fg: unknown = get(attrs, ["fg"]),
    bg: unknown = get(attrs, ["bg"]),
    extended: unknown = get(attrs, ["extended", "ext"]);
  return typeof fg === "number" &&
    typeof bg === "number" &&
    typeof extended === "number"
    ? `${String(fg)}/${String(bg)}/${String(extended)}`
    : undefined;
}

export async function spawnExternalTerminalEmulator(
  executable: string,
  args?: readonly string[],
  options: ExternalTerminalSpawnOptions = {},
): Promise<ChildProcessByStdio<null, null, null>> {
  const { cwd, environment } = options;
  const childProcess2 = await childProcess;
  const ret = await spawnPromise(async () =>
    childProcess2.spawn(executable, args ?? [], {
      cwd,
      detached: true,
      env: await applyEnv({ fixed: "external", profile: environment }),
      shell: true,
      stdio: ["ignore", "ignore", "ignore"],
    }),
  );
  try {
    ret.unref();
  } catch (error) {
    self.console.warn(error);
  }
  return ret;
}

interface GridSize {
  readonly cols: number;
  readonly rows: number;
}

interface PendingResize {
  readonly required: boolean;
  readonly resolve: (result?: Promise<void>) => void;
  readonly reject: (error: unknown) => void;
}

interface RedrawDelay {
  readonly due: number;
  readonly gap: number;
}

function settleReports(
  reports: PendingResize[],
  log: (error: unknown) => void,
  send?: () => Promise<void>,
): void {
  const pending = reports.splice(0),
    write = send?.(),
    optional =
      !pending.length || pending.some(({ required }) => !required)
        ? write?.catch(log)
        : undefined;
  for (const { resolve, required } of pending) {
    resolve(required ? write : optional);
  }
}

/** Both resizers share the last write, including its acknowledgement. */
class PTYSize {
  public last?: GridSize;
  public confirmed = false;

  public matches(cols: number, rows: number): boolean {
    return cols === this.last?.cols && rows === this.last.rows;
  }

  public async write(
    pty: Pseudoterminal,
    cols: number,
    rows: number,
    isCurrentOrdinaryResize?: () => boolean,
  ): Promise<void> {
    const size = { cols, rows };
    this.last = size;
    this.confirmed = false;
    try {
      await pty.resize?.(cols, rows);
      if (this.last === size) this.confirmed = true;
    } catch (error) {
      if (this.last === size) {
        this.last = undefined;
        this.confirmed = false;
      } else if (isCurrentOrdinaryResize?.()) {
        // On the ordinary path, a failure invalidates an earlier acknowledgement.
        // A newer write that is still pending can confirm its size afterwards.
        this.confirmed = false;
      }
      throw error;
    }
  }
}

/** One enabled terminal. Deadlines run from a grid change or a PTY write,
 * so duplicate reports cannot postpone either one. */
class SmoothResize {
  #pendingGrid?: GridSize;
  #gridAt = -Infinity;
  #changedAt = -Infinity;
  #writtenAt = -Infinity;
  #parsedAt = -Infinity;
  // A redraw belongs to the PTY write the grid moved away from. A later
  // ordinary write can supersede it even after smooth resize has started.
  #sizeLeftByGrid?: GridSize;
  readonly #reports: PendingResize[] = [];
  #gridTimer?: number;
  #ptyTimer?: number;
  #restoreTimer?: number;
  #redrawGap = 0;
  readonly #listeners: readonly IDisposable[];

  public constructor(
    private readonly terminal: Terminal,
    private readonly pty: Pseudoterminal,
    private readonly ptySize: PTYSize,
    public mode: RendererAddon.RendererOption,
    private readonly resizeGrid: (cols: number, rows: number) => void,
    private readonly resizeConPty?: () => Promise<void>,
  ) {
    const listeners: IDisposable[] = [];
    this.#listeners = listeners;
    try {
      listeners.push(
        terminal.onResize(({ cols, rows }) => {
          this.#changedAt = self.performance.now();
          const last = ptySize.last;
          if (last && (cols !== last.cols || rows !== last.rows))
            this.#sizeLeftByGrid = last;
        }),
      );
      listeners.push(
        terminal.buffer.onBufferChange(({ type }) => {
          if (type !== "normal" || !this.#reports.length) return;
          const heldWidth =
              this.#leftPTYSize && terminal.rows === ptySize.last?.rows,
            behindGrid =
              this.#inStep && !ptySize.matches(terminal.cols, terminal.rows);
          if (!heldWidth && !behindGrid && this.#restoreTimer === undefined)
            return;
          // The returning shell needs the current grid for its first output.
          self.clearTimeout(this.#restoreTimer);
          this.#restoreTimer = undefined;
          if (this.#pendingGrid) this.#applyGrid(true);
          else this.#schedulePTY(true);
        }),
      );
      listeners.push(
        terminal.onWriteParsed(() => {
          this.#parsedAt = self.performance.now();
        }),
      );
    } catch (error) {
      for (const listener of listeners) listener.dispose();
      throw error;
    }
  }

  get #leftPTYSize(): boolean {
    return (
      this.#sizeLeftByGrid !== undefined &&
      this.#sizeLeftByGrid === this.ptySize.last
    );
  }

  get #inStep(): boolean {
    // ConPTY lays out output at the PTY's size on both screens.
    // Queue each grid change for the host at the cadence of the fits.
    return this.pty.resizeRepaints === true;
  }

  public resize(size: GridSize, required: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#reports.push({ reject, required, resolve });
      this.#pendingGrid = size;
      if (
        (this.mode === "canvas" || this.#inStep) &&
        (size.cols !== this.terminal.cols || size.rows !== this.terminal.rows)
      ) {
        const wait =
          this.#gridAt +
          TERMINAL_EMULATOR_RESIZE_WAIT * SI_PREFIX_SCALE -
          self.performance.now();
        if (wait > 0) {
          this.#gridTimer ??= self.setTimeout(() => {
            this.#applyGrid();
          }, Math.ceil(wait));
          return;
        }
      }
      this.#applyGrid();
    });
  }

  #applyGrid(atOnce = false): void {
    self.clearTimeout(this.#gridTimer);
    this.#gridTimer = undefined;
    const grid = this.#pendingGrid;
    if (!grid) return;
    this.#pendingGrid = undefined;
    const changed =
      grid.cols !== this.terminal.cols || grid.rows !== this.terminal.rows;
    if (changed || this.#gridAt === -Infinity)
      this.#gridAt = self.performance.now();
    try {
      this.resizeGrid(grid.cols, grid.rows);
    } catch (error) {
      for (const request of this.#reports.splice(0)) request.reject(error);
      return;
    }
    this.#schedulePTY(atOnce || (changed && this.#inStep));
  }

  #schedulePTY(atOnce = false): void {
    if (
      !this.#reports.length ||
      this.#pendingGrid ||
      this.#restoreTimer !== undefined
    )
      return;
    self.clearTimeout(this.#ptyTimer);
    if (this.resizeConPty && this.pty.resize) {
      // The queue must see even a return to the last acknowledged size.
      this.#settleReports(this.resizeConPty);
      return;
    }
    const { terminal, pty, ptySize } = this,
      { cols, rows } = terminal,
      alternate = terminal.buffer.active.type === "alternate",
      last = ptySize.last,
      same = ptySize.matches(cols, rows);
    if (
      !pty.resize ||
      (same &&
        ptySize.confirmed &&
        ((!this.#leftPTYSize && pty.resizeIsAcknowledged) ||
          (this.#leftPTYSize && !alternate && pty.resizeSignalsChange)))
    ) {
      this.#sizeLeftByGrid = undefined;
      this.#settleReports();
      return;
    }
    const holdWidth =
        !this.#inStep &&
        alternate &&
        rows === last?.rows &&
        (!same || this.#leftPTYSize),
      due = holdWidth
        ? this.#changedAt + TERMINAL_PTY_SETTLE_WAIT * SI_PREFIX_SCALE
        : this.#writtenAt + TERMINAL_PTY_RESIZE_WAIT * SI_PREFIX_SCALE,
      wait = due - self.performance.now();
    if (!atOnce && wait > 0) {
      this.#ptyTimer = self.setTimeout(() => {
        this.#schedulePTY();
      }, Math.ceil(wait));
      return;
    }
    if (alternate && same && this.#leftPTYSize && pty.resizeSignalsChange) {
      // The kernel signals a different size. Restore the current grid even
      // if the first write has yet to settle or a new drag has started.
      const gap = this.#nudge(cols, rows);
      this.#restoreTimer = self.setTimeout(() => {
        this.#restoreTimer = undefined;
        if (ptySize.matches(terminal.cols, terminal.rows)) {
          // A new drag ended on the temporary height. It needs its own signal.
          this.#schedulePTY();
          return;
        }
        const restore = (): Promise<void> =>
          this.#write(terminal.cols, terminal.rows);
        if (this.#pendingGrid) void restore().catch(this.#log);
        else this.#settleReports(restore);
      }, gap);
      return;
    }
    this.#settleReports(() => this.#write(cols, rows));
  }

  #settleReports(send?: () => Promise<void>): void {
    settleReports(this.#reports, this.#log, send);
  }

  readonly #log = (error: unknown): void => {
    activeSelf(this.terminal.element).console.debug(error);
  };

  #nudge(cols: number, rows: number): number {
    const now = self.performance.now(),
      busy = now - this.#parsedAt < TERMINAL_PTY_SETTLE_WAIT * SI_PREFIX_SCALE,
      gap =
        (busy ? TERMINAL_PTY_REDRAW_WAIT_BUSY : TERMINAL_PTY_REDRAW_WAIT) *
        SI_PREFIX_SCALE;
    this.#redrawGap = gap;
    void this.#write(cols, rows === 1 ? 2 : rows - 1).catch(this.#log);
    return gap;
  }

  #write(cols: number, rows: number): Promise<void> {
    this.#writtenAt = self.performance.now();
    const write = this.ptySize.write(this.pty, cols, rows),
      { cols: gridCols, rows: gridRows } = this.terminal;
    this.#sizeLeftByGrid = this.ptySize.matches(gridCols, gridRows)
      ? undefined
      : this.ptySize.last;
    return write;
  }

  /** Hand unfinished work to the ordinary resizer unless the terminal is closing. */
  public stop(
    resume?: (size: GridSize, redraw?: RedrawDelay) => Promise<void>,
  ): void {
    for (const listener of this.#listeners) listener.dispose();
    self.clearTimeout(this.#gridTimer);
    self.clearTimeout(this.#ptyTimer);
    self.clearTimeout(this.#restoreTimer);
    const { cols, rows } = this.#pendingGrid ?? this.terminal;
    this.#pendingGrid = undefined;
    if (
      (!this.#reports.length && this.#restoreTimer === undefined) ||
      !resume
    ) {
      this.#settleReports();
      return;
    }
    let restoring = this.#restoreTimer !== undefined;
    if (this.#leftPTYSize && this.ptySize.matches(cols, rows)) {
      if (
        this.pty.resizeSignalsChange &&
        this.terminal.buffer.active.type === "alternate"
      ) {
        this.#nudge(cols, rows);
        restoring = true;
      } else if (this.pty.resizeRepaints && !this.resizeConPty) {
        // A grid change outside this resizer can leave ConPTY behind.
        // Have the ordinary resizer send the handoff size even after a late ack.
        this.ptySize.last = undefined;
        this.ptySize.confirmed = false;
      }
    }
    const redraw = restoring
      ? { due: this.#writtenAt + this.#redrawGap, gap: this.#redrawGap }
      : undefined;
    this.#settleReports(() => resume({ cols, rows }, redraw));
  }
}

export class XtermTerminalEmulator<A> {
  public static readonly type = "xterm-256color";
  public readonly terminal;
  public readonly addons;
  public readonly pseudoterminal;

  protected readonly resizeEmulator = asyncDebounce(
    throttle(
      (
        resolve: (value: AsyncOrSync<void>) => void,
        reject: (reason?: unknown) => void,
        columns: number,
        rows: number,
        epoch: number,
      ) => {
        try {
          if (epoch === this.#resizeEpoch) this.#resizeGrid(columns, rows);
          resolve();
        } catch (error) {
          reject(error);
        }
      },
      TERMINAL_EMULATOR_RESIZE_WAIT * SI_PREFIX_SCALE,
    ),
  );

  protected readonly resizePTY = asyncDebounce(
    throttle(
      (
        resolve: (value: AsyncOrSync<void>) => void,
        _reject: (reason?: unknown) => void,
        columns: number,
        rows: number,
        mustResizePseudoterminal: boolean,
        xtermReady: Promise<void>,
        epoch: number,
        signal?: AbortSignal,
      ) => {
        resolve(
          (async (): Promise<void> => {
            // A failed write clears its own acknowledgement in PTYSize.
            let writing = false;
            try {
              // The xterm resize lands before the backend resize.
              await xtermReady;
              const pty = await this.pseudoterminal;
              if (epoch !== this.#resizeEpoch || signal?.aborted) return;
              if (
                pty.resize &&
                (this.#conPtyReflow.correcting || this.#trackUncorrectedConPty)
              ) {
                writing = true;
                await this.#resizeConPty(pty);
              } else if (
                pty.resize &&
                (pty.resizeIsAcknowledged !== true ||
                  !this.#ptySize.confirmed ||
                  !this.#ptySize.matches(columns, rows))
              ) {
                writing = true;
                await this.#ptySize.write(
                  pty,
                  columns,
                  rows,
                  () => epoch === this.#resizeEpoch,
                );
              }
            } catch (error) {
              // A failure before the write also forgets the acknowledged size.
              if (!writing && epoch === this.#resizeEpoch)
                this.#ptySize.confirmed = false;
              if (mustResizePseudoterminal) {
                throw error;
              }
              /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(
                error,
              );
            }
          })(),
        );
      },
      TERMINAL_PTY_RESIZE_WAIT * SI_PREFIX_SCALE,
    ),
  );

  #running = true;
  // An ordinary throttle may still have a trailing call when the toggle changes.
  #resizeEpoch = 0;
  #smoothResize?: SmoothResize;
  #stopSmoothResize?: (resume?: boolean) => void;
  #startingResize?: (size: GridSize, required: boolean) => Promise<void>;
  #readyPTY?: Pseudoterminal;
  readonly #ptySize = new PTYSize();
  // During a live Unix handoff the grid keeps fitting normally while the
  // program observes the temporary height. Only the latest fit is restored.
  #returnToGrid?: {
    size: GridSize;
    gridReady: Promise<void>;
    readonly done: Promise<void>;
    readonly cancel: () => void;
  };
  #snapshot: HistorySnapshot | undefined;
  readonly #conPtyReflow: ConPtyReflow;
  /** ConPTY resizes, one after another. */
  #conPtyResizes: Promise<void> = Promise.resolve();
  #drainingSmoothConPty = false;
  #resizePaint?: { flush?: () => void };
  readonly #opening = new AbortController();
  readonly #opened: Promise<Pseudoterminal>;
  readonly #ptyExit: Promise<void>;

  public constructor(
    protected readonly element: HTMLElement,
    pseudoterminal: (
      terminal: Terminal,
      addons: XtermTerminalEmulator<A>["addons"],
      signal: AbortSignal,
    ) => AsyncOrSync<Pseudoterminal>,
    state?: XtermTerminalEmulator.State,
    options?: ITerminalInitOnlyOptions & ITerminalOptions,
    addons?: A,
  ) {
    this.terminal = new xterm.Terminal(options);
    this.terminal.open(element);
    const { terminal } = this;
    const invalidate = (): void => {
        this.#snapshot = undefined;
      },
      invalidateNormal = (): void => {
        if (this.#snapshot && terminal.buffer.active.type === "normal") {
          invalidate();
        }
      };
    terminal.onWriteParsed(invalidateNormal);
    // Shrinking can discard lines below the cursor even if the cached size is restored.
    terminal.onResize(invalidate);
    // Includes reset() and switches in the middle of a single parsed write.
    terminal.buffer.onBufferChange(invalidate);
    this.#conPtyReflow = new ConPtyReflow(terminal);

    const addons0 = Object.assign(
      {
        fit: new xtermAddonFit.FitAddon(),
        serialize: new xtermAddonSerialize.SerializeAddon(),
      },
      addons,
    );
    for (const addon of Object.values(addons0)) {
      terminal.loadAddon(addon);
    }
    this.addons = addons0;
    let write = Promise.resolve();
    if (state) {
      terminal.resize(state.columns, state.rows);
      write = writePromise(terminal, state.data).then(() => {
        // Restore scroll position after data is written
        // If user was at bottom, restore auto-scroll behavior
        if (
          state.scrollLine === XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
        ) {
          terminal.scrollToBottom();
          return;
        }
        // User was scrolled up - restore exact position with bounds checking
        const { active } = terminal.buffer,
          safeScrollLine = Math.min(
            Math.max(0, state.scrollLine),
            active.baseY,
          );
        terminal.scrollToLine(safeScrollLine);
      });
    }
    this.#opened = write.then(() =>
      pseudoterminal(terminal, addons0, this.#opening.signal),
    );
    this.pseudoterminal = this.#opened.then(async (pty0) => {
      await pty0.pipe(terminal);
      this.#readyPTY = pty0;
      if (this.#running) {
        // ConPTY's screen now follows the terminal's.
        this.#conPtyReflow.active = pty0.win32Backend === "conpty";
      }
      void pty0.consoleHost?.then(({ engine }) => {
        if (this.#conPtyReflow.active) {
          // The console host built into Windows repaints after every resize.
          this.#conPtyReflow.repaints = engine === "conhost";
        }
      }, noop);
      return pty0;
    });
    this.pseudoterminal.catch(noop);
    // Observe exit even when aborted piping prevents public PTY readiness.
    this.#ptyExit = this.#opened
      .then(async (pty0) => {
        await pty0.onExit;
      })
      .finally(() => {
        this.#running = false;
        // ConPTY is gone: nothing repaints or reflows the screen any more.
        this.#conPtyReflow.active = false;
        this.#conPtyReflow.repaints = false;
      })
      .catch(noop);
  }

  public async close(mustClosePseudoterminal = true): Promise<void> {
    this.#opening.abort();
    this.#stopSmoothResize?.(false);
    this.#returnToGrid?.cancel();
    // Detach immediately, even while PTY startup or termination is pending.
    this.element.remove();
    let pseudoterminalCloseFailed = false;
    let pseudoterminalCloseError: unknown;
    try {
      if (this.#running) {
        // Startup cancellation must not wait for pipe() to select a session.
        // A cancelled factory leaves no PTY to kill.
        let pty: Pseudoterminal | undefined;
        try {
          pty = await this.#opened;
        } catch (error) {
          if (!(
            error instanceof ConPtyControlError && error.reason === "aborted"
          )) {
            throw error;
          }
        }
        // Keep actual kill failures outside the factory cancellation handler.
        await pty?.kill();
      }
    } catch (error) {
      pseudoterminalCloseFailed = true;
      pseudoterminalCloseError = error;
      if (!mustClosePseudoterminal)
        /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
    }
    // Piping may still attach listeners and addons; join it before disposal.
    await this.pseudoterminal.catch(noop);
    this.#conPtyReflow.dispose();
    // Dispose outer addons before xterm.
    for (const addon of Object.values(this.addons).reverse()) {
      try {
        addon.dispose();
      } catch (error) {
        /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
      }
    }
    try {
      this.terminal.dispose();
    } catch (error) {
      /* @__PURE__ */ activeSelf(this.terminal.element).console.debug(error);
    }
    if (mustClosePseudoterminal && pseudoterminalCloseFailed)
      throw pseudoterminalCloseError;
    // A child may ignore termination, so dispose before waiting for its exit.
    if (!pseudoterminalCloseFailed) await this.#ptyExit;
  }

  /** Called by the view's experimental-feature gate. */
  public startSmoothResize(
    renderer: RendererAddon,
  ): (resume?: boolean) => void {
    if (this.#opening.signal.aborted) return noop;
    if (this.#stopSmoothResize) return this.#stopSmoothResize;
    let unwatch: (() => void) | undefined,
      sendStartupSize: (() => Promise<void>) | undefined;
    const early: PendingResize[] = [],
      collect = async (size: GridSize, required: boolean): Promise<void> => {
        const { cols, rows } = size,
          epoch = this.#resizeEpoch,
          backend = new Promise<void>((resolve, reject) => {
            early.push({ required, resolve, reject });
          });
        // Register the report before xterm fires its synchronous resize event.
        let xtermReady: Promise<void> | undefined;
        sendStartupSize = () =>
          this.#smoothResize || !xtermReady
            ? this.#resize(size, true)
            : this.resizePTY(cols, rows, true, xtermReady, epoch);
        xtermReady = this.resizeEmulator(cols, rows, epoch);
        await Promise.all([xtermReady, backend]);
      },
      finishStartup = (send?: () => Promise<void>): void => {
        this.#startingResize = undefined;
        sendStartupSize = undefined;
        if (early.length) settleReports(early, this.#logResize, send);
      },
      leave = (resume = true): void => {
        const smooth = this.#smoothResize;
        this.#smoothResize = undefined;
        smooth?.stop(
          resume
            ? (size, redraw) => {
                if (redraw) this.#delayRestore(size, redraw);
                return this.#resizeNormally(size, true);
              }
            : undefined,
        );
      },
      attach = (pty: Pseudoterminal): void => {
        // Legacy ConHost cannot repair output drawn while xterm is ahead.
        if (!pty.resizeRepaints && !pty.resizeSignalsChange) return;
        try {
          unwatch = renderer.watchResize(
            (mode) => {
              if (this.#stopSmoothResize !== stop) return;
              if (mode === undefined) leave();
              else if (this.#smoothResize) this.#smoothResize.mode = mode;
              else
                this.#smoothResize = new SmoothResize(
                  this.terminal,
                  pty,
                  this.#ptySize,
                  mode,
                  this.#resizeGrid,
                  pty.win32Backend === "conpty"
                    ? () => this.#resizeConPty(pty)
                    : undefined,
                );
            },
            (paint) => {
              if (this.#resizePaint) this.#resizePaint.flush = paint;
              else paint();
            },
          );
        } catch (error) {
          this.#logResize(error);
          leave();
        }
      };
    const stop = (resume = true): void => {
      if (this.#stopSmoothResize !== stop) return;
      // A startup fit can still be queued when close disposes xterm.
      if (!resume) ++this.#resizeEpoch;
      unwatch?.();
      leave(resume);
      if (this.#startingResize === collect)
        finishStartup(resume ? sendStartupSize : undefined);
      this.#stopSmoothResize = undefined;
    };
    this.#stopSmoothResize = stop;
    if (this.#readyPTY) attach(this.#readyPTY);
    else {
      // Keep fitting xterm while pipe() selects the backend for the last fit.
      this.#startingResize = collect;
      void this.pseudoterminal.then(
        (pty) => {
          if (this.#startingResize !== collect) return;
          attach(pty);
          finishStartup(sendStartupSize);
        },
        (error: unknown) => {
          if (this.#startingResize !== collect) return;
          finishStartup(() => Promise.reject(anyToError(error)));
        },
      );
    }
    return stop;
  }

  readonly #logResize = (error: unknown): void => {
    activeSelf(this.terminal.element).console.debug(error);
  };

  #delayRestore(size: GridSize, { due, gap }: RedrawDelay): void {
    let cancel = noop;
    const epoch = this.#resizeEpoch,
      done = new Promise<void>((resolve) => {
        const restore = (): void => {
          const { cols, rows } = handoff.size,
            pty = this.#readyPTY;
          if (
            pty &&
            this.#ptySize.matches(cols, rows) &&
            this.terminal.buffer.active.type === "alternate"
          ) {
            // A report during the handoff can end at the temporary height.
            // Give that final grid a distinct change signal as well.
            void this.#ptySize
              .write(pty, cols, rows === 1 ? 2 : rows - 1)
              .catch(this.#logResize);
            timer = self.setTimeout(restore, gap);
            return;
          }
          this.#returnToGrid = undefined;
          resolve(
            this.resizePTY(
              cols,
              rows,
              true,
              handoff.gridReady,
              epoch,
              this.#opening.signal,
            ),
          );
        };
        let timer = self.setTimeout(
          restore,
          Math.max(0, Math.ceil(due - self.performance.now())),
        );
        cancel = () => {
          self.clearTimeout(timer);
          this.#returnToGrid = undefined;
          resolve();
        };
      }),
      handoff = {
        size,
        gridReady: Promise.resolve(),
        done,
        cancel,
      };
    this.#returnToGrid = handoff;
  }

  public async resize(mustResizePseudoterminal = true): Promise<void> {
    const dim = this.addons.fit.proposeDimensions();
    if (!dim || !isFinite(dim.cols) || !isFinite(dim.rows)) return;
    return (
      this.#startingResize?.(dim, mustResizePseudoterminal) ??
      this.#resize(dim, mustResizePseudoterminal)
    );
  }

  #resize(dim: GridSize, required: boolean): Promise<void> {
    if (!this.#smoothResize || this.#returnToGrid)
      return this.#resizeNormally(dim, required);
    ++this.#resizeEpoch;
    return this.#smoothResize.resize(dim, required);
  }

  async #resizeNormally(
    { cols, rows }: GridSize,
    required: boolean,
  ): Promise<void> {
    const epoch = this.#resizeEpoch,
      xtermReady = this.resizeEmulator(cols, rows, epoch);
    const handoff = this.#returnToGrid;
    if (handoff) {
      handoff.size = { cols, rows };
      handoff.gridReady = xtermReady;
      await Promise.all([
        xtermReady,
        required ? handoff.done : handoff.done.catch(this.#logResize),
      ]);
      return;
    }
    // After a failed experimental start, one throttled PTY rejection can
    // serve both required and optional callers. Handle it per report.
    const failedStart = !this.#readyPTY && this.#stopSmoothResize !== undefined,
      ptyReady = this.resizePTY(
        cols,
        rows,
        failedStart || required,
        xtermReady,
        epoch,
      );
    await Promise.all([
      xtermReady,
      failedStart && !required ? ptyReady.catch(this.#logResize) : ptyReady,
    ]);
  }

  get #trackUncorrectedConPty(): boolean {
    // Older builds still take every smooth fit. Finish delivering those
    // sizes when the experiment is disabled during a write.
    return (
      this.#conPtyReflow.active &&
      (this.#stopSmoothResize !== undefined || this.#drainingSmoothConPty)
    );
  }

  readonly #resizeGrid = (columns: number, rows: number): void => {
    const reflow = this.#conPtyReflow,
      track = this.#trackUncorrectedConPty;
    if (
      track &&
      (columns !== this.terminal.cols || rows !== this.terminal.rows)
    )
      this.#drainingSmoothConPty = true;
    if (!this.#smoothResize || !reflow.correcting) {
      reflow.resize(columns, rows, track);
      return;
    }
    // Paint the final viewport, including the cursor correction and guard rows.
    const paint: { flush?: () => void } = {};
    this.#resizePaint = paint;
    try {
      reflow.resize(columns, rows);
    } finally {
      this.#resizePaint = undefined;
    }
    paint.flush?.();
  };

  /**
   * Send ConPTY every size the terminal took, in the order it took them.
   * ConPTY reflows its screen at each size, and the terminal moved its cursor
   * to the row ConPTY puts its own on, so ConPTY must take the same steps.
   */
  async #resizeConPty(pty: Pseudoterminal): Promise<void> {
    if (this.#stopSmoothResize && this.#conPtyReflow.active)
      this.#drainingSmoothConPty = true;
    const run = this.#conPtyResizes.then(async () => {
      const reflow = this.#conPtyReflow,
        sizes = reflow.takeSizes(),
        { cols, rows } = this.terminal,
        last = sizes.at(-1),
        inStep = last
          ? last[0] === cols && last[1] === rows
          : this.#ptySize.confirmed && this.#ptySize.matches(cols, rows);
      if (!inStep) {
        // ConPTY missed a size, after a failed resize: it jumps to this one.
        sizes.push([cols, rows]);
        reflow.invalidate();
      }
      for (const [columns, rows0] of sizes) {
        try {
          await this.#ptySize.write(pty, columns, rows0);
        } catch (error) {
          reflow.invalidate();
          throw error;
        }
      }
    });
    const settled = run.catch(noop);
    this.#conPtyResizes = settled;
    try {
      await run;
    } finally {
      if (this.#conPtyResizes === settled && !this.#conPtyReflow.hasSizes)
        this.#drainingSmoothConPty = false;
    }
  }

  public reopen(): void {
    const { element, terminal } = this;
    // Unnecessary: terminal.element?.remove()
    terminal.open(element);
  }

  public serialize(): XtermTerminalEmulator.State {
    const { terminal } = this,
      { cols: columns, rows, buffer } = terminal,
      { baseY, length, cursorX, cursorY, viewportY } = buffer.normal,
      scrollLine =
        viewportY === baseY
          ? XtermTerminalEmulator.State.SCROLL_LINE_BOTTOM
          : viewportY,
      writeKey = historyWriteKey(terminal),
      cached = this.#snapshot;
    if (
      cached &&
      cached.state.columns === columns &&
      cached.state.rows === rows &&
      cached.state.scrollLine === scrollLine &&
      cached.baseY === baseY &&
      cached.length === length &&
      cached.cursorX === cursorX &&
      cached.cursorY === cursorY &&
      cached.writeKey === writeKey
    ) {
      return cached.state;
    }

    const state = deepFreeze({
      columns,
      data: this.addons.serialize.serialize({
        excludeAltBuffer: true,
        excludeModes: true,
      }),
      rows,
      scrollLine,
    });
    this.#snapshot =
      writeKey === undefined
        ? undefined
        : { state, baseY, length, cursorX, cursorY, writeKey };
    return state;
  }
}
export namespace XtermTerminalEmulator {
  export interface State {
    readonly columns: number;
    readonly rows: number;
    readonly data: string;

    /** Line number, or {@link State.SCROLL_LINE_BOTTOM} to pin to the bottom. */
    readonly scrollLine: number;
  }
  export namespace State {
    export const SCROLL_LINE_BOTTOM = -1;
    export const DEFAULT: State = deepFreeze({
      columns: 1,
      data: "",
      rows: 1,
      scrollLine: SCROLL_LINE_BOTTOM,
    });
    export function fix(self0: unknown): Fixed<State> {
      const unc = launderUnchecked<State>(self0);
      return markFixed(self0, {
        columns: fixTyped(DEFAULT, unc, "columns", ["number"]),
        data: fixTyped(DEFAULT, unc, "data", ["string"]),
        rows: fixTyped(DEFAULT, unc, "rows", ["number"]),
        scrollLine: fixTyped(DEFAULT, unc, "scrollLine", ["number"]),
      });
    }
  }
}
