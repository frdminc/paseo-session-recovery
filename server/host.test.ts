import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { localEndpoint, workerIdentity, nativeGoalCommand, openLocalHost, type RecoveryHost } from "./host";
import { PiGoals } from "./pi-goals";

describe("제공자의 네이티브 Goal 명령 식별", () => {
  const registrations = {
    codex: { name: "goal", kind: "command", description: "Set, pause, resume, or clear the agent's goal" },
    opencode: { name: "goal", kind: "command", description: "Set a session-scoped goal and auto-continue until complete." },
    claude: { name: "goal", kind: "skill", description: "Set a goal — keep working until the condition is met" },
  };
  it.each(["codex", "opencode", "claude"] as const)("%s의 실제 등록 정보와 일치해야 한다", (source) => {
    expect(nativeGoalCommand([registrations[source]], source)).toBe(true);
    expect(nativeGoalCommand([{ ...registrations[source], description: "Custom goal skill" }], source)).toBe(false);
    expect(nativeGoalCommand([{ ...registrations[source], kind: undefined }], source)).toBe(false);
    for (const other of ["codex", "opencode", "claude"] as const) if (other !== source) expect(nativeGoalCommand([registrations[other]], source)).toBe(false);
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
