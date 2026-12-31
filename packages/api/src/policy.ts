import { z } from "zod";

export const DevStopResult = z
  .object({
    stopped: z.boolean(),
    clean: z.boolean(),
    residual: z.array(z.number()),
    port: z.number().optional(),
    port_free: z.boolean().optional(),
    /**
     * The HTTP stop route adds this. The process table's own answer does not.
     * Optional so that answer still types as this schema; present whenever the
     * body came off the wire.
     */
    ok: z.boolean().optional(),
  })
  .strict();
export type DevStopResult = z.infer<typeof DevStopResult>;

export interface PolicyCondition {
  matches?: string;
  equals?: string | number | boolean;
  glob?: string;
}

export interface PolicyRule {
  id: string;
  effect: "allow" | "deny" | "ask";
  tool: string;
  when?: Record<string, PolicyCondition>;
  reason?: string;
}

export interface Policy {
  version: 1;
  default: "ask" | "allow" | "deny";
  rules: PolicyRule[];
}

export interface PolicyResponse {
  policy: Policy | null;
  file: string | null;
}

export interface PolicyDecision {
  decision: "allow" | "deny" | "ask";
  rule_id?: string;
  reason?: string;
}
