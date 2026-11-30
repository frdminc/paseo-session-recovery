import type { PaseoAgent } from "@getpaseo/client";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { goalObjectiveError, MAX_GOAL_LENGTH } from "../shared/goal-editor";
import type { GoalDetails, GoalReading, GoalState } from "./goals";

// Reads the transcript Antigravity renders for its own conversation. Only the
// full log is usable: transcript.jsonl truncates long rows. Never writes it:
// every change goes through the owning session.
const maxBytes = 32 * 1024 * 1024, maxInput = 256 * 1024, maxCached = 4;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const requestOpen = "<USER_REQUEST>", requestClose = "</USER_REQUEST>", commandPhrase = "/goal is a [Slash Command]";
const commandBlock = `\n${commandPhrase}:\nThe user has marked this task with /goal,`;
const systemOpen = "<SYSTEM_MESSAGE>\n";
const stopHook = "Stop hook blocked termination: You are still working toward the user's goal.";
const markers: [string, GoalState][] = [["<!-- GOAL_COMPLETE -->", "complete"], ["<!-- GOAL_CANCELLED -->", "cleared"]];
const entities: Record<string, string> = { quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const empty = (state: GoalState = "unknown", evidence = state === "unknown"): GoalDetails => ({ reading: { state, key: null, evidence, source: "antigravity", nativeContinuation: false }, objective: null, revision: "", tokenBudget: null, tokensUsed: null });

export function antigravityProvider(config: unknown, provider: string): boolean {
  const providers = object(object(object(config).agents).providers), seen = new Set<string>();
  let id = provider;
  while (id !== "antigravity") {
    if (seen.has(id) || seen.size >= 10) throw new Error("Invalid provider inheritance");
    seen.add(id); const parent = object(providers[id]).extends;
    if (typeof parent !== "string") return false;
    id = parent;
  }
  return true;
}

// The ACP session ID of an Antigravity agent is its conversation ID. It becomes
// a path segment, so nothing but one canonical UUID is accepted.
export function antigravityConversationId(agent: Pick<PaseoAgent, "persistence">): string | null {
  let persistence: unknown = agent.persistence?.metadata?.pluginProviderPersistence;
  if (persistence === undefined) {
    const sessionId = agent.persistence?.sessionId;
    if (!sessionId?.startsWith("plugin:")) return null;
    try { persistence = JSON.parse(sessionId.slice("plugin:".length)); } catch { return null; }
  }
  const { version, data } = object(persistence);
  if (version !== 1) return null;
  // `conversationId` is the shape written before the ACP runner.
  const { sessionId, conversationId } = object(data);
  if (sessionId !== undefined && conversationId !== undefined) return null;
  const id = sessionId ?? conversationId;
  return typeof id === "string" && uuid.test(id) ? id : null;
}

export function normalizeObjective(request: string): string {
  const text = request.trim(), leading = /^\/goal\s+/;
  return (leading.test(text) ? text.replace(leading, "") : text.replace(/\/goal$/, "")).trim()
    // Display only: decoded once, never sent back to the provider.
    .replace(/&(quot|apos|lt|gt|amp);/g, (_, name: string) => entities[name]);
}

// A string starts a goal, null is an unrecognized goal record, and undefined is
// an ordinary message. The user's own prose never starts a goal.
function goalRequest(content: string): string | null | undefined {
  const count = (tag: string) => content.split(tag).length - 1;
  const end = content.indexOf(requestClose);
  if (content.startsWith(`${requestOpen}\n`) && count(requestOpen) === 1 && count(requestClose) === 1 && content[end - 1] === "\n") {
    const request = content.slice(requestOpen.length + 1, end - 1), tail = content.slice(end + requestClose.length);
    if (tail.startsWith("\n<ADDITIONAL_METADATA>\n") && tail.includes(commandBlock) && !request.includes(commandPhrase)) return request;
  }
  return content.includes(commandPhrase) ? null : undefined;
}

// Removes Markdown code spans: a backtick run closed by a run of equal length.
function withoutSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)], next = new Array<number>(runs.length), later = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) { const length = runs[i][0].length; next[i] = later.get(length) ?? -1; later.set(length, i); }
  let out = "", at = 0;
  for (let i = 0; i < runs.length; i++) {
    const close = next[i]; if (close < 0) continue;
    out += `${text.slice(at, runs[i].index)} `; at = runs[close].index! + runs[close][0].length; i = close;
  }
  return out + text.slice(at);
}
// Text outside fenced blocks and code spans. Code is quotation, not a signal.
function prose(text: string): string {
  const out: string[] = []; let paragraph: string[] = [], fence: string | null = null;
  const flush = () => { if (paragraph.length) out.push(withoutSpans(paragraph.join("\n"))); paragraph = []; };
  for (const line of text.split("\n")) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const opened = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
    if (opened) { flush(); fence = opened[1] ?? opened[2]; out.push(""); }
    else if (!line.trim()) flush();
    else paragraph.push(line);
  }
  flush(); return out.join("\n");
}
// Only a response that ends with a marker finishes the goal. A marker elsewhere
// in its prose may or may not count for Antigravity, so the state is unknown.
function finished(content: string): GoalState | null {
  if (!markers.some(([marker]) => content.includes(marker))) return null;
  const text = content.trimEnd(), visible = prose(text).trimEnd();
  for (const [marker, state] of markers) if (text.endsWith(marker)) return visible.endsWith(marker) ? state : "unknown";
  return markers.some(([marker]) => visible.includes(marker)) ? "unknown" : null;
}

// `complete` is false when only the tail of the file was read.
export function readAntigravityGoal(text: string, complete = true, conversationId = ""): GoalDetails {
  if (text && !text.endsWith("\n")) return empty();
  let state: GoalState | "none" = "none", request = "", startStep = -1, continuations = 0, lastStep = -1;
  // Set only while a native continuation is the transcript's last record.
  let pendingAt: number | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>; try { entry = object(JSON.parse(line)); } catch { return empty(); }
    const step = entry.step_index;
    if (typeof step !== "number" || !Number.isSafeInteger(step) || step <= lastStep) return empty();
    lastStep = step; pendingAt = undefined;
    const { type, source, status, content } = entry;
    if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
      if (typeof content !== "string" || content.length > maxInput) { state = "unknown"; continue; }
      const found = goalRequest(content);
      // Antigravity keeps its goal across ordinary user turns.
      if (found === undefined) continue;
      if (found === null || status !== "DONE") { state = "unknown"; continue; }
      state = "active"; request = found; startStep = step; continuations = 0;
    } else if (type === "SYSTEM_MESSAGE" && source === "SYSTEM" && typeof content === "string") {
      // Antigravity may precede the wrapper with its own explanation.
      const at = content.indexOf(systemOpen);
      if (at < 0 || !content.startsWith(stopHook, at + systemOpen.length)) continue;
      if (state !== "active") {
        // A truncated window may begin inside an older goal; a later start still counts.
        if (state !== "none" || complete) state = "unknown";
        continue;
      }
      continuations = Math.max(continuations, Number(/^Continuation: #(\d{1,9})$/m.exec(content.slice(at))?.[1] ?? 0));
      const created = typeof entry.created_at === "string" ? Date.parse(entry.created_at) : NaN;
      pendingAt = Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER;
    } else if (state === "active" && type === "PLANNER_RESPONSE" && source === "MODEL" && status === "DONE" && typeof content === "string") {
      const calls = entry.tool_calls;
      if (calls === undefined || Array.isArray(calls) && !calls.length) state = finished(content) ?? state;
    }
  }
  if (state === "none") return complete ? empty("cleared", false) : empty();
  const objective = normalizeObjective(request);
  if (state === "unknown" || !objective) return empty();
  const fits = objective.length <= MAX_GOAL_LENGTH;
  return { reading: { state, key: hash(objective), evidence: true, source: "antigravity", nativeContinuation: state === "active",
      ...(state === "active" && pendingAt !== undefined ? { pendingContinuationAt: pendingAt } : {}) },
    objective: fits ? objective : null, tokenBudget: null, tokensUsed: null, sessionControls: state === "active" && fits,
    revision: hash(JSON.stringify({ id: conversationId, startStep, state, continuations })) };
}

export class AntigravityGoals {
  private snapshots = new Map<string, { signature: string; value: GoalDetails }>();
  private pending = new Map<string, Promise<GoalDetails | null>>();
  constructor(private readonly home: string, private readonly agyHome = join(homedir(), ".gemini", "antigravity-cli")) {}
  // null means "not an Antigravity session".
  details(agent: PaseoAgent): Promise<GoalDetails | null> {
    const key = JSON.stringify([agent.id, agent.provider, agent.persistence?.sessionId, antigravityConversationId(agent)]);
    const pending = this.pending.get(key); if (pending) return pending;
    const task = this.readDetails(agent); this.pending.set(key, task);
    void task.then(() => this.pending.delete(key), () => this.pending.delete(key)); return task;
  }
  private async readDetails(agent: PaseoAgent): Promise<GoalDetails | null> {
    let config: unknown = {};
    try { config = JSON.parse(await readFile(join(this.home, "config.json"), "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (!antigravityProvider(config, agent.provider)) return null;
    if (!agent.persistence?.sessionId) return empty("cleared", false);
    const id = antigravityConversationId(agent);
    if (!id) return empty();
    try {
      const parts = ["brain", id, ".system_generated", "logs", "transcript_full.jsonl"], path = join(this.agyHome, ...parts);
      const before = await lstat(path, { bigint: true });
      // No link below the Antigravity home may redirect the read.
      if (!before.isFile() || await realpath(path) !== join(await realpath(this.agyHome), ...parts)) return empty();
      const signature = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join(":");
      const cached = this.snapshots.get(id); if (cached?.signature === signature) return cached.value;
      // A link or pipe swapped in after lstat must not be followed or block.
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat({ bigint: true });
        if (info.ino !== before.ino || info.dev !== before.dev) return empty();
        const size = Number(before.size), offset = Math.max(0, size - maxBytes), buffer = Buffer.alloc(Math.min(size, maxBytes));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset), after = await lstat(path, { bigint: true });
        if (bytesRead !== buffer.length || after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeNs !== before.mtimeNs) return empty();
        const start = offset ? buffer.indexOf(10) + 1 : 0;
        if (offset && !start) return empty();
        const value = readAntigravityGoal(buffer.subarray(start).toString("utf8"), offset === 0, id);
        this.snapshots.delete(id);
        while (this.snapshots.size >= maxCached) this.snapshots.delete(this.snapshots.keys().next().value!);
        this.snapshots.set(id, { signature, value });
        return value;
      } finally { await file.close(); }
    } catch { this.snapshots.delete(id); return empty(); }
  }
  async edit(agent: PaseoAgent, revision: string, objective: string, check: () => void, send: () => Promise<void>): Promise<GoalReading> {
    const invalid = goalObjectiveError(objective, "antigravity"); if (invalid) throw new Error(invalid);
    const before = await this.details(agent); check();
    if (!before || before.revision !== revision || !before.objective || before.reading.state !== "active") throw new Error("The Antigravity goal changed or is unavailable. Reload before saving.");
    // Compare in the form the transcript will be read back in.
    const expected = normalizeObjective(objective);
    if (expected === before.objective) return before.reading;
    // A new /goal starts a new goal with a fresh timer and continuation count.
    await send(); check();
    for (let n = 0; n < 20; n++) {
      const after = await this.details(agent); check();
      if (after?.objective === expected && after.revision !== revision && ["active", "complete"].includes(after.reading.state)) return after.reading;
      if (after?.objective && after.revision !== revision && after.objective !== before.objective) break;
      await new Promise((resolve) => setTimeout(resolve, 250)); check();
    }
    throw new Error("Antigravity has not confirmed the replacement goal. Check the conversation and reload before trying again.");
  }
}
