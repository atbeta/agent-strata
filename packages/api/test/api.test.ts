import { describe, expect, test } from "bun:test";
import {
  DevStopResult,
  evaluateOpencodeVersion,
  OPENCODE_VERIFIED_BASELINES,
  PermissionResponse,
  QuestionResponse,
} from "../src/index";

describe("HTTP prompt contracts", () => {
  test("permission responses require a known decision and scope", () => {
    expect(PermissionResponse.safeParse({ decision: "allow", scope: "always" }).success).toBe(true);
    expect(PermissionResponse.safeParse({}).success).toBe(false);
    expect(PermissionResponse.safeParse({ decision: "yes" }).success).toBe(false);
    expect(PermissionResponse.safeParse({ decision: "allow", scope: "forever" }).success).toBe(false);
    expect(PermissionResponse.safeParse({ decision: "deny", extra: true }).success).toBe(false);
  });

  test("question responses require a known decision and string matrix answers", () => {
    expect(QuestionResponse.safeParse({ decision: "reply", answers: [["A"]] }).success).toBe(true);
    expect(QuestionResponse.safeParse({ decision: "reject" }).success).toBe(true);
    expect(QuestionResponse.safeParse({ decision: "allow" }).success).toBe(false);
    expect(QuestionResponse.safeParse({ decision: "reply", answers: [[1]] }).success).toBe(false);
  });

  test("dev stop responses match the service body, including ok", () => {
    // The route returns the process answer plus ok. A schema that rejects ok
    // parses in tests that mock the answer without it, and throws in the UI
    // after a stop that actually worked.
    expect(DevStopResult.parse({ stopped: true, clean: true, residual: [], ok: true })).toEqual({
      stopped: true,
      clean: true,
      residual: [],
      ok: true,
    });
    expect(DevStopResult.safeParse({ ok: true, clean: true, residual: [] }).success).toBe(false);
    expect(DevStopResult.safeParse({ stopped: true, clean: true, residual: [], extra: true }).success).toBe(false);
  });
});

describe("OpenCode version compatibility matrix", () => {
  test("accepts verified v1 and v2 baselines including enterprise patch suffixes", () => {
    expect(evaluateOpencodeVersion("1.18.29", "v1")).toEqual({
      status: "verified",
      version: "1.18.29",
      apiVersion: "v1",
      baseline: OPENCODE_VERIFIED_BASELINES.v1,
    });
    expect(evaluateOpencodeVersion("1.18.29-h3", "v1")?.status).toBe("verified");
    expect(evaluateOpencodeVersion("v1.19.6", "v1")?.status).toBe("verified");
    expect(evaluateOpencodeVersion("2.4.0", "v2")?.status).toBe("verified");
    expect(evaluateOpencodeVersion("opencode 2.4.3", "v2")?.status).toBe("verified");
  });

  test("marks older builds and baseline pre-releases as outdated", () => {
    expect(evaluateOpencodeVersion("1.18.28", "v1")).toEqual({
      status: "outdated",
      version: "1.18.28",
      apiVersion: "v1",
      baseline: "1.18.29",
    });
    expect(evaluateOpencodeVersion("0.9.5", "v1")?.status).toBe("outdated");
    expect(evaluateOpencodeVersion("2.3.9", "v2")?.status).toBe("outdated");
    expect(evaluateOpencodeVersion("2.4.0-rc.1", "v2")?.status).toBe("outdated");
    expect(evaluateOpencodeVersion("1.18.29-beta.1", "v1")?.status).toBe("outdated");
    expect(evaluateOpencodeVersion("1.18.29-preview.1", "v1")?.status).toBe("outdated");
  });

  test("distinguishes newer pre-releases, major mismatches, future majors and unreadable inputs", () => {
    expect(evaluateOpencodeVersion("2.5.0-beta.1", "v2")?.status).toBe("prerelease");
    expect(evaluateOpencodeVersion("2.5.0-preview.1", "v2")?.status).toBe("prerelease");
    expect(evaluateOpencodeVersion("1.20.0-canary.4", "v1")?.status).toBe("prerelease");
    expect(evaluateOpencodeVersion("1.20.0-snapshot.2", "v1")?.status).toBe("prerelease");
    expect(evaluateOpencodeVersion("2.4.3", "v1")?.status).toBe("major_mismatch");
    expect(evaluateOpencodeVersion("1.19.3", "v2")?.status).toBe("major_mismatch");
    expect(evaluateOpencodeVersion("3.0.0", "v2")?.status).toBe("unverified_major");
    expect(evaluateOpencodeVersion("custom-dev-build", "v1")?.status).toBe("unparsed");
    expect(evaluateOpencodeVersion(undefined, "v1")).toBeUndefined();
    expect(evaluateOpencodeVersion("   ", "v1")).toBeUndefined();
  });
});
