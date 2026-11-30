import type { PaseoAgent } from "@getpaseo/client";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { goalObjectiveError, piGoalCommand } from "../shared/goal-editor";
import type { GoalDetails, GoalReading, GoalState } from "./goals";

// Reads the state that the pi-goal extension appends to Pi's session file.
// Never writes that file: every change goes through its /goal command.
// Pi lines can carry images, so the line limit is far above OMP's.
const coldLimit = 64 * 1024 * 1024, appendLimit = 32 * 1024 * 1024;
const chunkSize = 128 * 1024, maxNodes = 200_000, maxLine = 16 * 1024 * 1024;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const empty = (state: GoalState = "unknown", evidence = state === "unknown"): GoalDetails => ({ reading: { state, key: null, evidence, source: "pi" }, objective: null, revision: "", tokenBudget: null, tokensUsed: null });

export function piProvider(config: unknown, provider: string): boolean {
  const providers = object(object(object(config).agents).providers), seen = new Set<string>();
  let id = provider;
  while (id !== "pi") {
    if (seen.has(id) || seen.size >= 10) throw new Error("Invalid provider inheritance");
    seen.add(id); const parent = object(providers[id]).extends;
    if (typeof parent !== "string") return false;
    id = parent;
  }
  return true;
}

// `goal` is absent on ordinary entries and null when pi-goal cleared it.
interface Node { parent: string | null; goal?: unknown }
interface Index { session: string | null; linear: boolean; nodes: Map<string, Node>; leaf: string | null; latest?: { goal: unknown }; recorded: boolean; damagedTail: boolean }
const index = (): Index => ({ session: null, linear: false, nodes: new Map(), leaf: null, recorded: false, damagedTail: false });
function add(state: Index, line: string): void {
  let e: Record<string, unknown>;
  try { e = object(JSON.parse(line)); }
  catch (error) {
    // Pi skips a damaged row. In a tree, a lost row that mattered also breaks
    // the parent chain; a linear file offers no such check. A damaged last row
    // has no child to show that, so the state stays unknown until a good row.
    if (state.session && !state.linear) { state.damagedTail = true; return; }
    throw error;
  }
  state.damagedTail = false;
  if (!state.session) {
    if (e.type !== "session" || typeof e.id !== "string" || ![undefined, 1, 2, 3].includes(e.version as number)) throw new Error("Invalid Pi session header");
    state.session = e.id; state.linear = e.version === undefined || e.version === 1; return;
  }
  if (e.type === "session") throw new Error("Repeated Pi session header");
  const goal = e.type === "custom" && e.customType === "pi-goal" ? { goal: object(e.data).goal ?? null } : undefined;
  if (goal) state.recorded = true;
  // Version 1 files are a flat list: the last pi-goal entry wins.
  if (state.linear) { if (goal) state.latest = goal; return; }
  if (typeof e.id !== "string" || !(e.parentId === null || typeof e.parentId === "string") || state.nodes.has(e.id) || state.nodes.size >= maxNodes) throw new Error("Unverifiable Pi branch");
  state.nodes.set(e.id, { parent: e.parentId, ...goal });
  // Pi restores its leaf from the last row in the file.
  state.leaf = e.id;
}
function decode(value: unknown, session: string): GoalDetails {
  if (value === null) return empty("cleared", true);
  const g = object(value);
  const states: Record<string, GoalState> = { active: "active", paused: "paused", complete: "complete", budget_limited: "limited" };
  const objective = typeof g.objective === "string" ? g.objective.trim() : "";
  const count = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (g.version !== 1 || typeof g.id !== "string" || !g.id || !objective || objective.length > 128_000 || !Object.hasOwn(states, String(g.status))
    || !count(g.tokensUsed) || g.tokenBudget != null && !(count(g.tokenBudget) && g.tokenBudget !== 0)) return empty();
  const state = states[String(g.status)], tokenBudget = (g.tokenBudget ?? null) as number | null;
  // pi-goal rewrites usage after every turn; only identity and intent are revised.
  return { reading: { state, key: hash(objective), evidence: true, source: "pi" }, objective, tokenBudget, tokensUsed: g.tokensUsed as number,
    revision: hash(JSON.stringify([session, g.id, objective, state, tokenBudget])) };
}
function details(state: Index, session: string): GoalDetails {
  if (state.session !== session || state.damagedTail) return empty();
  const none = () => empty("cleared", state.recorded);
  if (state.linear) return state.latest ? decode(state.latest.goal, session) : none();
  // Follows the file's current branch; pi-goal itself keeps its in-memory goal
  // until restart.
  let leaf = state.leaf; const seen = new Set<string>();
  while (leaf !== null) {
    if (seen.has(leaf)) return empty(); seen.add(leaf);
    const node = state.nodes.get(leaf); if (!node) return empty();
    if (node.goal !== undefined) return decode(node.goal, session);
    leaf = node.parent;
  }
  return none();
}
export function readPiGoal(text: string, session: string): GoalDetails {
  if (!text.endsWith("\n")) return empty();
  try { const state = index(); for (const line of text.split("\n")) if (line.trim()) add(state, line); return details(state, session); }
  catch { return empty(); }
}

// `recorded` is false when the file holds no pi-goal entry at all.
interface Snapshot { value: GoalDetails; recorded: boolean }
interface Cached extends Snapshot { path: string; session: string; inode: bigint; dev: bigint; size: number; mtime: bigint; offset: number; index: Index }
export class PiGoals {
  private cache = new Map<string, Cached>();
  private pending = new Map<string, Promise<GoalDetails | null>>();
  private serial: Promise<unknown> = Promise.resolve();
  // `supportsCommand` confirms that this session's /goal belongs to pi-goal.
  constructor(private readonly home: string, private readonly supportsCommand: (agent: PaseoAgent) => Promise<boolean>) {}
  // Background discovery is memory-only, as for OMP.
  cached(agent: PaseoAgent): GoalDetails | null {
    const hit = this.cache.get(agent.id);
    return hit && hit.recorded && hit.session === agent.persistence?.sessionId && hit.path === agent.persistence?.nativeHandle ? hit.value : null;
  }
  // null means "not a pi-goal session": the caller keeps its timeline fallback.
  details(agent: PaseoAgent): Promise<GoalDetails | null> {
    const key = JSON.stringify([agent.id, agent.provider, agent.persistence?.sessionId, agent.persistence?.nativeHandle, agent.status]);
    const pending = this.pending.get(key); if (pending) return pending;
    const task = this.inspect(agent); this.pending.set(key, task);
    void task.then(() => this.pending.delete(key), () => this.pending.delete(key)); return task;
  }
  private async inspect(agent: PaseoAgent): Promise<GoalDetails | null> {
    let config: unknown = {};
    try { config = JSON.parse(await readFile(join(this.home, "config.json"), "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (!piProvider(config, agent.provider)) return null;
    const session = agent.persistence?.sessionId, path = agent.persistence?.nativeHandle;
    let snapshot: Snapshot = { value: empty("cleared", false), recorded: false };
    if (session && path) {
      const task = this.serial.then(() => this.read(agent.id, session, path));
      this.serial = task.catch(() => {});
      snapshot = await task;
    }
    if (snapshot.recorded || snapshot.value.reading.state === "unknown") return snapshot.value;
    return await this.supportsCommand(agent) ? snapshot.value : null;
  }
  private async read(id: string, session: string, path: string): Promise<Snapshot> {
    const failed: Snapshot = { value: empty(), recorded: false };
    if (!isAbsolute(path) || !path.endsWith(".jsonl")) return failed;
    try {
      let before;
      try { before = await lstat(path, { bigint: true }); }
      catch (e) {
        // Pi creates the file with the first conversation message.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        this.cache.delete(id); return { value: empty("cleared", false), recorded: false };
      }
      if (!before.isFile()) return failed;
      const size = Number(before.size); let hit = this.cache.get(id);
      if (hit?.session !== session || hit.path !== path || hit.inode !== before.ino || hit.dev !== before.dev || size < hit.size || size === hit.size && before.mtimeNs !== hit.mtime || size - hit.offset > appendLimit) hit = undefined;
      if (hit && hit.size === size) return hit;
      if (!hit && size > coldLimit) return failed;
      // A link or pipe swapped in after lstat must not be followed or block.
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat({ bigint: true }); if (stat.ino !== before.ino || stat.dev !== before.dev) return failed;
        const state = hit?.index ?? index(); let offset = hit?.offset ?? 0, readOffset = offset, length = 0;
        let parts: Buffer[] = [];
        const buffer = Buffer.alloc(chunkSize);
        while (readOffset < size) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - readOffset), readOffset);
          if (!bytesRead) throw new Error("Incomplete Pi history");
          readOffset += bytesRead;
          const chunk = buffer.subarray(0, bytesRead);
          let start = 0, end: number;
          while ((end = chunk.indexOf(10, start)) >= 0) {
            const piece = chunk.subarray(start, end);
            const line = (parts.length ? Buffer.concat([...parts, piece]) : piece).toString("utf8");
            if (line.trim()) add(state, line);
            offset += length + piece.length + 1; parts = []; length = 0; start = end + 1;
          }
          if (start < chunk.length) { parts.push(Buffer.from(chunk.subarray(start))); length += chunk.length - start; }
          if (length > maxLine) throw new Error("Pi history row exceeds read budget");
          await setImmediate();
        }
        const after = await lstat(path, { bigint: true });
        if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeNs !== before.mtimeNs) throw new Error("Pi history changed during inspection");
        const value = length ? empty() : details(state, session);
        const next: Cached = { value, recorded: state.recorded, path, session, inode: before.ino, dev: before.dev, size, mtime: before.mtimeNs, offset, index: state };
        this.cache.delete(id);
        while (this.cache.size >= 4) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(id, next);
        return next;
      } finally { await file.close(); }
    } catch { this.cache.delete(id); return failed; }
  }
  private async confirm(agent: PaseoAgent, check: () => void, done: (after: GoalDetails) => boolean): Promise<GoalDetails | null> {
    for (let n = 0; n < 20; n++) {
      const after = await this.details(agent); check();
      if (after && done(after)) return after;
      await new Promise((resolve) => setTimeout(resolve, 250)); check();
    }
    return null;
  }
  async control(agent: PaseoAgent, revision: string, action: "pause" | "resume", check: () => void, send: () => Promise<void>): Promise<GoalReading> {
    const before = await this.details(agent); check();
    const from = action === "pause" ? "active" : "paused", to = action === "pause" ? "paused" : "active";
    if (!before || before.revision !== revision || !before.objective || before.reading.state !== from) throw new Error("The Pi goal changed or is unavailable. Reload its goal controls.");
    await send(); check();
    // A resumed goal may reach its budget or finish before the first check.
    const accepted = action === "pause" ? [to] : [to, "limited", "complete"];
    const after = await this.confirm(agent, check, (next) => next.reading.key === before.reading.key && accepted.includes(next.reading.state));
    if (!after) throw new Error("Pi has not confirmed the goal action. Check the conversation and reload before trying again.");
    return after.reading;
  }
  // pi-goal asks "Replace goal?" before overwriting an unfinished goal, which
  // would block an inline edit. Clear first, confirm it, then set the new one.
  // `send` runs once per command, must wait until the session is idle, and calls
  // `dispatched` just before the message can reach the provider.
  async edit(agent: PaseoAgent, revision: string, objective: string, check: () => void, send: (command: string, dispatched: () => void) => Promise<void>): Promise<GoalReading> {
    const invalid = goalObjectiveError(objective, "pi"); if (invalid) throw new Error(invalid);
    const before = await this.details(agent); check();
    if (!before || before.revision !== revision || !before.objective || !["active", "paused", "limited"].includes(before.reading.state)) throw new Error("The Pi goal changed or is unavailable. Reload before saving.");
    const text = objective.trim();
    if (text === before.objective) return before.reading;
    // Validate the second command before the first one destroys anything.
    const command = piGoalCommand(text, before.tokenBudget);
    if (!command) throw new Error("Pi cannot keep this token budget with this objective. Start the text with a different word.");
    const lost = "The previous goal was cleared, but Pi has not confirmed the new one. Check the conversation before trying again.";
    // Once the clear can have reached Pi, every failure may have cost the goal.
    let clearing = false, after: GoalDetails | null = null;
    try {
      await send("/goal clear", () => { clearing = true; }); check();
      if (await this.confirm(agent, check, (next) => next.reading.state === "cleared")) {
        await send(command, () => {}); check();
        after = await this.confirm(agent, check, (next) => next.objective === text && next.tokenBudget === before.tokenBudget);
      }
    } catch (error) { throw clearing ? new Error(lost) : error; }
    if (!after) throw new Error(lost);
    return after.reading;
  }
}
