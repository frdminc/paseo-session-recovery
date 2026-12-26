import { describe, expect, it, vi } from "vitest";
import { installCodexGoalCapabilities } from "./codex-goal-capabilities";

function fixture() {
  let time = 0, enabled = false;
  const probe = vi.fn(async () => enabled);
  class Client {
    goalsEnabledPromise: Promise<boolean> | null = null;
    resolveGoalsEnabled() { return this.goalsEnabledPromise ??= probe(); }
  }
  const request = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => ({ config: { features: { goals: true } } }));
  class Session {
    goalsEnabled = false;
    connectionState = "connected";
    config = { cwd: "/fixture" };
    client: { request: typeof request } | null = { request };
    async listCommands() { return this.goalsEnabled ? ["goal"] : []; }
  }
  return { Client, Session, probe, request, enable: () => { enabled = true; }, advance: () => { time += 30_001; },
    install: () => installCodexGoalCapabilities(Client, Session, { now: () => time }) };
}

describe("Codex Goal 기능 감지 복구", () => {
  it("기존 실패 캐시는 즉시 재검사하고 이후 실패는 간격을 두고 재검사한다", async () => {
    const f = fixture(), client = new f.Client(); await client.resolveGoalsEnabled();
    const patch = f.install();
    try {
      expect(await client.resolveGoalsEnabled()).toBe(false); expect(f.probe).toHaveBeenCalledTimes(2);
      f.enable(); expect(await client.resolveGoalsEnabled()).toBe(false); expect(f.probe).toHaveBeenCalledTimes(2);
      f.advance(); expect(await client.resolveGoalsEnabled()).toBe(true); expect(f.probe).toHaveBeenCalledTimes(3);
      f.advance(); expect(await client.resolveGoalsEnabled()).toBe(true); expect(f.probe).toHaveBeenCalledTimes(3);
    } finally { patch.remove(); }
  });
  it("동시 재검사는 하나의 버전 검사 결과를 공유한다", async () => {
    const f = fixture(), client = new f.Client(); await client.resolveGoalsEnabled(); f.enable(); const patch = f.install();
    try { expect(await Promise.all([client.resolveGoalsEnabled(), client.resolveGoalsEnabled()])).toEqual([true, true]); expect(f.probe).toHaveBeenCalledTimes(2); }
    finally { patch.remove(); }
  });
  it("기존 소유 연결이 기능 활성화를 확인하면 명령 노출만 복구한다", async () => {
    const f = fixture(), session = new f.Session(), patch = f.install();
    try {
      expect(await session.listCommands()).toEqual(["goal"]);
      expect(f.request).toHaveBeenCalledExactlyOnceWith("config/read", { cwd: "/fixture" });
      await session.listCommands(); expect(f.request).toHaveBeenCalledOnce();
    } finally { patch.remove(); }
  });
  it.each([false, undefined, "true"])("네이티브 기능 %s는 활성화 증거로 쓰지 않는다", async value => {
    const f = fixture(), session = new f.Session(), patch = f.install();
    f.request.mockResolvedValue({ config: { features: { goals: value } } });
    try { expect(await session.listCommands()).toEqual([]); expect(session.goalsEnabled).toBe(false); expect(f.request).toHaveBeenCalledOnce(); }
    finally { patch.remove(); }
  });
  it("조회 실패를 재시도 간격 동안 공유하고 재접속한 연결은 별도로 확인한다", async () => {
    const f = fixture(), session = new f.Session(), patch = f.install(); f.request.mockRejectedValueOnce(new Error("조회 실패"));
    try {
      expect(await session.listCommands()).toEqual([]); expect(await session.listCommands()).toEqual([]); expect(f.request).toHaveBeenCalledOnce();
      session.client = { request: f.request }; expect(await session.listCommands()).toEqual(["goal"]); expect(f.request).toHaveBeenCalledTimes(2);
    } finally { patch.remove(); }
  });
  it("휴면 세션의 연결은 기능 확인을 위해 새로 열지 않는다", async () => {
    const f = fixture(), session = new f.Session(), patch = f.install(); session.client = null; session.connectionState = "disconnected";
    try { expect(await patch.refresh(session)).toBe(false); expect(f.request).not.toHaveBeenCalled(); }
    finally { patch.remove(); }
  });
  it("기능 확인 중 교체된 연결에 이전 응답을 적용하지 않는다", async () => {
    const f = fixture(), session = new f.Session(), patch = f.install(); let release!: (value: unknown) => void;
    f.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    try {
      const a = patch.refresh(session), b = patch.refresh(session); expect(a).toBe(b);
      session.client = { request: f.request }; release({ config: { features: { goals: true } } });
      expect(await a).toBe(false); expect(session.goalsEnabled).toBe(false);
    } finally { patch.remove(); }
  });
  it("중복 설치와 해제가 기존 메서드를 손상시키지 않는다", () => {
    const f = fixture(), original = f.Client.prototype.resolveGoalsEnabled, patch = f.install();
    expect(f.install()).toBe(patch); patch.remove(); expect(f.Client.prototype.resolveGoalsEnabled).toBe(original);
  });
});
