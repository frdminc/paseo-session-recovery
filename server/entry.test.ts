import { expect, it, vi } from "vitest";
import contribute from "../index.server";

const { observe } = vi.hoisted(() => ({ observe: vi.fn() }));
vi.mock("./service", () => ({ RecoveryService: class {
  observe = observe;
  configure = vi.fn();
  invalidSettings = vi.fn();
  stop = vi.fn();
} }));

const capacityMessage = "Selected model is at capacity. Please try a different model.";
it.each([
  ["codex", undefined, capacityMessage, "server_overloaded"],
  ["codex", "server_overloaded", capacityMessage, "server_overloaded"],
  ["codex", "authentication_failed", capacityMessage, "authentication_failed"],
  ["codex", "", capacityMessage, ""],
  ["claude", undefined, capacityMessage, undefined],
  ["codex-profile", undefined, capacityMessage, undefined],
  ["codex", undefined, "The model is at capacity.", undefined],
  ["codex", undefined, `Quoted error: ${capacityMessage}`, undefined],
  ["codex", undefined, `${capacityMessage}\n`, undefined],
] as const)("normalizes only exact code-less Codex capacity failures (%s, %s, %s)", (provider, code, message, expectedCode) => expectForwardedCode(provider, code, message, expectedCode));
it.each([
  ["codex", undefined, "You’ve hit your usage limit. Try again at Dec 10th, 2026 6:06 PM."],
  ["codex", undefined, "You've hit your usage limit."],
  ["codex", "usage_limit_reached", capacityMessage],
  ["codex", "insufficient_quota", "You exceeded your current quota, please check your plan and billing details."],
  ["claude", undefined, "Claude AI usage limit reached|1733000000"],
  ["claude", undefined, "5-hour limit reached ∙ resets 3pm"],
  ["opencode", undefined, '{"name":"APIError","data":{"message":"This request requires more credits, or fewer max_tokens."}}'],
  ["omp", undefined, "402 Your account has no available balance. The API key is suspended for billing."],
] as const)("classifies usage and billing limits without forwarding provider text (%s, %s, %s)", (provider, code, message) => expectForwardedCode(provider, code, message, "usage_limit"));
it.each([
  ["codex", "unexpected status 502 Bad Gateway: Previous response owner account is unavailable; retry later."],
  ["codex", "Rate limit reached for requests. Please try again in 20s."],
  ["claude", "Failed to authenticate: this login reached its time limit and cannot be renewed."],
  ["omp", "Request aborted: process memory limit exceeded"],
] as const)("keeps other code-less failures unclassified (%s, %s)", (provider, message) => expectForwardedCode(provider, undefined, message, undefined));
async function expectForwardedCode(provider: string, code: string | undefined, message: string, expectedCode: string | undefined) {
  observe.mockClear();
  const callbacks = new Map<string, (event: unknown) => unknown>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: {} }), subscribe: () => () => {} }),
    on: (name: string, callback: (event: unknown) => unknown) => { callbacks.set(name, callback); },
    handle: vi.fn(),
  };
  const cleanup = contribute(server as unknown as Parameters<typeof contribute>[0]);
  const event = { agent: { id: "session", provider }, turnId: "turn-1", outcome: {
    kind: "failed", error: { code, message },
  } };
  await callbacks.get("agent.turn_ended")!(event);
  expect(observe).toHaveBeenCalledExactlyOnceWith({ kind: "end", ...event, outcome: { kind: "failed", error: { code: expectedCode } } });
  await cleanup();
}
