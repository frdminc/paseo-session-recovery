import { describe, expect, it } from "vitest";
import { readClaudeSchedules } from "./claude-schedules";
import { readClaudeGoal } from "./claude-goals";

const stamp = "2026-10-30T00:00:00.000Z";
const job = { id: "timer", cron: "*/5 * * * *", recurring: true, prompt: "private prompt" };
const carry = (patch = {}) => ({ type: "attachment", timestamp: stamp,
  attachment: { type: "session_cron_carry", tasks: [job], ...patch } });
const call = (name: string, input = {}, id = "call") => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (toolUseResult: unknown, id = "call", error = false) => ({ type: "user", timestamp: stamp, toolUseResult,
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "untrusted text" }] } });
const read = (...events: Record<string, unknown>[]) => readClaudeSchedules(events.reverse());

describe("Claude 예약 기록", () => {
  it("carry의 예약과 wakeup을 읽고 본문을 내보내지 않는다", () => {
    const report = read(carry({ otherArmed: [{ ...job, id: "other" }], wakeup: { scheduledFor: 1793319000000, prompt: "private wakeup" } }));
    expect(report).toMatchObject({ reportedAt: stamp, complete: false });
    expect(report?.jobs.map(j => j.kind)).toEqual(["cron", "cron", "wakeup"]);
    expect(JSON.stringify(report)).not.toContain("private");
  });
  it("구조화된 생성, 목록, 삭제 결과만 순서대로 적용한다", () => {
    const created = [call("CronCreate", { cron: job.cron, prompt: "private" }), result({ id: job.id, recurring: true })];
    expect(read(...created)?.jobs).toEqual([{ id: job.id, kind: "cron", schedule: job.cron, recurring: true, nextRunAt: null }]);
    expect(read(...created, call("CronDelete", { id: job.id }), result({ id: job.id }))?.jobs).toEqual([]);
    expect(read(...created, call("CronList"), result({ jobs: [{ ...job, id: "listed" }] }))?.jobs.map(j => j.id)).toEqual(["listed"]);
  });
  it("목록은 wakeup을 지우지 않고 실제 발화 기록은 one-shot만 제거한다", () => {
    const wakeup = [call("ScheduleWakeup"), result({ scheduledFor: 1793319000000 })];
    const report = read(...wakeup, call("CronList"), result({ jobs: [job, { ...job, id: "once", recurring: false }] }),
      { type: "system", subtype: "scheduled_task_fire", taskKind: "cron", taskId: "once" },
      { type: "system", subtype: "scheduled_task_fire", taskKind: "cron", taskId: job.id });
    expect(report?.jobs.map(j => j.id)).toEqual(["pending-wakeup", job.id]);
    expect(read(...wakeup, { type: "system", subtype: "scheduled_task_fire", taskKind: "loop" })?.jobs).toEqual([]);
  });
  it("carry의 ended를 반영하고 이전 예약을 교체한다", () => {
    expect(read(carry(), carry({ tasks: [{ ...job, id: "new" }], ended: ["new"] }))?.jobs).toEqual([]);
  });
  it("일반 loop 문구, 인용 JSON, shell 결과는 예약으로 추정하지 않는다", () => {
    expect(read({ type: "user", message: { content: "/loop 5m work" } },
      call("Bash"), result({ jobs: [job] }), { type: "assistant", message: { content: JSON.stringify(carry()) } })).toBeNull();
  });
  it("실패하거나 연결되지 않은 결과는 적용하지 않는다", () => {
    expect(read(call("CronCreate", { cron: job.cron }), result({ id: job.id }, "call", true))).toBeNull();
    expect(read(call("CronCreate", { cron: job.cron }), result({ id: job.id }, "other"))).toBeNull();
  });
  it("모호하거나 비정상이고 크기가 큰 결과를 숨긴다", () => {
    const ambiguous = result({ id: job.id }); ambiguous.message.content.push({ ...ambiguous.message.content[0], tool_use_id: "another" });
    for (const entries of [
      [carry(), call("CronCreate", { cron: job.cron }), ambiguous],
      [carry(), call("CronList"), result({ jobs: Array.from({ length: 51 }, () => job) })],
      [carry({ tasks: [{ ...job, cron: "x".repeat(129) }] })],
      [call("ScheduleWakeup"), result({ scheduledFor: 1e20 })],
      [call("ScheduleWakeup", { stop: true }), result({ stopped: true })],
      [call("CronDelete", { id: "wrong" }), result({ id: job.id })],
    ]) expect(read(...entries)).toBeNull();
  });
  it("현재 parent chain만 읽고 완료 Goal과 별도로 예약을 유지한다", () => {
    const wrap = (e: Record<string, unknown>, uuid: string, parentUuid: string | null) => ({ ...e, uuid, parentUuid, sessionId: "native" });
    const entries = [wrap(carry(), "schedule", null), wrap(carry({ tasks: [{ ...job, id: "abandoned" }] }), "abandoned", "schedule"),
      wrap({ type: "attachment", attachment: { type: "goal_status", condition: "Done", met: true, sentinel: false } }, "goal", "schedule"),
      { ...wrap(carry({ tasks: [{ ...job, id: "child" }] }), "child", "goal"), isSidechain: true }];
    const text = entries.map(e => JSON.stringify(e) + "\n").join("");
    const withSchedules = readClaudeGoal(text, "native", true, true);
    expect(withSchedules.reading.state).toBe("complete");
    expect(withSchedules.schedules?.jobs.map(j => j.id)).toEqual([job.id]);
    const { schedules, ...goalOnly } = withSchedules;
    expect(goalOnly).toEqual(readClaudeGoal(text, "native"));
  });
  it("予約解析失敗や目標より古い循環で既存Goalを壊さない", () => {
    const goal = { type: "attachment", uuid: "goal", parentUuid: "old", sessionId: "native",
      attachment: { type: "goal_status", condition: "Keep working", met: false } };
    for (const old of [{ ...carry({ tasks: "bad" }), uuid: "old", parentUuid: null, sessionId: "native" },
      { type: "user", uuid: "old", parentUuid: "old", sessionId: "native" }]) {
      const text = [old, goal].map(e => JSON.stringify(e) + "\n").join("");
      const report = readClaudeGoal(text, "native", true, true);
      expect(report.objective).toBe("Keep working"); expect(report.schedules).toBeNull();
    }
  });
});
