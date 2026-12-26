import { z } from "zod";

// These are observations, never evidence that a scheduler is currently alive.
export const scheduleSnapshotSchema = z.object({
  reportedAt: z.string().nullable(), complete: z.boolean(),
  jobs: z.array(z.object({
    id: z.string().max(256), kind: z.enum(["cron", "wakeup"]),
    schedule: z.string().max(128).nullable(), recurring: z.boolean().nullable(),
    nextRunAt: z.number().finite().positive().nullable(),
  })).max(50),
});
export type ScheduleSnapshot = z.infer<typeof scheduleSnapshotSchema>;
