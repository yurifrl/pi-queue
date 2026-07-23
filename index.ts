import type { ExtensionAPI, ExtensionContext, Theme } from "@mariozechner/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@mariozechner/pi-tui";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Item = { text: string; skipped: boolean };
type State = { items: Item[]; paused: boolean };

const WIDGET_ID = "queue";
const MAX_LABEL = 60; // truncated task text length in widget/manager

export default function (pi: ExtensionAPI) {
  const state: State = { items: [], paused: false };
  let sessionId: string | undefined;

  // ---- persistence: per session, outside cwd (~/.pi/agent/queue/<id>.json) ----
  const queueDir = join(homedir(), ".pi", "agent", "queue");
  const stateFile = () => (sessionId && sessionId !== "ephemeral" ? join(queueDir, `${sessionId}.json`) : undefined);

  const load = () => {
    const file = stateFile();
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      state.items = Array.isArray(parsed.items)
        ? parsed.items.filter((i): i is Item => !!i && typeof i.text === "string").map((i) => ({ text: i.text, skipped: !!i.skipped }))
        : [];
      state.paused = !!parsed.paused;
    } catch {
      // ignore corrupt state
    }
  };

  const save = () => {
    const file = stateFile();
    if (!file) return;
    try {
      mkdirSync(queueDir, { recursive: true });
      writeFileSync(file, JSON.stringify(state), "utf8");
    } catch {
      // best effort
    }
  };

  const truncate = (text: string) => truncateToWidth(text.replace(/\s+/g, " ").trim(), MAX_LABEL, "…");

  // ---- widget above editor ----
  const refreshWidget = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    if (state.items.length === 0) {
      ctx.ui.setWidget(WIDGET_ID, undefined);
      return;
    }
    const nextIdx = state.items.findIndex((i) => !i.skipped);
    ctx.ui.setWidget(WIDGET_ID, (_tui, theme: Theme) => ({
      invalidate() {},
      render(width: number): string[] {
        const th = theme;
        const pending = state.items.filter((i) => !i.skipped).length;
        const head = `Queue ${pending}/${state.items.length}` + (state.paused ? " ⏸ paused" : "");
        const lines: string[] = [truncateToWidth(th.fg("accent", ` ${head} `), width)];
        state.items.forEach((item, i) => {
          const label = truncate(item.text);
          if (item.skipped) {
            lines.push(truncateToWidth(`   ${th.fg("dim", "⊘ " + label)}`, width));
          } else if (i === nextIdx && !state.paused) {
            lines.push(truncateToWidth(` ${th.fg("success", "▶")} ${th.fg("success", label)}`, width));
          } else {
            lines.push(truncateToWidth(`   ${th.fg("muted", label)}`, width));
          }
        });
        return lines;
      },
    }));
  };

  // ---- fire next pending item when the agent is fully idle ----
  const tryFire = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    if (state.paused) return;
    if (!ctx.isIdle()) return;
    const idx = state.items.findIndex((i) => !i.skipped);
    if (idx === -1) return;
    const [item] = state.items.splice(idx, 1);
    save();
    refreshWidget(ctx);
    pi.sendUserMessage(item.text);
  };

  pi.on("session_start", (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    state.items = [];
    state.paused = false;
    load();
    refreshWidget(ctx);
  });

  // agent_settled = no retry/compaction/follow-up left → previous item is completely done.
  pi.on("agent_settled", (_event, ctx) => tryFire(ctx));

  pi.registerCommand("queue", {
    description: "Add a prompt to the queue (fires one at a time when idle)",
    handler: async (args, ctx) => {
      const text = args.trim();
      if (!text) {
        ctx.ui.notify("Usage: /queue <text>", "warning");
        return;
      }
      state.items.push({ text, skipped: false });
      save();
      refreshWidget(ctx);
      ctx.ui.notify(`Queued (${state.items.length} in queue)`, "info");
      tryFire(ctx);
    },
  });

  pi.registerCommand("queue-manager", {
    description: "Manage the queue: pause, resume, or open the popup manager",
    getArgumentCompletions: (prefix) =>
      ["pause", "resume"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "pause") {
        state.paused = true;
        save();
        refreshWidget(ctx);
        ctx.ui.notify("Queue paused", "info");
        return;
      }
      if (sub === "resume") {
        state.paused = false;
        save();
        refreshWidget(ctx);
        ctx.ui.notify("Queue resumed", "info");
        tryFire(ctx);
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("/queue-manager popup requires interactive mode", "error");
        return;
      }
      await ctx.ui.custom<void>((_tui, theme, _kb, done) => new ManagerComponent(state, theme, done));
      save();
      refreshWidget(ctx);
      tryFire(ctx);
    },
  });
}

class ManagerComponent {
  private selected = 0;
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    private state: State,
    private theme: Theme,
    private onClose: () => void,
  ) {}

  handleInput(data: string): void {
    const items = this.state.items;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
      this.onClose();
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      this.selected = items.length ? (this.selected === 0 ? items.length - 1 : this.selected - 1) : 0;
    } else if (matchesKey(data, "down") || data === "j") {
      this.selected = items.length ? (this.selected + 1) % items.length : 0;
    } else if (data === "s") {
      const item = items[this.selected];
      if (item) item.skipped = !item.skipped;
    } else if (data === "x" || data === "d") {
      if (items[this.selected]) {
        items.splice(this.selected, 1);
        if (this.selected >= items.length) this.selected = Math.max(0, items.length - 1);
      }
    } else if (data === "p") {
      this.state.paused = !this.state.paused;
    } else {
      return;
    }
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const th = this.theme;
    const items = this.state.items;
    const lines: string[] = [""];

    const pending = items.filter((i) => !i.skipped).length;
    const heading = ` Queue Manager  ${pending}/${items.length}${this.state.paused ? "  ⏸ paused" : ""} `;
    lines.push(
      truncateToWidth(
        th.fg("borderMuted", "─".repeat(3)) + th.fg("accent", heading) +
          th.fg("borderMuted", "─".repeat(Math.max(0, width - 3 - heading.length))),
        width,
      ),
    );
    lines.push("");

    if (items.length === 0) {
      lines.push(truncateToWidth(`  ${th.fg("dim", "Queue is empty.")}`, width));
    } else {
      items.forEach((item, i) => {
        const sel = i === this.selected;
        const arrow = sel ? th.fg("accent", "→ ") : "  ";
        const mark = item.skipped ? th.fg("dim", "⊘") : th.fg("success", "▶");
        const label = truncateToWidth(item.text.replace(/\s+/g, " ").trim(), Math.max(10, width - 8), "…");
        const styled = item.skipped ? th.fg("dim", label) : sel ? th.fg("accent", label) : th.fg("muted", label);
        lines.push(truncateToWidth(`${arrow}${mark} ${styled}`, width));
      });
    }

    lines.push("");
    lines.push(
      truncateToWidth(
        `  ${th.fg("dim", "↑/↓ move   s skip/unskip   x remove   p pause/resume   esc close")}`,
        width,
      ),
    );
    lines.push("");

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}
