export interface WatchdogTimers {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

const DEFAULT_TIMERS: WatchdogTimers = {
  setTimeout: (fn, ms) => {
    const id = setTimeout(fn, ms);
    id.unref?.();
    return id;
  },
  clearTimeout: (id) => clearTimeout(id),
};

export const BUSY_CEILING_MS = 2 * 60 * 60 * 1000;

/**
 * Progress-based inactivity watchdog for an in-flight ACP turn.
 * Bounds inactivity rather than total turn runtime:
 * - Short window (`idleMs`) when waiting for model output.
 * - While a native tool, subagent, permission prompt, elicitation, or parked Pi MCP
 *   call is executing, silence is expected: every `busyMs` of it only reports
 *   `onBusyStall` and keeps waiting, and the turn is cancelled once total silence
 *   reaches `BUSY_CEILING_MS`. A dead worker is detected separately (`worker_exited`).
 */
export class PromptWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly activeTools = new Set<string>();
  private holds = 0;
  private disposed = false;
  private fired = false;
  private busyWindowsElapsed = 0;
  private readonly timers: WatchdogTimers;

  constructor(
    private readonly idleMs: number,
    private readonly busyMs: number,
    private readonly onTimeout: (info: { busy: boolean; timeoutMs: number }) => void,
    private readonly onBusyStall?: (info: { silentMs: number }) => void,
    timers: WatchdogTimers = DEFAULT_TIMERS,
  ) {
    for (const ms of [idleMs, busyMs]) {
      if (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647) {
        throw new RangeError("Watchdog timeout must be a positive 32-bit duration");
      }
    }
    this.timers = timers;
  }

  get isBusy(): boolean {
    return this.holds > 0 || this.activeTools.size > 0;
  }

  get hasFired(): boolean {
    return this.fired;
  }

  arm(): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.busyWindowsElapsed = 0;
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed || this.fired) return;
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    const busy = this.isBusy;
    const windowMs = busy ? this.busyMs : this.idleMs;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.fired) return;
      const silentMs = (this.busyWindowsElapsed + 1) * this.busyMs;
      if (busy && silentMs < BUSY_CEILING_MS) {
        this.busyWindowsElapsed += 1;
        this.onBusyStall?.({ silentMs });
        if (this.timer === undefined) {
          this.schedule();
        }
        return;
      }
      this.fired = true;
      this.onTimeout({ busy, timeoutMs: busy ? silentMs : windowMs });
    }, windowMs);
  }

  noteActivity(): void {
    this.arm();
  }

  noteToolState(toolCallId: string, status: string | undefined): void {
    if (this.disposed || this.fired) return;
    if (status === "completed" || status === "failed" || status === "cancelled") {
      this.activeTools.delete(toolCallId);
    } else {
      this.activeTools.add(toolCallId);
    }
    this.arm();
  }

  hold(): () => void {
    if (this.disposed || this.fired) return () => undefined;
    this.holds += 1;
    this.arm();
    let released = false;
    return () => {
      if (released || this.disposed || this.fired) return;
      released = true;
      this.holds = Math.max(0, this.holds - 1);
      this.arm();
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.activeTools.clear();
    this.holds = 0;
  }
}
