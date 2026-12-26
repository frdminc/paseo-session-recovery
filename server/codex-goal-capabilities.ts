// Paseo 0.15.3의 실패한 버전 검사 캐시와 실제 Codex 기능 상태를 동기화한다.
// 기존 연결의 설정만 읽으며 목표, 턴, 예산은 변경하지 않는다.
interface GoalClient {
  goalsEnabledPromise: Promise<boolean> | null;
  resolveGoalsEnabled(): Promise<boolean>;
}
interface GoalSession {
  goalsEnabled: boolean;
  connectionState: string;
  config: { cwd?: string | null };
  client: { request(method: string, params: unknown): Promise<unknown> } | null;
  listCommands(...args: unknown[]): Promise<unknown>;
}
interface Installation {
  refresh(session: GoalSession): Promise<boolean>;
  remove(): void;
}
const installed = Symbol.for("session-recovery.codex-goal-capabilities.v1");
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" ? v as Record<string, unknown> : {};

export function installCodexGoalCapabilities(Client: { prototype: GoalClient }, Session: { prototype: GoalSession },
  options: { now?: () => number; retryMs?: number } = {}): Installation {
  const target = Client.prototype as GoalClient & { [installed]?: Installation };
  if (target[installed]) return target[installed];
  const now = options.now ?? Date.now, retryMs = options.retryMs ?? 30_000;
  const failedAt = new WeakMap<GoalClient, number>();
  const checked = new WeakMap<GoalSession, { client: GoalSession["client"]; at: number }>();
  const pending = new WeakMap<GoalSession, Promise<boolean>>();
  const resolve = target.resolveGoalsEnabled, list = Session.prototype.listCommands;
  const retry = async function(this: GoalClient): Promise<boolean> {
    const previous = this.goalsEnabledPromise;
    if (previous && !await previous) {
      const failed = failedAt.get(this);
      if (failed !== undefined && now() - failed < retryMs) return false;
      // 같은 실패를 본 동시 호출이 새 검사를 지우지 않도록 결속한다.
      if (this.goalsEnabledPromise === previous) this.goalsEnabledPromise = null;
    }
    const enabled = await resolve.call(this);
    if (!enabled) failedAt.set(this, now());
    else failedAt.delete(this);
    return enabled;
  };
  const refresh = (session: GoalSession): Promise<boolean> => {
    if (session.goalsEnabled) return Promise.resolve(true);
    const client = session.client;
    if (!client || session.connectionState !== "connected") return Promise.resolve(false);
    const active = pending.get(session); if (active) return active;
    const recent = checked.get(session);
    if (recent?.client === client && now() - recent.at < retryMs) return Promise.resolve(false);
    const task = (async () => {
      checked.set(session, { client, at: now() });
      try {
        const response = await client.request("config/read", { cwd: session.config.cwd ?? null });
        // 응답을 기다리는 동안 연결이 교체되면 이전 연결의 판정을 적용하지 않는다.
        if (session.client !== client || session.connectionState !== "connected") return false;
        if (record(record(record(response).config).features).goals !== true) return false;
        session.goalsEnabled = true;
        return true;
      } catch { return false; }
    })();
    pending.set(session, task);
    void task.finally(() => { if (pending.get(session) === task) pending.delete(session); });
    return task;
  };
  const commands = async function(this: GoalSession, ...args: unknown[]): Promise<unknown> {
    await refresh(this);
    const result = await list.apply(this, args);
    // 원래 명령 조회가 연결을 연 경우에만 새 연결의 설정을 확인한다.
    if (!this.goalsEnabled && await refresh(this)) return list.apply(this, args);
    return result;
  };
  target.resolveGoalsEnabled = retry;
  Session.prototype.listCommands = commands;
  const installation: Installation = { refresh, remove() {
    if (target.resolveGoalsEnabled === retry) target.resolveGoalsEnabled = resolve;
    if (Session.prototype.listCommands === commands) Session.prototype.listCommands = list;
    delete target[installed];
  } };
  target[installed] = installation;
  return installation;
}
