import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { localEndpoint, workerIdentity, nativeGoalCommand, openLocalHost, usageReportExhausted, type RecoveryHost } from "./host";
import { PiGoals } from "./pi-goals";
import { AntigravityGoals } from "./antigravity-goals";
import { HermesGoals } from "./hermes-goals";
import { GOAL_PROMPT } from "../shared/contracts";

describe("제공자의 네이티브 Goal 명령 식별", () => {
  const registrations = {
    codex: { name: "goal", kind: "command", description: "Set, pause, resume, or clear the agent's goal" },
    opencode: { name: "goal", kind: "command", description: "Set a session-scoped goal and auto-continue until complete." },
    claude: { name: "goal", kind: "skill", description: "Set a goal — keep working until the condition is met" },
    antigravity: { name: "goal", kind: "command", description: "Run until the specified goal is completely finished." },
    hermes: { name: "goal", kind: "command", description: "Set, inspect, pause, resume, or clear a standing goal" },
  };
  it.each(["codex", "opencode", "claude", "antigravity", "hermes"] as const)("%s의 실제 등록 정보와 일치해야 한다", (source) => {
    expect(nativeGoalCommand([registrations[source]], source)).toBe(true);
    expect(nativeGoalCommand([{ ...registrations[source], description: "Custom goal skill" }], source)).toBe(false);
    expect(nativeGoalCommand([{ ...registrations[source], kind: undefined }], source)).toBe(false);
    for (const other of ["codex", "opencode", "claude", "antigravity", "hermes"] as const) if (other !== source) expect(nativeGoalCommand([registrations[other]], source)).toBe(false);
  });
});

describe("daemon identity", () => {
  it("distinguishes workers under a persistent supervisor", async () => {
    const lookup = vi.fn(async (pid: number) => ({ parent: 100, started: pid === 200 ? "Mon Oct 19 10:00:00 2026" : "Tue Oct 20 10:00:00 2026" }));
    expect(await workerIdentity(200, 100, lookup)).not.toBe(await workerIdentity(201, 100, lookup));
  });
  it("does not change identity when only a plugin child is replaced", async () => {
    const lookup = async (pid: number) => ({ parent: pid === 200 ? 100 : 200, started: `start-${pid}` });
    expect(await workerIdentity(301, 100, lookup)).toBe(await workerIdentity(302, 100, lookup));
  });
  it("does not confuse a reused PID with the old worker", async () => {
    expect(await workerIdentity(200, 100, async () => ({ parent: 100, started: "first" }))).not.toBe(await workerIdentity(200, 100, async () => ({ parent: 100, started: "second" })));
  });
  it("rejects a home owned by an unrelated process", async () => {
    await expect(workerIdentity(200, 999, async () => ({ parent: 1, started: "start" }))).rejects.toThrow(/another daemon/);
  });
  it.each(["localhost:6767", "127.0.0.1:6767", "[::1]:6767", "0.0.0.0:6767", "[::]:6767"])("allows loopback %s", (listen) => {
    expect(localEndpoint(listen).url).toMatch(/^ws:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):6767\/ws$/);
  });
  it.each(["example.com:6767", "user:password@127.0.0.1:6767", "127.0.0.1:6767/elsewhere", "127.0.0.1:6767?token=value", "unix://", "unix://relative"])("rejects nonlocal or modified target %s", (listen) => {
    expect(() => localEndpoint(listen)).toThrow();
  });
  it("supports a local Unix socket", () => { expect(localEndpoint("unix:///tmp/test-paseo.sock")).toEqual({ url: "ws://localhost/ws", socketPath: "/tmp/test-paseo.sock" }); });
});

describe("Pi goal commands", () => {
  let home: string, host: RecoveryHost | undefined;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "recovery-pi-host-test-"));
    await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z", serverId: "pi-test", listen: "127.0.0.1:6767" }));
    await writeFile(join(home, "local-credential"), "a".repeat(43));
    vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "getConnectionState").mockReturnValue({ status: "connected" });
    vi.spyOn(DaemonClient.prototype, "getLastServerInfoMessage").mockReturnValue({ serverId: "pi-test", version: "0.12.0", features: { backgroundWorkspaces: true, agentRequestReceipts: true } } as NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>);
    vi.spyOn(DaemonClient.prototype, "supportsBackgroundWorkspaces").mockReturnValue(true);
    vi.spyOn(DaemonClient.prototype, "fetchWorkspaces").mockResolvedValue({ requestId: "test", entries: [{ id: "space", archivingAt: null }], pageInfo: { hasMore: false, nextCursor: null } } as unknown as Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>);
  });
  afterEach(async () => { await host?.close(); host = undefined; vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

  const clear = "/goal clear", set = "/goal --tokens 2000 Edited fixture";
  const reading = { state: "active" as const, key: "edited", evidence: true, source: "pi" as const };
  function fixture() {
    const agent = { id: "fixture", title: "Fixture", provider: "pi", labels: {}, workspaceId: "space", persistence: { sessionId: "native-fixture" },
      status: "idle", activeTurn: null as null | { turnId: string }, pendingPermissions: [], archivedAt: null, lastUserMessageAt: "2026-11-29T00:00:00.000Z" };
    vi.spyOn(DaemonClient.prototype, "fetchAgent").mockImplementation(async () => ({ agent: structuredClone(agent), project: null }) as unknown as NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>);
    vi.spyOn(DaemonClient.prototype, "listCommands").mockResolvedValue({ agentId: "fixture", error: null, requestId: "fixture",
      commands: [{ name: "goal", kind: "command", description: "Set, view, pause, resume, clear, or configure a long-running goal", argumentHint: "" }] });
    vi.spyOn(PiGoals.prototype, "details").mockResolvedValue({ reading: { ...reading, key: "original" }, objective: "Original fixture", revision: "native", tokenBudget: 2000, tokensUsed: 0 });
    const dispatched = vi.fn(), between = { run: () => {} };
    vi.spyOn(PiGoals.prototype, "edit").mockImplementation(async (_agent, _revision, _objective, check, send) => {
      await send(clear, dispatched); check(); between.run(); await send(set, dispatched); return reading;
    });
    const busyAtSend: boolean[] = [], onClear = { run: () => {} };
    const send = vi.spyOn(DaemonClient.prototype, "sendAgentMessage").mockImplementation(async (_id, text) => {
      busyAtSend.push(agent.status !== "idle");
      // The daemon records each message before it answers.
      agent.lastUserMessageAt = text === clear ? "2026-11-29T00:00:01.000Z" : "2026-11-29T00:00:02.000Z";
      if (text === clear) onClear.run();
      return {} as unknown as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>;
    });
    const running = () => { agent.status = "running"; agent.activeTurn = { turnId: "turn" }; };
    const idle = () => { agent.status = "idle"; agent.activeTurn = null; };
    return { agent, send, dispatched, between, onClear, busyAtSend, running, idle };
  }
  const edit = async (submitted = vi.fn()) => host!.editGoal!("fixture", "native", "Edited fixture", (await host!.fetch("fixture"))!, () => {}, "owned-edit", submitted);

  it("waits for idle, then sends the replacement under its own receipt", async () => {
    const f = fixture(), submitted = vi.fn(); host = await openLocalHost(home, process.pid);
    f.onClear.run = () => { f.running(); setTimeout(f.idle, 400); };
    await expect(edit(submitted)).resolves.toMatchObject({ key: "edited" });
    expect(f.send.mock.calls).toEqual([
      ["fixture", clear, { messageId: "owned-edit", activeTurnBehavior: "steer" }],
      ["fixture", set, { messageId: "owned-edit-2", activeTurnBehavior: "steer" }],
    ]);
    expect(f.busyAtSend).toEqual([false, false]);
    expect(submitted).toHaveBeenCalledTimes(2); expect(f.dispatched).toHaveBeenCalledTimes(2);
  });
  it("refuses the replacement after another client's message", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    f.between.run = () => { f.agent.lastUserMessageAt = "2026-11-29T00:00:09.000Z"; };
    await expect(edit()).rejects.toThrow(/session changed/);
    expect(f.send).toHaveBeenCalledOnce(); expect(f.dispatched).toHaveBeenCalledOnce();
  });
  it("re-bases only the last message time", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    f.between.run = () => { f.agent.persistence.sessionId = "another-session"; };
    await expect(edit()).rejects.toThrow(/session changed/);
    expect(f.send).toHaveBeenCalledOnce();
  });
  it("refuses the replacement while another turn keeps running", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    f.between.run = f.running;
    await expect(edit()).rejects.toThrow(/session changed/);
    expect(f.send).toHaveBeenCalledOnce();
  }, 15_000);
  it("pauses during a turn but never resumes during one", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    vi.spyOn(PiGoals.prototype, "control").mockImplementation(async (_agent, _revision, _action, check, send) => { check(); await send(); return reading; });
    f.running(); const expected = (await host.fetch("fixture"))!, submitted = vi.fn();
    await expect(host.controlGoal!("fixture", "native", "resume", expected, () => {}, "owned-resume", submitted)).rejects.toThrow(/session changed/);
    expect(f.send).not.toHaveBeenCalled(); expect(submitted).not.toHaveBeenCalled();
    await expect(host.controlGoal!("fixture", "native", "pause", expected, () => {}, "owned-pause", submitted)).resolves.toMatchObject({ source: "pi" });
    expect(f.send).toHaveBeenCalledExactlyOnceWith("fixture", "/goal pause", { messageId: "owned-pause", activeTurnBehavior: "steer" });
  });
});

describe("Antigravity goal commands", () => {
  let home: string, host: RecoveryHost | undefined, receipts: boolean;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "recovery-agy-host-test-")); receipts = true;
    await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z", serverId: "agy-test", listen: "127.0.0.1:6767" }));
    await writeFile(join(home, "local-credential"), "a".repeat(43));
    vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "getConnectionState").mockReturnValue({ status: "connected" });
    vi.spyOn(DaemonClient.prototype, "getLastServerInfoMessage").mockImplementation(() => ({ serverId: "agy-test", version: "0.12.0", features: { backgroundWorkspaces: true, agentRequestReceipts: receipts } }) as NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>);
    vi.spyOn(DaemonClient.prototype, "supportsBackgroundWorkspaces").mockReturnValue(true);
    vi.spyOn(DaemonClient.prototype, "fetchWorkspaces").mockResolvedValue({ requestId: "test", entries: [{ id: "space", archivingAt: null }], pageInfo: { hasMore: false, nextCursor: null } } as unknown as Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>);
  });
  afterEach(async () => { await host?.close(); host = undefined; vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

  const reading = { state: "active" as const, key: "original", evidence: true, source: "antigravity" as const, nativeContinuation: true };
  function fixture() {
    const agent = { id: "fixture", title: "Fixture", provider: "antigravity", labels: {}, workspaceId: "space", persistence: { sessionId: "native-fixture" },
      status: "idle", activeTurn: null as null | { turnId: string }, pendingPermissions: [], archivedAt: null, lastUserMessageAt: "2026-11-29T00:00:00.000Z" };
    vi.spyOn(DaemonClient.prototype, "fetchAgent").mockImplementation(async () => ({ agent: structuredClone(agent), project: null }) as unknown as NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>);
    const commands = vi.spyOn(DaemonClient.prototype, "listCommands").mockResolvedValue({ agentId: "fixture", error: null, requestId: "fixture",
      commands: [{ name: "goal", kind: "command", description: "Run until the specified goal is completely finished.", argumentHint: "" }] });
    const details = vi.spyOn(AntigravityGoals.prototype, "details").mockResolvedValue({ reading, objective: "Original fixture", revision: "native", tokenBudget: null, tokensUsed: null, sessionControls: true });
    const running = () => { agent.status = "running"; agent.activeTurn = { turnId: "turn" }; };
    const idle = () => { agent.status = "idle"; agent.activeTurn = null; };
    const send = vi.spyOn(DaemonClient.prototype, "sendAgentMessage").mockImplementation(async () => { running(); return {} as unknown as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>; });
    const cancel = vi.spyOn(DaemonClient.prototype, "cancelAgent").mockImplementation(async () => { idle(); });
    return { agent, commands, details, send, cancel, running, idle };
  }
  const act = async (action: "pause" | "resume", submitted = vi.fn()) => host!.controlGoal!("fixture", "native", action, (await host!.fetch("fixture"))!, () => {}, `owned-${action}`, submitted);

  it("reads the native goal for state and details", async () => {
    fixture(); host = await openLocalHost(home, process.pid);
    expect(await host.goal!("fixture", { allowTimeline: false })).toEqual(reading);
    expect(await host.goalDetails!("fixture", { allowTimeline: false })).toMatchObject({ objective: "Original fixture", reading: { source: "antigravity" } });
    expect(await host.supportsGoalCommand!("fixture", "antigravity")).toBe(true);
  });
  it("pauses by stopping the turn and resumes with a message that is not a goal command", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    f.running(); await expect(act("pause")).resolves.toMatchObject({ source: "antigravity" });
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith("fixture"); expect(f.send).not.toHaveBeenCalled();
    await expect(act("resume")).resolves.toMatchObject({ source: "antigravity" });
    expect(f.send).toHaveBeenCalledExactlyOnceWith("fixture", GOAL_PROMPT, { messageId: "owned-resume", activeTurnBehavior: "steer" });
    expect(f.send.mock.calls[0][1]).not.toMatch(/\/goal/i);
  });
  it("needs durable receipts to resume", async () => {
    const f = fixture(); receipts = false; host = await openLocalHost(home, process.pid);
    await expect(act("resume")).rejects.toThrow(/receipts/); expect(f.send).not.toHaveBeenCalled();
  });
  it("sends no command when the goal has no session controls", async () => {
    const f = fixture(); f.details.mockResolvedValue({ reading: { ...reading, state: "unknown", key: null }, objective: null, revision: "", tokenBudget: null, tokensUsed: null });
    host = await openLocalHost(home, process.pid);
    await expect(act("resume")).rejects.toThrow(/native pause and resume/); expect(f.send).not.toHaveBeenCalled(); expect(f.cancel).not.toHaveBeenCalled();
  });
  const edit = async (submitted = vi.fn()) => host!.editGoal!("fixture", "native", " Edited fixture ", (await host!.fetch("fixture"))!, () => {}, "owned-edit", submitted);
  it("replaces an idle goal with one native command", async () => {
    const f = fixture(), submitted = vi.fn(); host = await openLocalHost(home, process.pid);
    vi.spyOn(AntigravityGoals.prototype, "edit").mockImplementation(async (_agent, _revision, _objective, check, send) => { check(); await send(); return { ...reading, key: "edited" }; });
    await expect(edit(submitted)).resolves.toMatchObject({ key: "edited" });
    expect(f.send).toHaveBeenCalledExactlyOnceWith("fixture", "/goal Edited fixture", { messageId: "owned-edit", activeTurnBehavior: "steer" });
    expect(submitted).toHaveBeenCalledOnce();
  });
  it("never replaces a goal during a turn or without the native command", async () => {
    const f = fixture(); host = await openLocalHost(home, process.pid);
    f.running(); await expect(edit()).rejects.toThrow(/session changed/);
    f.idle(); f.commands.mockResolvedValue({ agentId: "fixture", error: null, requestId: "fixture", commands: [{ name: "goal", kind: "command", description: "Custom goal", argumentHint: "" }] });
    await expect(edit()).rejects.toThrow(/commands are unavailable/); expect(f.send).not.toHaveBeenCalled();
  });
});

describe("Hermes goal commands", () => {
  let home: string, host: RecoveryHost | undefined, receipts: boolean;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "recovery-hermes-host-test-")); receipts = true;
    await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z", serverId: "hermes-test", listen: "127.0.0.1:6767" }));
    await writeFile(join(home, "local-credential"), "a".repeat(43));
    vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(DaemonClient.prototype, "getConnectionState").mockReturnValue({ status: "connected" });
    vi.spyOn(DaemonClient.prototype, "getLastServerInfoMessage").mockImplementation(() => ({ serverId: "hermes-test", version: "0.12.0", features: { backgroundWorkspaces: true, agentRequestReceipts: receipts } }) as NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>);
    vi.spyOn(DaemonClient.prototype, "supportsBackgroundWorkspaces").mockReturnValue(true);
    vi.spyOn(DaemonClient.prototype, "fetchWorkspaces").mockResolvedValue({ requestId: "test", entries: [{ id: "space", archivingAt: null }], pageInfo: { hasMore: false, nextCursor: null } } as unknown as Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>);
  });
  afterEach(async () => { await host?.close(); host = undefined; vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

  const reading = { state: "active" as const, key: "original", evidence: true, source: "hermes" as const, nativeContinuation: true };
  function fixture() {
    const agent = { id: "fixture", title: "Fixture", provider: "hermes", labels: {}, workspaceId: "space", persistence: { sessionId: "00000000-0000-4000-8000-000000000001" },
      status: "idle", activeTurn: null as null | { turnId: string }, pendingPermissions: [], archivedAt: null, lastUserMessageAt: "2026-11-29T00:00:00.000Z" };
    vi.spyOn(DaemonClient.prototype, "fetchAgent").mockImplementation(async () => ({ agent: structuredClone(agent), project: null }) as unknown as NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>);
    const commands = vi.spyOn(DaemonClient.prototype, "listCommands").mockResolvedValue({ agentId: "fixture", error: null, requestId: "fixture",
      commands: [{ name: "goal", kind: "command", description: "Set, inspect, pause, resume, or clear a standing goal", argumentHint: "" }] });
    const details = vi.spyOn(HermesGoals.prototype, "details").mockResolvedValue({ reading, objective: "Original fixture", revision: "native", tokenBudget: null, tokensUsed: null });
    const control = vi.spyOn(HermesGoals.prototype, "control").mockImplementation(async (_agent, _revision, _action, check, send) => { check(); await send(); return reading; });
    const running = () => { agent.status = "running"; agent.activeTurn = { turnId: "turn" }; };
    const idle = () => { agent.status = "idle"; agent.activeTurn = null; };
    const send = vi.spyOn(DaemonClient.prototype, "sendAgentMessage").mockImplementation(async () => ({}) as unknown as Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>);
    const cancel = vi.spyOn(DaemonClient.prototype, "cancelAgent").mockResolvedValue(undefined as never);
    return { agent, commands, details, control, send, cancel, running, idle };
  }
  const act = async (action: "pause" | "resume", submitted = vi.fn()) => host!.controlGoal!("fixture", "native", action, (await host!.fetch("fixture"))!, () => {}, `owned-${action}`, submitted);

  it("reads the native goal for state and details", async () => {
    fixture(); host = await openLocalHost(home, process.pid);
    expect(await host.goal!("fixture", { allowTimeline: false })).toEqual(reading);
    expect(await host.goalDetails!("fixture", { allowTimeline: false })).toMatchObject({ objective: "Original fixture", reading: { source: "hermes" } });
    expect(await host.supportsGoalCommand!("fixture", "hermes")).toBe(true);
  });
  it("pauses a running turn and resumes an idle session with native commands", async () => {
    const f = fixture(), submitted = vi.fn(); host = await openLocalHost(home, process.pid);
    f.running(); await act("pause", submitted);
    expect(f.send).toHaveBeenLastCalledWith("fixture", "/goal pause", { messageId: "owned-pause", activeTurnBehavior: "steer" });
    await expect(act("resume")).rejects.toThrow(/session changed/);
    f.idle(); await act("resume", submitted);
    expect(f.send).toHaveBeenLastCalledWith("fixture", "/goal resume", { messageId: "owned-resume", activeTurnBehavior: "steer" });
    expect(f.send).toHaveBeenCalledTimes(2); expect(submitted).toHaveBeenCalledTimes(2); expect(f.cancel).not.toHaveBeenCalled();
  });
  it("needs durable receipts and the advertised command", async () => {
    const f = fixture(); receipts = false; host = await openLocalHost(home, process.pid);
    await expect(act("resume")).rejects.toThrow(/receipts/);
    receipts = true; f.commands.mockResolvedValue({ agentId: "fixture", error: null, requestId: "fixture", commands: [{ name: "goal", kind: "command", description: "Custom goal", argumentHint: "" }] });
    await expect(act("resume")).rejects.toThrow(/commands are unavailable/); expect(f.send).not.toHaveBeenCalled();
  });
  it.each(["rejects", "errors", "omits the goal command"])("keeps an active goal Hermes's own when the command list %s", async (failure) => {
    const f = fixture(); f.details.mockRestore();
    const data = join(home, "hermes-data"); await mkdir(data);
    const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(join(data, "state.db"));
    try {
      db.exec("CREATE TABLE state_meta(key TEXT PRIMARY KEY, value TEXT)");
      db.prepare("INSERT INTO state_meta VALUES (?, ?)").run("goal:00000000-0000-4000-8000-000000000001", JSON.stringify({ goal: "Stored fixture", status: "active" }));
    } finally { db.close(); }
    await writeFile(join(home, "config.json"), JSON.stringify({ agents: { providers: { hermes: { env: { HERMES_HOME: data } } } } }));
    if (failure === "rejects") f.commands.mockRejectedValue(new Error("fixture failure"));
    else f.commands.mockResolvedValue({ agentId: "fixture", error: failure === "errors" ? "fixture failure" : null, requestId: "fixture", commands: [] });
    host = await openLocalHost(home, process.pid);
    expect(await host.goal!("fixture", { allowTimeline: false })).toMatchObject({ state: "active", source: "hermes", nativeContinuation: true });
    await expect(act("pause")).rejects.toThrow(/unavailable|fixture failure/); expect(f.send).not.toHaveBeenCalled();
  });
  const edit = async (submitted = vi.fn()) => host!.editGoal!("fixture", "native", "Edited fixture", (await host!.fetch("fixture"))!, () => {}, "owned-edit", submitted);
  it("replaces an idle goal with the adapter's command and never during a turn", async () => {
    const f = fixture(), submitted = vi.fn(); host = await openLocalHost(home, process.pid);
    vi.spyOn(HermesGoals.prototype, "edit").mockImplementation(async (_agent, _revision, _objective, check, send) => { check(); await send("/goal -- pause fixture"); return { ...reading, key: "edited" }; });
    await expect(edit(submitted)).resolves.toMatchObject({ key: "edited" });
    expect(f.send).toHaveBeenCalledExactlyOnceWith("fixture", "/goal -- pause fixture", { messageId: "owned-edit", activeTurnBehavior: "steer" });
    expect(submitted).toHaveBeenCalledOnce();
    f.running(); await expect(edit()).rejects.toThrow(/session changed/); expect(f.send).toHaveBeenCalledOnce();
  });
});

describe("계정 사용량 소진 판정", () => {
  const now = Date.parse("2026-12-06T14:30:00Z");
  const weekly = (window: { usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null }) => ({ id: "weekly", label: "Weekly", ...window });
  it.each([
    ["남은 양이 0이고 아직 초기화 전", { windows: [weekly({ usedPct: 100, remainingPct: 0, resetsAt: "2026-12-10T07:30:11Z" })], balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }] }, true],
    ["사용률만 100%이고 초기화 시각을 모름", { windows: [weekly({ usedPct: 100, resetsAt: null })] }, true],
    ["초기화 시각이 이미 지남", { windows: [weekly({ remainingPct: 0, resetsAt: "2026-12-06T14:00:00Z" })] }, false],
    ["크레딧이 남아 있음", { windows: [weekly({ remainingPct: 0, resetsAt: "2026-12-10T07:30:11Z" })], balances: [{ id: "credits", label: "Credits", remaining: 12, unit: "credits" }] }, false],
    ["남은 양이 있음", { windows: [weekly({ usedPct: 99.5, remainingPct: 0.5 })] }, false],
    ["사용량 정보가 없음", { windows: [weekly({ usedPct: null, remainingPct: null })] }, false],
  ])("%s", (_name, report, expected) => {
    expect(usageReportExhausted({ status: "available", ...report }, now)).toBe(expected);
  });
  it.each(["unavailable", "error"])("%s 보고는 소진으로 보지 않는다", (status) => {
    expect(usageReportExhausted({ status }, now)).toBe(false);
  });
});
