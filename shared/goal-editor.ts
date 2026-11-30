import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_GOAL_LENGTH = 16_000;
export type GoalEditorSource = "codex" | "opencode" | "claude" | "omp" | "devin" | "pi" | "antigravity" | "hermes";
export function goalLengthLimit(source: GoalEditorSource | null): number { return source === "opencode" || source === "claude" ? 4000 : MAX_GOAL_LENGTH; }
export const goalEditorSchema = z.object({
  id: z.string(), title: z.string(), provider: z.string(), supported: z.boolean(),
  source: z.enum(["codex", "opencode", "claude", "omp", "devin", "pi", "antigravity", "hermes"]).nullable().default(null),
  objective: z.string().nullable(), state: z.enum(["active", "paused", "blocked", "limited", "complete", "cleared", "unknown"]),
  tokenBudget: z.number().finite().nonnegative().nullable(), tokensUsed: z.number().finite().nonnegative().nullable(),
  ticket: z.string().nullable(), note: z.string().nullable(),
  action: z.enum(["pause", "resume"]).nullable().optional(), actionTicket: z.string().nullable().optional(),
  actionNote: z.string().nullable().optional(), key: z.string().nullable().optional(),
  sessionControls: z.boolean().optional(),
  nativeStart: z.boolean().optional(),
  reconnect: z.boolean().optional(),
});
export type GoalEditorSnapshot = z.infer<typeof goalEditorSchema>;
export const readGoalRpc = defineRpc({ name: "recovery.goal.read", input: z.object({ id: z.string().min(1) }), output: goalEditorSchema });
export const editGoalInput = z.object({ ticket: z.string().min(1), objective: z.string().trim().min(1).max(MAX_GOAL_LENGTH) });
export const editGoalRpc = defineRpc({ name: "recovery.goal.edit", input: editGoalInput, output: z.object({ ok: z.literal(true) }) });

// Mirrors pi-goal 0.1.7 parseTokenBudget. The flag may appear anywhere and a
// following "k" or "m" word is read as its suffix.
const piBudgetFlag = /(?:^|\s)--tokens(?:=|\s+)(\S+\s*[kKmM]?)(?:\s|$)/;
export function piGoalCommand(objective: string, tokenBudget: number | null): string | null {
  const text = objective.trim();
  if (tokenBudget === null) return piBudgetFlag.test(text) ? null : `/goal ${text}`;
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0) return null;
  const args = `--tokens ${tokenBudget} ${text}`, match = piBudgetFlag.exec(args);
  return match?.index === 0 && match[1] === String(tokenBudget) && args.slice(match[0].length).trim() === text ? `/goal ${args}` : null;
}

// Hermes reads these as goal control: the whole text for the first set, and the
// first word for the second. `/goal -- <text>` keeps such text as an objective.
const hermesControl = /^(--|status|show|pause|resume|continue|unpause|clear|stop|done|unwait)$/i;
const hermesVerbs = new Set(["--", "status", "show", "pause", "resume", "continue", "unpause", "unwait", "wait", "gate", "draft"]);
// Hermes joins an objective's lines into one, and moves "field: value" lines into
// a completion contract. One line keeps the saved objective predictable.
export function normalizeHermesObjective(objective: string): string { return objective.split(/[\r\n\u2028\u2029]+/).map((line) => line.trim()).filter(Boolean).join(" "); }
export function hermesGoalCommand(objective: string): string {
  const text = normalizeHermesObjective(objective);
  return hermesVerbs.has(text.split(/\s+/, 1)[0].toLowerCase()) ? `/goal -- ${text}` : `/goal ${text}`;
}

export function goalObjectiveError(objective: string, source: GoalEditorSource | null = null): string | null {
  const text = objective.trim();
  const limit = goalLengthLimit(source);
  if (!text || text.length > limit) return `Enter a goal between 1 and ${limit.toLocaleString("en-US")} characters.`;
  if (source === "opencode") return null; // /goal edit receives the objective as an argument.
  if (source === "claude") return /^(clear|stop|off|reset|none|cancel)$/i.test(text) ? "This text clears Claude's goal. Use a complete objective sentence instead." : null;
  if (source === "pi") {
    if (/^(status|pause|resume|clear|statusbar( (toggle|on|off))?)$/i.test(text)) return "This text is a Pi goal control command. Use a complete objective sentence instead.";
    return piBudgetFlag.test(text) ? "Pi reads --tokens as a budget flag. Remove it from the objective." : null;
  }
  if (source === "antigravity") {
    // Antigravity has no goal control words: any argument becomes the objective.
    if (/^(\/goal|clear|stop|cancel|pause|resume)$/i.test(text)) return "This text looks like a goal control command. Use a complete objective sentence instead.";
    return /<\/?USER_REQUEST>|\/goal is a \[Slash Command\]/.test(text) ? "This text contains Antigravity's own prompt markup. Remove it from the objective." : null;
  }
  if (source === "hermes") {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) return "Remove control characters from the objective.";
    return hermesControl.test(text) || /^\/(sub)?goal(\s|$)/i.test(text) ? "This text is a Hermes goal control command. Use a complete objective sentence instead." : null;
  }
  // These are control commands in Paseo's native Codex /goal parser.
  if (/^(pause|resume|clear)$/i.test(text)) return "This text is a native goal control command. Use a complete objective sentence instead.";
  return null;
}
