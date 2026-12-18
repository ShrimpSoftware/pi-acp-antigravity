import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AcpPlanEntry } from "../acp/protocol.js";
import { sanitizeOneLine } from "../diagnostics/redact.js";
import type { BackgroundTaskInfo } from "../types.js";

const STATUS_KEY = "antigravity-bridge";
const WIDGET_KEY = "antigravity-bridge:tasks";
const MAX_VISIBLE_PLAN = 5;
const MAX_VISIBLE_TASKS = 5;

function statusGlyph(status: string): string {
  switch (status.toLowerCase()) {
    case "completed":
      return "[x]";
    case "failed":
      return "[!]";
    case "in_progress":
      return "[*]";
    default:
      return "[ ]";
  }
}

/**
 * Tracks active Antigravity plan steps and background tasks/subagents, renders a compact
 * TUI status bar + widget when `ctx.hasUI` is true, and reports whether background work
 * is still live so the 30m idle worker reaper never drops an active background session.
 */
export class TasksWidgetController {
  private ctx?: ExtensionContext;
  private planEntries: AcpPlanEntry[] = [];
  private readonly tasks = new Map<string, BackgroundTaskInfo>();
  private statusText?: string;

  setContext(ctx: ExtensionContext | undefined): void {
    this.ctx = ctx;
    this.flushUi();
  }

  hasActiveBackgroundWork(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "pending" || task.status === "in_progress") {
        return true;
      }
    }
    return false;
  }

  listTasks(): BackgroundTaskInfo[] {
    return [...this.tasks.values()];
  }

  setStatus(text: string | undefined): void {
    this.statusText = text ? sanitizeOneLine(text, 80) : undefined;
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.setStatus(STATUS_KEY, this.statusText);
    } catch {
      // ignore detached UI
    }
  }

  setWorkingMessage(message?: string): void {
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.setWorkingMessage(message ? sanitizeOneLine(message, 80) : undefined);
    } catch {
      // ignore detached UI
    }
  }

  updatePlan(entries: readonly AcpPlanEntry[]): void {
    this.planEntries = entries.slice(0, MAX_VISIBLE_PLAN).map((entry) => ({
      content: sanitizeOneLine(entry.content, 100),
      status: entry.status,
      priority: entry.priority,
    }));
    this.renderWidget();
  }

  upsertTask(task: Omit<BackgroundTaskInfo, "startedAt" | "updatedAt">): void {
    const now = Date.now();
    const existing = this.tasks.get(task.id);
    this.tasks.set(task.id, {
      ...task,
      title: sanitizeOneLine(task.title, 100),
      ...(task.detail ? { detail: sanitizeOneLine(task.detail, 120) } : {}),
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    });
    // Trim old finished tasks once we have more than 12
    if (this.tasks.size > 12) {
      for (const [id, rec] of this.tasks) {
        if (rec.status === "completed" || rec.status === "failed") {
          this.tasks.delete(id);
          if (this.tasks.size <= 12) break;
        }
      }
    }
    this.renderWidget();
  }

  clearTurnPlan(): void {
    this.planEntries = [];
    this.setWorkingMessage(undefined);
    this.renderWidget();
  }

  /**
   * Mirrors `MirrorRegistry.settleAllOpen`: a turn that ends while a subagent card is
   * open leaves the task `in_progress` forever, and `hasActiveBackgroundWork()` then
   * blocks the idle reaper from ever releasing a warm worker.
   */
  settleOpenTasks(status: BackgroundTaskInfo["status"] = "failed"): void {
    let changed = false;
    for (const [id, task] of this.tasks) {
      if (task.status !== "pending" && task.status !== "in_progress") continue;
      this.tasks.set(id, { ...task, status, updatedAt: Date.now() });
      changed = true;
    }
    if (changed) this.renderWidget();
  }

  clearAll(): void {
    this.planEntries = [];
    this.tasks.clear();
    this.setWorkingMessage(undefined);
    this.renderWidget();
  }

  private flushUi(): void {
    if (!this.ctx?.hasUI) return;
    if (this.statusText !== undefined) {
      try {
        this.ctx.ui.setStatus(STATUS_KEY, this.statusText);
      } catch {
        // ignore
      }
    }
    this.renderWidget();
  }

  private renderWidget(): void {
    if (!this.ctx?.hasUI) return;
    const lines: string[] = [];

    const activeTasks = [...this.tasks.values()]
      .filter((t) => t.status === "pending" || t.status === "in_progress")
      .slice(0, MAX_VISIBLE_TASKS);

    if (activeTasks.length > 0) {
      for (const t of activeTasks) {
        const detail = t.detail ? ` - ${t.detail}` : "";
        lines.push(`${statusGlyph(t.status)} ${t.title}${detail}`);
      }
    }

    if (this.planEntries.length > 0) {
      for (const entry of this.planEntries) {
        lines.push(`${statusGlyph(entry.status)} ${entry.content}`);
      }
    }

    try {
      this.ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
    } catch {
      // ignore detached UI
    }
  }
}
