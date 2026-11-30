import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PaseoAgent } from "@getpaseo/client";
import { HermesGoals, hermesHome, hermesProvider, hermesSessionId, readHermesGoal } from "./hermes-goals";
import { goalObjectiveError, hermesGoalCommand, normalizeHermesObjective } from "../shared/goal-editor";

// Every record here is invented. Only the record shapes follow Hermes.
const session = "00000000-0000-4000-8000-000000000001";
const stored = (extra: Record<string, unknown> = {}) => ({ goal: "Original fixture", status: "active", turns_used: 1, max_turns: 20, created_at: 1.5, last_turn_at: 2.5, paused_reason: null, ...extra });
const read = (extra: Record<string, unknown> = {}) => readHermesGoal(JSON.stringify(stored(extra)), session);
const open = (path: string): DatabaseSync => new (process.getBuiltinModule("node:sqlite").DatabaseSync)(path);

describe("Hermes goal records", () => {
  it("reads an active goal and ignores newer fields", () => {
    expect(read({ subgoals: ["extra"], contract: { outcome: "x" }, gates: [], waiting_on_pid: 7, future: { nested: true } })).toMatchObject({
      objective: "Original fixture", tokenBudget: null, tokensUsed: null, reading: { state: "active", source: "hermes", evidence: true, nativeContinuation: true } });
  });
  it.each([
    ["paused", "user-paused", "paused"], ["paused", "cancelled", "paused"], ["paused", null, "paused"],
    ["paused", "judged unachievable: turn budget exhausted (1/1)", "paused"], ["paused", "turn budget exhausted (20/20)", "limited"],
    ["done", null, "complete"],
  ])("maps %s (%s) to %s", (status, paused_reason, state) => {
    expect(read({ status, paused_reason }).reading.state).toBe(state);
  });
  it("keeps no objective for a cleared goal", () => {
    expect(read({ status: "cleared" })).toMatchObject({ objective: null, reading: { state: "cleared", key: null, evidence: true } });
  });
  it("claims native continuation for an active goal only", () => {
    for (const status of ["paused", "done", "cleared", "blocked"]) expect(read({ status }).reading.nativeContinuation).toBe(false);
  });
  it("revises on state, pause reason, objective, budget, and replacement but not on progress", () => {
    const first = read().revision;
    for (const change of [{ max_turns: 30 }, { status: "paused" }, { paused_reason: "user-paused" }, { goal: "Other fixture" }, { created_at: 9 }]) expect(read(change).revision).not.toBe(first);
    expect(read({ turns_used: 2, last_turn_at: 99, last_reason: "noise" }).revision).toBe(first);
    expect(readHermesGoal(JSON.stringify(stored()), "other").revision).not.toBe(first);
  });
  it.each([{ status: "blocked" }, { status: 1 }, { goal: "  " }, { goal: 5 }, { goal: "x".repeat(128_001) }, { turns_used: -1 }, { turns_used: "1" }, { turns_used: 1.5 }, { max_turns: 0 }, { max_turns: null }])("rejects %o", (change) => {
    expect(read(change).reading).toMatchObject({ state: "unknown", evidence: true });
  });
  it("rejects malformed and oversized payloads", () => {
    for (const raw of ["{", "null", "[]", JSON.stringify(stored({ padding: "x".repeat(256 * 1024) }))]) expect(readHermesGoal(raw, session).reading.state).toBe("unknown");
  });
});

describe("Hermes identity and configuration", () => {
  const agent = (persistence: unknown) => ({ persistence }) as PaseoAgent;
  const saved = (data: unknown, version = 1) => ({ version, data });
  const encoded = (value: unknown) => ({ sessionId: `plugin:${JSON.stringify(value)}` });
  it("accepts every saved form of one session UUID", () => {
    for (const persistence of [encoded(saved({ sessionId: session })), { sessionId: "opaque", metadata: { pluginProviderPersistence: saved({ sessionId: session }) } }, { sessionId: session }]) {
      expect(hermesSessionId(agent(persistence))).toBe(session);
    }
  });
  it.each(["../escape", `${session}/x`, session.toUpperCase().replace("0", "A"), "20260101_000000_abc123", ""])("rejects the ID %j", (id) => {
    expect(hermesSessionId(agent({ sessionId: id }))).toBeNull();
    expect(hermesSessionId(agent(encoded(saved({ sessionId: id }))))).toBeNull();
  });
  it("rejects other persistence shapes without falling back", () => {
    for (const value of [saved({ sessionId: session }, 2), saved({}), null]) {
      expect(hermesSessionId(agent(encoded(value)))).toBeNull();
      expect(hermesSessionId(agent({ sessionId: session, metadata: { pluginProviderPersistence: value } }))).toBeNull();
    }
    for (const persistence of [undefined, { sessionId: "plugin:{" }]) expect(hermesSessionId(agent(persistence))).toBeNull();
  });
  const chain = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { extends: i ? `p${i - 1}` : "hermes" }]));
  const config = { agents: { providers: { ...chain, cycle: { extends: "cycle" }, other: { extends: "claude" } } } };
  it("follows provider inheritance only to Hermes", () => {
    expect(hermesProvider(config, "hermes")).toBe(true); expect(hermesProvider(config, "p5")).toBe(true);
    expect(hermesProvider(config, "other")).toBe(false); expect(hermesProvider(config, "claude")).toBe(false);
    expect(() => hermesProvider(config, "cycle")).toThrow(/inheritance/); expect(() => hermesProvider(config, "p11")).toThrow(/inheritance/);
  });
  it("takes HERMES_HOME from the most specific provider", () => {
    const homes = { agents: { providers: { hermes: { env: { HERMES_HOME: "/srv/base" } }, child: { extends: "hermes" },
      leaf: { extends: "child", env: { HERMES_HOME: "/srv/leaf" } }, relative: { extends: "hermes", env: { HERMES_HOME: "relative" } }, blank: { extends: "hermes", env: { HERMES_HOME: "" } } } } };
    expect(hermesHome(homes, "child", "/srv/inherited")).toBe("/srv/base");
    expect(hermesHome(homes, "leaf", "/srv/inherited")).toBe("/srv/leaf");
    expect(hermesHome(homes, "relative", "/srv/inherited")).toBeNull();
    expect(hermesHome(homes, "blank", "/srv/inherited")).toBeNull();
    expect(hermesHome({}, "hermes", "/srv/inherited")).toBe("/srv/inherited");
    expect(hermesHome({}, "hermes", "")).toMatch(/\.hermes$/);
    expect(hermesHome({}, "hermes", "relative")).toBeNull();
  });
});

describe("Hermes goal text", () => {
  it.each(["status", "show", "Pause", "resume", "continue", "unpause", "clear", "stop", "done", "unwait", "subgoals", "--", "/goal x", "/subgoal x", "bad\u0000text", "bad\u001btext", " ", "x".repeat(16_001)])("rejects %j", (text) => {
    expect(goalObjectiveError(text, "hermes")).not.toBeNull();
  });
  it.each(["Add retry logic to the uploader", "remove all", "subgoals list", "pause the fixture job", "Status page", "wait for the build", "gate the release", "draft a note", "-- flag", "Ship it"])("always sends %j as goal text", (text) => {
    expect(goalObjectiveError(text, "hermes")).toBeNull(); expect(hermesGoalCommand(text)).toBe(`/goal -- ${text}`);
  });
  it("joins lines the way Hermes does", () => {
    expect(normalizeHermesObjective("  First line \r\n\n  second third ")).toBe("First line second third");
  });
});

describe("Hermes goal database and controls", () => {
  let home: string, data: string, path: string, reader: HermesGoals, agent: PaseoAgent;
  const put = (db: DatabaseSync, value: unknown, id = session) => db.prepare("INSERT OR REPLACE INTO state_meta VALUES (?, ?)").run(`goal:${id}`, typeof value === "string" ? value : JSON.stringify(value));
  const create = (journal = "WAL", target = path) => {
    const db = open(target); db.exec(`PRAGMA journal_mode=${journal}; CREATE TABLE state_meta(key TEXT PRIMARY KEY, value TEXT)`); return db;
  };
  const write = (value: unknown, id = session) => { const db = open(path); try { put(db, value, id); } finally { db.close(); } };
  const seed = (value: unknown = stored(), journal = "WAL") => { const db = create(journal); put(db, value); db.close(); };
  const details = async () => (await reader.details(agent))!;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "recovery-hermes-test-")); data = join(home, "hermes data?#"); await mkdir(data);
    path = join(data, "state.db");
    await writeFile(join(home, "config.json"), JSON.stringify({ agents: { providers: { "hermes-fixture": { extends: "hermes" } } } }));
    reader = new HermesGoals(home, data);
    agent = { id: "fixture", provider: "hermes", status: "idle", persistence: { sessionId: session } } as unknown as PaseoAgent;
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  it("ignores other providers and agents without a session", async () => {
    expect(await reader.details({ ...agent, provider: "claude" })).toBeNull();
    expect((await reader.details({ ...agent, persistence: null }))!.reading).toMatchObject({ state: "cleared", evidence: false });
    expect((await reader.details({ ...agent, persistence: { sessionId: "not-a-uuid" } } as PaseoAgent))!.reading.state).toBe("unknown");
  });
  it("reports no goal for a missing database, table, or row without creating anything", async () => {
    expect((await details()).reading).toMatchObject({ state: "cleared", evidence: false });
    expect(await readdir(data)).toEqual([]);
    const db = open(path); db.exec("CREATE TABLE other(value TEXT)"); db.close();
    expect((await details()).reading).toMatchObject({ state: "cleared", evidence: false });
    await rm(path); create().close();
    expect((await details()).reading).toMatchObject({ state: "cleared", evidence: false });
  });
  it.each(["WAL", "DELETE"])("reads a closed %s database without writing or adding files", async (journal) => {
    seed(stored(), journal);
    const before = await readFile(path), info = await lstat(path, { bigint: true });
    expect(await details()).toMatchObject({ objective: "Original fixture", reading: { state: "active", nativeContinuation: true } });
    expect(await readdir(data)).toEqual(["state.db"]);
    expect(await readFile(path)).toEqual(before); expect((await lstat(path, { bigint: true })).mtimeNs).toBe(info.mtimeNs);
  });
  it("reads uncheckpointed WAL rows and notices later writes", async () => {
    const db = create();
    try {
      put(db, stored());
      const log = await readFile(`${path}-wal`);
      const first = await details();
      expect(first.objective).toBe("Original fixture");
      expect(await readFile(`${path}-wal`)).toEqual(log);
      put(db, stored({ turns_used: 2, goal: "Later fixture" }));
      const next = await details();
      expect(next.objective).toBe("Later fixture"); expect(next.revision).not.toBe(first.revision);
    } finally { db.close(); }
  });
  it("does not create the index for a log that has none", async () => {
    const source = join(home, "source.db"), db = create("WAL", source);
    try { put(db, stored()); await copyFile(source, path); await copyFile(`${source}-wal`, `${path}-wal`); } finally { db.close(); }
    expect((await details()).reading.state).toBe("unknown");
    expect((await readdir(data)).sort()).toEqual(["state.db", "state.db-wal"]);
  });
  it("reads only this session's row", async () => {
    seed(); write(stored({ goal: "Foreign fixture" }), "00000000-0000-4000-8000-000000000002");
    expect((await details()).objective).toBe("Original fixture");
  });
  it("rejects a linked database or companion file", async () => {
    const real = join(home, "real.db"), db = create("DELETE", real); put(db, stored()); db.close();
    await symlink(real, path);
    expect((await details()).reading.state).toBe("unknown");
    await rm(path); await copyFile(real, path); await symlink(real, `${path}-wal`);
    expect((await details()).reading.state).toBe("unknown");
  });
  it.each([["malformed", "{"], ["oversized", JSON.stringify(stored({ padding: "x".repeat(256 * 1024) }))]])("reports a %s value as unknown", async (_name, value) => {
    seed(value);
    expect((await details()).reading).toMatchObject({ state: "unknown", evidence: true, nativeContinuation: false });
  });
  it("reports a damaged, locked, or non-text database as unknown", async () => {
    await writeFile(path, "not a database".repeat(100));
    expect((await details()).reading.state).toBe("unknown");
    await rm(path); const db = create("DELETE");
    db.prepare("INSERT INTO state_meta VALUES (?, ?)").run(`goal:${session}`, 5n);
    db.exec("CREATE TABLE padding(value TEXT)");
    db.exec("BEGIN EXCLUSIVE; INSERT INTO padding VALUES ('held')");
    try { expect((await details()).reading.state).toBe("unknown"); } finally { db.exec("ROLLBACK"); db.close(); }
    expect((await details()).reading.state).toBe("unknown");
  });
  it("uses the configured provider home", async () => {
    const other = join(home, "configured"); await mkdir(other);
    const db = create("WAL", join(other, "state.db")); put(db, stored({ goal: "Configured fixture" })); db.close();
    await writeFile(join(home, "config.json"), JSON.stringify({ agents: { providers: { "hermes-fixture": { extends: "hermes", env: { HERMES_HOME: other } } } } }));
    expect((await reader.details({ ...agent, provider: "hermes-fixture" }))!.objective).toBe("Configured fixture");
    expect((await details()).reading.state).toBe("cleared");
  });
  it("reads a value up to the byte limit and nothing larger", async () => {
    // Two-byte characters: the limit counts stored bytes, not characters.
    const sized = (bytes: number) => { const spare = bytes - Buffer.byteLength(JSON.stringify(stored({ padding: "" }))); return JSON.stringify(stored({ padding: "\u00e9".repeat(spare >> 1) + "x".repeat(spare % 2) })); };
    expect(Buffer.byteLength(sized(262_144))).toBe(262_144);
    seed(sized(262_144));
    expect((await details()).reading.state).toBe("active");
    write(sized(262_145));
    expect((await details()).reading).toMatchObject({ state: "unknown", nativeContinuation: false });
  });
  it("keeps a pause ticket valid while turns advance", async () => {
    seed(); const before = await details();
    write(stored({ turns_used: 7 }));
    const send = vi.fn(async () => write(stored({ status: "paused", paused_reason: "user-paused", turns_used: 7 })));
    expect(await reader.control(agent, before.revision, "pause", () => {}, send)).toMatchObject({ state: "paused" });
    expect(send).toHaveBeenCalledOnce();
  });

  const check = () => {};
  it.each([["pause", "active", "paused"], ["resume", "paused", "active"], ["clear", "active", "cleared"], ["clear", "paused", "cleared"]] as const)("confirms %s from %s", async (action, from, to) => {
    seed(stored({ status: from }));
    const before = await details(), send = vi.fn(async () => write(stored({ status: to })));
    expect(await reader.control(agent, before.revision, action, check, send)).toMatchObject({ state: to, source: "hermes" });
    expect(send).toHaveBeenCalledOnce();
  });
  it("sends no control for a changed goal or the wrong state", async () => {
    seed(); const before = await details(), send = vi.fn(async () => {});
    await expect(reader.control(agent, "stale", "pause", check, send)).rejects.toThrow(/changed/);
    await expect(reader.control(agent, before.revision, "resume", check, send)).rejects.toThrow(/changed/);
    expect(send).not.toHaveBeenCalled();
  });
  it("reports an unconfirmed control without retrying", async () => {
    seed(); const before = await details(), send = vi.fn(async () => {});
    await expect(reader.control(agent, before.revision, "pause", check, send)).rejects.toThrow(/not confirmed/);
    expect(send).toHaveBeenCalledOnce();
  }, 15_000);
  it("replaces a goal with one command and confirms the stored text", async () => {
    seed(); const before = await details();
    const send = vi.fn(async (_command: string) => write(stored({ goal: "pause the new fixture", turns_used: 0, created_at: 5 })));
    expect(await reader.edit(agent, before.revision, " pause the\nnew fixture ", check, send)).toMatchObject({ state: "active", source: "hermes" });
    expect(send).toHaveBeenCalledExactlyOnceWith("/goal -- pause the new fixture");
  });
  it("sends nothing for an unchanged, invalid, stale, or finished goal", async () => {
    seed(); const before = await details(), send = vi.fn(async () => {});
    expect(await reader.edit(agent, before.revision, "Original fixture", check, send)).toMatchObject({ state: "active" });
    await expect(reader.edit(agent, before.revision, "clear", check, send)).rejects.toThrow(/control command/);
    await expect(reader.edit(agent, "stale", "Edited fixture", check, send)).rejects.toThrow(/changed/);
    write(stored({ status: "done" }));
    await expect(reader.edit(agent, (await details()).revision, "Edited fixture", check, send)).rejects.toThrow(/changed/);
    expect(send).not.toHaveBeenCalled();
  });
});
