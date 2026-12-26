import type { ScheduleSnapshot } from "../shared/schedules";

type Entry = Record<string, unknown>;
type Job = ScheduleSnapshot["jobs"][number];
function object(value: unknown): Entry | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : null; }
function identifier(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256; }
function time(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : null; }
function cron(value: unknown): Job | null {
  const job = object(value);
  if (!job || !identifier(job.id) || typeof job.cron !== "string" || !job.cron.trim() || job.cron.length > 128 ||
      job.agentId !== undefined || job.recurring !== undefined && typeof job.recurring !== "boolean") return null;
  return { id: job.id, kind: "cron", schedule: job.cron, recurring: typeof job.recurring === "boolean" ? job.recurring : null,
    nextRunAt: time(job.scheduledFor) };
}

// Entries are already verified to be on this native session's current branch.
// Only native structured results/carry attachments count. Prompts and ordinary
// output never imply a live loop; no prompt text is retained or sent to the UI.
export function readClaudeSchedules(branch: readonly Entry[]): ScheduleSnapshot | null {
  const jobs = new Map<string, Job>();
  const calls = new Map<string, { name: string; input: Entry }>();
  let reported = false, complete = false, reportedAt: string | null = null;
  const stamp = (entry: Entry) => {
    reported = true;
    reportedAt = typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : null;
  };
  for (const entry of [...branch].reverse()) {
    if (entry.type === "attachment") {
      const note = object(entry.attachment);
      if (note?.type !== "session_cron_carry") continue;
      if (!Array.isArray(note.tasks) || note.tasks.length > 50 || note.otherArmed !== undefined && !Array.isArray(note.otherArmed)) return null;
      const values = [...note.tasks, ...(note.otherArmed as unknown[] | undefined ?? [])];
      if (values.length > 50) return null;
      const parsed = values.map(cron); if (parsed.some(job => !job)) return null;
      jobs.clear(); for (const job of parsed) jobs.set(job!.id, job!);
      if (note.wakeup !== undefined) {
        const wakeup = object(note.wakeup), nextRunAt = time(wakeup?.scheduledFor);
        if (!nextRunAt) return null;
        jobs.set("pending-wakeup", { id: "pending-wakeup", kind: "wakeup", schedule: null, recurring: null, nextRunAt });
      }
      if (Array.isArray(note.ended)) for (const id of note.ended) if (typeof id === "string") jobs.delete(id);
      // Carry notes may cover only the tasks handed off on this branch.
      complete = false; stamp(entry);
    } else if (entry.type === "assistant") {
      const content = object(entry.message)?.content;
      if (!Array.isArray(content)) continue;
      for (const value of content) {
        const call = object(value);
        if (call?.type !== "tool_use" || !identifier(call.id) || !["CronCreate", "CronList", "CronDelete", "ScheduleWakeup"].includes(String(call.name))) continue;
        if (calls.size >= 100) calls.delete(calls.keys().next().value!);
        calls.set(call.id, { name: call.name as string, input: object(call.input) ?? {} });
      }
    } else if (entry.type === "user") {
      const content = object(entry.message)?.content;
      if (!Array.isArray(content)) continue;
      const results = content.flatMap(value => { const item = object(value); return item?.type === "tool_result" ? [item] : []; });
      for (const item of results) {
        if (!identifier(item.tool_use_id)) continue;
        const call = calls.get(item.tool_use_id); if (!call) continue;
        calls.delete(item.tool_use_id);
        if (item.is_error === true) continue;
        // Claude's structured toolUseResult belongs to a single native result.
        // Multiple results in one message are ambiguous and are never paired.
        if (results.length !== 1) return null;
        const result = object(entry.toolUseResult); if (!result) return null;
        if (call.name === "CronList") {
          if (!Array.isArray(result.jobs) || result.jobs.length > 50) return null;
          const values = result.jobs.map(cron); if (values.some(job => !job)) return null;
          // CronList does not cover a ScheduleWakeup timer.
          for (const [id, job] of jobs) if (job.kind === "cron") jobs.delete(id);
          for (const job of values) jobs.set(job!.id, job!);
          complete = false; stamp(entry);
        } else if (call.name === "CronCreate") {
          if (!identifier(result.id)) return null;
          const job = cron({ ...call.input, id: result.id, recurring: result.recurring ?? call.input.recurring });
          if (!job) return null;
          jobs.set(job.id, job); stamp(entry);
        } else if (call.name === "CronDelete") {
          if (!identifier(call.input.id) || result.id !== call.input.id) return null;
          jobs.delete(call.input.id); stamp(entry);
        } else {
          const nextRunAt = time(result.scheduledFor);
          if (!nextRunAt) return null;
          jobs.set("pending-wakeup", { id: "pending-wakeup", kind: "wakeup", schedule: null, recurring: null, nextRunAt }); stamp(entry);
        }
      }
    } else if (entry.type === "system" && entry.subtype === "scheduled_task_fire") {
      if (entry.taskKind === "loop") jobs.delete("pending-wakeup");
      else if (typeof entry.taskId === "string" && jobs.get(entry.taskId)?.recurring === false) jobs.delete(entry.taskId);
      if (reported) stamp(entry);
    }
    if (jobs.size > 50) return null;
  }
  return reported ? { reportedAt, complete, jobs: [...jobs.values()] } : null;
}
