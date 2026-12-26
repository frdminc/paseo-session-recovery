import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Pressable, ScrollView, Text, View } from "react-native";
import { readGoalRpc } from "../shared/goal-editor";

export function SchedulesContent({ agentId, host, theme }: PluginHostProps & { agentId: string }) {
  const read = useRpc(readGoalRpc);
  const result = useQuery({ queryKey: ["claude-schedules", host.id, agentId], queryFn: () => read({ id: agentId }),
    gcTime: 0, staleTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const snapshot = result.isError ? null : result.data?.schedules, colors = theme.colors;
  const text = { color: colors.foreground, fontSize: 13 }, muted = { color: colors.foregroundMuted, fontSize: 12 };
  return <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: 12, padding: 4 }}>
    <Text style={{ ...text, fontWeight: "600" }}>Loop & reminders</Text>
    {result.isPending && <Text style={muted}>Loading…</Text>}
    {result.isError && <Text style={muted}>Unavailable. Reload.</Text>}
    {!result.isPending && !result.isError && !snapshot && <Text style={muted}>No schedule report available.</Text>}
    {snapshot && <>
      <Text style={muted}>Last reported by Claude. Live status and playback controls are unavailable.</Text>
      {snapshot.reportedAt && <Text style={muted}>{new Date(snapshot.reportedAt).toLocaleString()}</Text>}
      {!snapshot.complete && <Text style={muted}>This report may omit other schedules.</Text>}
      {!snapshot.jobs.length && <Text style={muted}>No schedules in this report.</Text>}
      {snapshot.jobs.map(job => <View key={job.id} style={{ gap: 4, paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
        <Text style={text}>{job.kind === "wakeup" ? "Self-paced loop" : job.recurring === true ? "Recurring schedule" : job.recurring === false ? "One-time reminder" : "Schedule"}</Text>
        {job.schedule && <Text style={muted}>{job.schedule} · Claude host time</Text>}
        {job.nextRunAt && <Text style={muted}>Reported next run: {new Date(job.nextRunAt).toLocaleString()}</Text>}
      </View>)}
    </>}
    <Pressable accessibilityRole="button" accessibilityLabel="Reload schedules" disabled={result.isFetching} onPress={() => { void result.refetch(); }}
      style={{ backgroundColor: colors.surface2, padding: 10, borderRadius: 8, opacity: result.isFetching ? 0.5 : 1 }}>
      <Text style={text}>Reload</Text>
    </Pressable>
  </ScrollView>;
}
