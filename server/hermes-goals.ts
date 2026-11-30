import type { PaseoAgent } from "@getpaseo/client";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { goalObjectiveError, hermesGoalCommand, normalizeHermesObjective } from "../shared/goal-editor";
import type { GoalDetails, GoalReading, GoalState } from "./goals";

// Reads the standing goal that Hermes keeps in its SQLite state database. Only
// the one `goal:<session>` metadata row is queried. Never writes the database:
// every change goes through the owning session's /goal command.
const maxValue = 256 * 1024, maxObjective = 128_000, maxCached = 16;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
// Hermes writes exactly this when a goal spends its turn budget.
const budgetPause = /^turn budget exhausted \(\d+\/\d+\)$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const empty = (state: GoalState = "unknown", evidence = state === "unknown"): GoalDetails => ({ reading: { state, key: null, evidence, source: "hermes", nativeContinuation: false }, objective: null, revision: "", tokenBudget: null, tokensUsed: null });

// The provider's entries from the most specific one to Hermes itself, or null.
function hermesChain(config: unknown, provider: string): Record<string, unknown>[] | null {
  const providers = object(object(object(config).agents).providers), seen = new Set<string>(), chain: Record<string, unknown>[] = [];
  let id = provider;
  while (id !== "hermes") {
    if (seen.has(id) || seen.size >= 10) throw new Error("Invalid provider inheritance");
    seen.add(id); const entry = object(providers[id]);
    if (typeof entry.extends !== "string") return null;
    chain.push(entry); id = entry.extends;
  }
  chain.push(object(providers.hermes));
  return chain;
}
export function hermesProvider(config: unknown, provider: string): boolean { return hermesChain(config, provider) !== null; }

// The Hermes home this provider runs in, or null when it cannot be verified. A
// sticky `hermes profile use` selection is not followed.
export function hermesHome(config: unknown, provider: string, inherited: string | undefined = process.env.HERMES_HOME): string | null {
  const configured = hermesChain(config, provider)?.map((entry) => object(entry.env)).find((env) => Object.hasOwn(env, "HERMES_HOME"));
  const home = configured ? configured.HERMES_HOME : inherited?.trim() || join(homedir(), ".hermes");
  return typeof home === "string" && isAbsolute(home) && !home.includes("\0") ? home : null;
}

// The ACP session ID is Hermes's own goal key. Nothing but one canonical UUID is
// accepted. A bare ID remains from when Hermes was a built-in ACP provider.
export function hermesSessionId(agent: Pick<PaseoAgent, "persistence">): string | null {
  let persistence: unknown = agent.persistence?.metadata?.pluginProviderPersistence;
  if (persistence === undefined) {
    const sessionId = agent.persistence?.sessionId;
    if (!sessionId?.startsWith("plugin:")) return sessionId && uuid.test(sessionId) ? sessionId : null;
    try { persistence = JSON.parse(sessionId.slice("plugin:".length)); } catch { return null; }
  }
  const { version, data } = object(persistence);
  if (version !== 1) return null;
  const id = object(data).sessionId;
  return typeof id === "string" && uuid.test(id) ? id : null;
}

// Decodes one stored GoalState. Unknown extra fields are ignored.
export function readHermesGoal(raw: string, sessionId: string): GoalDetails {
  if (Buffer.byteLength(raw) > maxValue) return empty();
  let g: Record<string, unknown>; try { g = object(JSON.parse(raw)); } catch { return empty(); }
  const objective = typeof g.goal === "string" ? g.goal.trim() : "";
  const count = (v: unknown, min: number) => v === undefined || typeof v === "number" && Number.isSafeInteger(v) && v >= min;
  if (!objective || objective.length > maxObjective || !count(g.turns_used, 0) || !count(g.max_turns, 1)) return empty();
  const state: GoalState = g.status === "active" ? "active" : g.status === "done" ? "complete" : g.status === "cleared" ? "cleared"
    : g.status !== "paused" ? "unknown" : typeof g.paused_reason === "string" && budgetPause.test(g.paused_reason) ? "limited" : "paused";
  if (state === "unknown") return empty();
  // A running goal's turn count is left out so that it cannot stale a Pause ticket.
  const revision = hash(JSON.stringify([sessionId, objective, g.status, g.paused_reason ?? null, g.max_turns ?? null, g.created_at ?? null]));
  // Hermes keeps the text of a cleared goal; it is no longer the current one.
  if (state === "cleared") return { ...empty("cleared", true), revision };
  // Hermes owns every active goal, here or in another Hermes client. Paseo never
  // adds a continuation prompt, even if this session's /goal cannot be verified.
  return { reading: { state, key: hash(objective), evidence: true, source: "hermes", nativeContinuation: state === "active" }, objective, revision, tokenBudget: null, tokensUsed: null };
}

function stat(path: string): BigIntStats | null {
  try { return lstatSync(path, { bigint: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}
const mark = (s: BigIntStats | null) => s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` : "-";
// Bytes 18 and 19 of the header are 2 for a write-ahead-log database.
function walMode(path: string): boolean {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const header = Buffer.alloc(20); return readSync(file, header, 0, 20, 0) === 20 && (header[18] === 2 || header[19] === 2); }
  finally { closeSync(file); }
}

// null means the database holds no goal for this session.
function query(path: string, sessionId: string, immutable: boolean): { value: unknown } | null {
  // Loaded on use: a runtime without node:sqlite must not break the plugin.
  const sqlite = process.getBuiltinModule("node:sqlite");
  const url = pathToFileURL(path); if (immutable) url.searchParams.set("immutable", "1");
  const db = new sqlite.DatabaseSync(immutable ? url : path, { readOnly: true });
  try {
    // Reads are synchronous, so wait only briefly for a writer.
    db.exec("PRAGMA busy_timeout = 100");
    // An oversized value stays in SQLite and reads as null, which is unknown.
    const row = db.prepare(`SELECT CASE WHEN length(CAST(value AS BLOB)) <= ${maxValue} THEN value END AS value, length(CAST(value AS BLOB)) AS byte_len FROM state_meta WHERE key = ?`).get(`goal:${sessionId}`);
    return row ? { value: row.value } : null;
  } catch (e) {
    if (e instanceof Error && /^no such table: state_meta$/.test(e.message)) return null;
    throw e;
  } finally { db.close(); }
}

interface Snapshot { signature: string; value: GoalDetails }
export class HermesGoals {
  private snapshots = new Map<string, Snapshot>();
  private pending = new Map<string, Promise<GoalDetails | null>>();
  constructor(private readonly home: string, private readonly inheritedHome = process.env.HERMES_HOME) {}
  // null means "not a Hermes session".
  details(agent: PaseoAgent): Promise<GoalDetails | null> {
    const key = JSON.stringify([agent.id, agent.provider, agent.persistence?.sessionId, hermesSessionId(agent), agent.status]);
    const pending = this.pending.get(key); if (pending) return pending;
    const task = this.inspect(agent); this.pending.set(key, task);
    void task.then(() => this.pending.delete(key), () => this.pending.delete(key)); return task;
  }
  private async inspect(agent: PaseoAgent): Promise<GoalDetails | null> {
    let config: unknown = {};
    try { config = JSON.parse(await readFile(join(this.home, "config.json"), "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (!hermesProvider(config, agent.provider)) return null;
    if (!agent.persistence?.sessionId && agent.persistence?.metadata?.pluginProviderPersistence === undefined) return empty("cleared", false);
    const sessionId = hermesSessionId(agent), home = hermesHome(config, agent.provider, this.inheritedHome);
    if (!sessionId || !home) return empty();
    return this.read(join(home, "state.db"), sessionId);
  }
  private read(path: string, sessionId: string): GoalDetails {
    const key = JSON.stringify([path, sessionId]);
    try {
      const before = stat(path);
      if (!before) { this.snapshots.delete(key); return empty("cleared", false); }
      const wal = stat(`${path}-wal`), shm = stat(`${path}-shm`), journal = stat(`${path}-journal`);
      // SQLite would follow a link in place of the database or a companion file.
      if (![before, wal, shm, journal].every((s) => !s || s.isFile())) return empty();
      const signature = `${mark(before)}|${mark(wal)}`;
      const cached = this.snapshots.get(key); if (cached?.signature === signature) return cached.value;
      // Opening an existing log without its index would create the index.
      if (wal && !shm) return empty();
      // A cleanly closed WAL database has no companion files, and an ordinary
      // read-only open would create them. An immutable open creates nothing but
      // takes no locks, so its result counts only if the files stayed unchanged.
      const immutable = !wal && walMode(path);
      const row = query(path, sessionId, immutable);
      const after = stat(path);
      if (!after?.isFile() || after.dev !== before.dev || after.ino !== before.ino) return empty();
      if (immutable && (mark(after) !== mark(before) || stat(`${path}-wal`))) return empty();
      const value = !row ? empty("cleared", false) : typeof row.value === "string" ? readHermesGoal(row.value, sessionId) : empty();
      this.snapshots.delete(key);
      if (value.reading.state === "unknown") return value;
      while (this.snapshots.size >= maxCached) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(key, { signature, value });
      return value;
    } catch { this.snapshots.delete(key); return empty(); }
  }
  private async confirm(agent: PaseoAgent, check: () => void, done: (after: GoalDetails) => boolean): Promise<GoalDetails | null> {
    for (let n = 0; n < 20; n++) {
      const after = await this.details(agent); check();
      if (after && done(after)) return after;
      await new Promise((resolve) => setTimeout(resolve, 250)); check();
    }
    return null;
  }
  async control(agent: PaseoAgent, revision: string, action: "pause" | "resume" | "clear", check: () => void, send: () => Promise<void>): Promise<GoalReading> {
    const before = await this.details(agent); check();
    const from: GoalState[] = action === "pause" ? ["active"] : action === "resume" ? ["paused"] : ["active", "paused", "limited"];
    if (!before || before.revision !== revision || !before.objective || !from.includes(before.reading.state)) throw new Error("The Hermes goal changed or is unavailable. Reload its goal controls.");
    await send(); check();
    // A resumed goal may reach its budget or finish before the first check.
    const accepted: GoalState[] = action === "pause" ? ["paused"] : action === "resume" ? ["active", "limited", "complete"] : ["cleared"];
    const after = await this.confirm(agent, check, (next) => (action === "clear" || next.reading.key === before.reading.key) && accepted.includes(next.reading.state));
    if (!after) throw new Error("Hermes has not confirmed the goal action. Check the conversation and reload before trying again.");
    return after.reading;
  }
  // A new /goal replaces the stored goal, including its turn count, subgoals,
  // gates, and completion contract.
  async edit(agent: PaseoAgent, revision: string, objective: string, check: () => void, send: (command: string) => Promise<void>): Promise<GoalReading> {
    const invalid = goalObjectiveError(objective, "hermes"); if (invalid) throw new Error(invalid);
    const before = await this.details(agent); check();
    if (!before || before.revision !== revision || !before.objective || !["active", "paused", "limited"].includes(before.reading.state)) throw new Error("The Hermes goal changed or is unavailable. Reload before saving.");
    const expected = normalizeHermesObjective(objective);
    if (expected === before.objective) return before.reading;
    await send(hermesGoalCommand(expected)); check();
    const after = await this.confirm(agent, check, (next) => next.objective === expected && next.revision !== revision);
    if (!after) throw new Error("Hermes has not confirmed the replacement goal. Check the conversation and reload before trying again.");
    return after.reading;
  }
}
