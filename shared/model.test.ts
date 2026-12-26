import { describe, expect, it } from "vitest";
import { isTransient, normalizeProviderErrorCode } from "./model";

describe("normalizeProviderErrorCode", () => {
  it("keeps usage and pool exhaustion out of automatic recovery", () => {
    expect(normalizeProviderErrorCode("codex", { message: "You've hit your usage limit." })).toBe("usage_limit");
    expect(normalizeProviderErrorCode("codex", { message: "No available accounts" })).toBe("usage_limit");
    expect(normalizeProviderErrorCode("codex", { code: "insufficient_quota", message: "x" })).toBe("usage_limit");
  });

  it("does not retry an unreachable gateway", () => {
    const a = normalizeProviderErrorCode("codex", { message: "stream disconnected before completion: Connection refused (os error 61)" });
    const b = normalizeProviderErrorCode("codex", { code: "ECONNREFUSED", message: "connect failed" });
    expect(a).toBe("backend_unreachable");
    expect(b).toBe("backend_unreachable");
    expect(isTransient(a)).toBe(false);
    expect(isTransient(b)).toBe(false);
  });

  it("still treats brief service errors as transient", () => {
    expect(isTransient(normalizeProviderErrorCode("codex", { code: "503", message: "unavailable" }))).toBe(true);
    expect(isTransient(normalizeProviderErrorCode("codex", { code: "ECONNRESET", message: "reset" }))).toBe(true);
  });
});
