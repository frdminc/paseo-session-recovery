import type { PaseoAgent } from "@getpaseo/client";
import { appendFile, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goalObjectiveError, piGoalCommand } from "../shared/goal-editor";
import { nativeGoalCommand } from "./host";
import { PiGoals, piProvider, readPiGoal } from "./pi-goals";

const session = "00000000-0000-4000-8000-000000000002";
const header = { type: "session", version: 3, id: session };
const goal = (patch: Record<string, unknown> = {}) => ({ version: 1, id: "goal-a", objective: "Fixture objective", status: "active", tokenBudget: 2000, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1, ...patch });
const entry = (id: string, parentId: string | null, value: unknown = goal()) => ({ type: "custom", id, parentId, customType: "pi-goal", data: { goal: value, statusBarEnabled: true } });
const message = (id: string, parentId: string | null, text = "hello") => ({ type: "message", id, parentId, message: { role: "user", content: text } });
const lines = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e) + "\n").join("");

describe("pi-goal session entries", () => {
  it("reads the flat version 1 fixture shape, and the last entry wins", () => {
    const flat = (value: unknown) => ({ type: "custom", customType: "pi-goal", data: { goal: value } });
    const start = lines({ ...header, version: 1 }, flat(goal()));
    expect(readPiGoal(start, session)).toMatchObject({ objective: "Fixture objective", tokenBudget: 2000, tokensUsed: 0, reading: { state: "active", source: "pi" } });
    expect(readPiGoal(start + lines(flat(null)), session)).toMatchObject({ objective: null, reading: { state: "cleared", evidence: true } });
    expect(readPiGoal(start + "{\n", session).reading.state).toBe("unknown");
  });
  it("maps every status and keeps usage out of the revision", () => {
    for (const [status, state] of [["active", "active"], ["paused", "paused"], ["complete", "complete"], ["budget_limited", "limited"]]) {
      expect(readPiGoal(lines(header, entry("a", null, goal({ status }))), session).reading.state).toBe(state);
    }
    for (const tokenBudget of [null, undefined]) expect(readPiGoal(lines(header, entry("a", null, goal({ tokenBudget }))), session)).toMatchObject({ tokenBudget: null, reading: { state: "active" } });
    const before = readPiGoal(lines(header, entry("a", null)), session);
    const used = readPiGoal(lines(header, entry("a", null), entry("b", "a", goal({ tokensUsed: 50, updatedAt: 9 }))), session);
    expect(used.revision).toBe(before.revision);
    expect(readPiGoal(lines(header, entry("a", null, goal({ id: "goal-b" }))), session).revision).not.toBe(before.revision);
  });
  it("follows the current branch so abandoned goals stay abandoned", () => {
    const old = entry("old", "root"), abandoned = entry("new", "old", goal({ id: "b", objective: "Abandoned" }));
    const root = message("root", null);
    expect(readPiGoal(lines(header, root, old, abandoned, message("back", "old")), session).objective).toBe("Fixture objective");
    expect(readPiGoal(lines(header, root, old, message("rewound", "root")), session)).toMatchObject({ objective: null, reading: { state: "cleared", evidence: true } });
    expect(readPiGoal(lines(header, root), session)).toMatchObject({ reading: { state: "cleared", evidence: false } });
  });
  it("fails closed on malformed or foreign state", () => {
    const start = lines(header, entry("a", null));
    for (const text of [start.trimEnd(), start + lines(message("b", "missing")), start + lines(entry("a", null)), lines(entry("a", null)), lines({ ...header, version: 9 })]) {
      expect(readPiGoal(text, session).reading.state).toBe("unknown");
    }
    expect(readPiGoal(start, "other").reading.state).toBe("unknown");
    for (const patch of [{ version: 2 }, { objective: "" }, { status: "other" }, { tokensUsed: -1 }, { tokenBudget: 0 }, { id: "" }]) {
      expect(readPiGoal(lines(header, entry("a", null, goal(patch))), session).reading.state).toBe("unknown");
    }
    // A damaged row is skipped, as Pi does, unless the branch needed it.
    expect(readPiGoal(start + "{broken\n" + lines(message("b", "a")), session).reading.state).toBe("active");
    // A damaged last row may have been the newest goal: do not revive the older one.
    expect(readPiGoal(start + "{broken\n", session)).toMatchObject({ objective: null, reading: { state: "unknown" } });
  });
  it("accepts custom providers extending pi", () => {
    const config = { agents: { providers: { base: { extends: "pi" }, nested: { extends: "base" }, other: { extends: "claude" }, cycle: { extends: "cycle" } } } };
    expect(["pi", "base", "nested"].every((id) => piProvider(config, id))).toBe(true);
    expect(piProvider(config, "other")).toBe(false); expect(() => piProvider(config, "cycle")).toThrow(/inheritance/);
    expect(nativeGoalCommand([{ name: "goal", kind: "command", description: "Set, view, pause, resume, clear, or configure a long-running goal" }], "pi")).toBe(true);
    expect(nativeGoalCommand([{ name: "goal", kind: "command", description: "Another goal extension" }], "pi")).toBe(false);
  });
  it("builds only commands that pi-goal parses back unchanged", () => {
    expect(piGoalCommand("Ship it\nwith tests", 2000)).toBe("/goal --tokens 2000 Ship it\nwith tests");
    expect(piGoalCommand("Ship it", null)).toBe("/goal Ship it");
    expect(piGoalCommand("m is the variable to rename", 2000)).toBeNull();
    expect(piGoalCommand("Explain --tokens 5 here", null)).toBeNull();
    for (const text of ["clear", "Pause", "status", "statusbar off", "use --tokens=4k"]) expect(goalObjectiveError(text, "pi")).not.toBeNull();
    expect(goalObjectiveError("Clear the backlog", "pi")).toBeNull();
  });
});

describe("pi-goal session files and controls", () => {
  let root: string, path: string, agent: PaseoAgent, reader: PiGoals;
  const supports = vi.fn(async () => true);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "recovery-pi-test-")); path = join(root, `fixture_${session}.jsonl`);
    await writeFile(path, lines(header, entry("a", null)));
    supports.mockReset(); supports.mockResolvedValue(true);
    reader = new PiGoals(root, supports);
    agent = { id: "agent", provider: "pi", status: "idle", persistence: { sessionId: session, nativeHandle: path } } as PaseoAgent;
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const read = async () => (await reader.details(agent))!;

  it("reads incrementally without writing, and rereads rewritten files", async () => {
    const before = await readFile(path, "utf8");
    expect(reader.cached(agent)).toBeNull();
    expect(await read()).toMatchObject({ objective: "Fixture objective" });
    expect(await readFile(path, "utf8")).toBe(before); expect(reader.cached(agent)).not.toBeNull();
    // A long multi-chunk row followed by the next state.
    await appendFile(path, lines(message("big", "a", "x".repeat(3 * 1024 * 1024)), entry("b", "big", goal({ status: "paused" }))));
    expect((await read()).reading.state).toBe("paused");
    await appendFile(path, "{\"type\":");
    expect((await read()).reading.state).toBe("unknown");
    await writeFile(path, lines(header, entry("z", null, goal({ objective: "Rewritten" }))));
    expect((await read()).objective).toBe("Rewritten");
  });
  it("stays unknown after a damaged last row until a good row follows it", async () => {
    expect((await read()).reading.state).toBe("active");
    await appendFile(path, "{broken\n");
    expect((await read()).reading.state).toBe("unknown");
    await appendFile(path, lines(message("b", "a")));
    expect((await read()).reading.state).toBe("active");
  });
  it("keeps the timeline fallback unless the session belongs to pi-goal", async () => {
    await writeFile(path, lines(header, message("a", null)));
    expect(await read()).toMatchObject({ reading: { state: "cleared", evidence: false, source: "pi" } });
    supports.mockResolvedValue(false); expect(await reader.details(agent)).toBeNull(); expect(reader.cached(agent)).toBeNull();
    // Not yet persisted: Pi creates the file with the first message.
    await rm(path); supports.mockResolvedValue(true); expect((await read()).reading.state).toBe("cleared");
    expect(await reader.details({ ...agent, provider: "codex" })).toBeNull();
  });
  it("does not follow symlinks or read oversized files", async () => {
    const link = join(root, "link.jsonl"); await symlink(path, link);
    expect((await reader.details({ ...agent, persistence: { ...agent.persistence!, nativeHandle: link } }))?.reading.state).toBe("unknown");
    await truncate(path, 65 * 1024 * 1024); expect((await read()).reading.state).toBe("unknown");
  });
  it("pauses and resumes once, confirming the native state", async () => {
    const send = vi.fn(async () => { await appendFile(path, lines(entry("b", "a", goal({ status: "paused" })))); });
    const before = await read();
    await expect(reader.control(agent, "stale", "pause", () => {}, send)).rejects.toThrow(/changed/);
    expect(await reader.control(agent, before.revision, "pause", () => {}, send)).toMatchObject({ state: "paused" });
    const paused = await read();
    await expect(reader.control(agent, paused.revision, "pause", () => {}, send)).rejects.toThrow(/changed/);
    expect(await reader.control(agent, paused.revision, "resume", () => {}, async () => { await appendFile(path, lines(entry("c", "b"))); })).toMatchObject({ state: "active" });
    expect(send).toHaveBeenCalledOnce();
  });
  it("clears, confirms, then sets the replacement with the same budget", async () => {
    const sent: string[] = []; let last = "a";
    const write = async (id: string, value: unknown) => { await appendFile(path, lines(entry(id, last, value))); last = id; };
    const before = await read();
    const result = await reader.edit(agent, before.revision, "Edited objective", () => {}, async (command, dispatched) => {
      dispatched(); sent.push(command);
      if (command === "/goal clear") await write("b", null); else await write("c", goal({ id: "goal-b", objective: "Edited objective" }));
    });
    expect(result).toMatchObject({ state: "active" });
    expect(sent).toEqual(["/goal clear", "/goal --tokens 2000 Edited objective"]);
  });
  it("sends nothing for unchanged, invalid or stale edits", async () => {
    const before = await read(), send = vi.fn(async () => {});
    await reader.edit(agent, before.revision, before.objective!, () => {}, send);
    await expect(reader.edit(agent, before.revision, "k is unsafe with a budget", () => {}, send)).rejects.toThrow(/budget/);
    await expect(reader.edit(agent, before.revision, "clear", () => {}, send)).rejects.toThrow();
    await expect(reader.edit(agent, "stale", "Edited", () => {}, send)).rejects.toThrow(/changed/);
    expect(send).not.toHaveBeenCalled();
  });
  it("reports a lost replacement without retrying", async () => {
    const before = await read();
    const send = vi.fn(async (command: string, dispatched: () => void) => { dispatched(); if (command !== "/goal clear") throw new Error("Receipt lost"); await appendFile(path, lines(entry("b", "a", null))); });
    await expect(reader.edit(agent, before.revision, "Edited objective", () => {}, send)).rejects.toThrow(/previous goal was cleared/);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("reports a cleared goal when the session check fails after the clear", async () => {
    const before = await read(); let changed = false;
    const check = () => { if (changed) throw new Error("The session changed while you were editing."); };
    const send = vi.fn(async (_command: string, dispatched: () => void) => { dispatched(); await appendFile(path, lines(entry("b", "a", null))); changed = true; });
    await expect(reader.edit(agent, before.revision, "Edited objective", check, send)).rejects.toThrow(/previous goal was cleared/);
    expect(send).toHaveBeenCalledOnce();
  });
  it("reports an unconfirmed clear delivery as a cleared goal", async () => {
    const before = await read();
    const send = vi.fn(async (_command: string, dispatched: () => void) => { dispatched(); throw new Error("Receipt lost"); });
    await expect(reader.edit(agent, before.revision, "Edited objective", () => {}, send)).rejects.toThrow(/previous goal was cleared/);
    expect(send).toHaveBeenCalledOnce();
  });
  it("keeps the original error when the clear was never dispatched", async () => {
    const before = await read(), send = vi.fn(async () => { throw new Error("This workspace is unavailable."); });
    await expect(reader.edit(agent, before.revision, "Edited objective", () => {}, send)).rejects.toThrow(/workspace is unavailable/);
    expect(send).toHaveBeenCalledOnce();
  });
  it("never sends the replacement when clearing is unconfirmed", async () => {
    const before = await read(), send = vi.fn(async (_command: string, dispatched: () => void) => { dispatched(); });
    await expect(reader.edit(agent, before.revision, "Edited objective", () => {}, send)).rejects.toThrow(/previous goal was cleared/);
    expect(send).toHaveBeenCalledOnce();
  }, 15_000);
});
