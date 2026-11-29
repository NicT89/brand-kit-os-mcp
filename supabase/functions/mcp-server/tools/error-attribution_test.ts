import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  actionableErrorPercent,
  attributeErrors,
  faultForCode,
  faultForLoggedError,
  resolveErrorCode,
} from "./error-attribution.ts";

/**
 * These pin the two things that matter: that a code lands in the bucket whose
 * owner can actually fix it, and that the health verdict cannot be moved by a
 * party other than us.
 *
 * The percentages are asserted against hand-counted inputs rather than derived
 * with the same arithmetic the implementation uses, so a change to that
 * arithmetic fails here instead of being restated.
 */

/** A logged row carrying only a code, as the pre-envelope tests assume. */
const rowOf = (error_code: string) => ({ error_code, error_message: null });

Deno.test("attributes each known code to the party that can fix it", () => {
  assertEquals(faultForCode("internal_error"), "server");
  assertEquals(faultForCode("db_error"), "server");

  assertEquals(faultForCode("ai_gateway_failed"), "dependency");
  assertEquals(faultForCode("timeout"), "dependency");

  assertEquals(faultForCode("validation_error"), "caller");
  assertEquals(faultForCode("access_denied"), "caller");
  assertEquals(faultForCode("not_found"), "caller");
  assertEquals(faultForCode("protocol_-32601"), "caller");
  assertEquals(faultForCode("protocol_-32602"), "caller");

  assertEquals(faultForCode("confirmation_required"), "account");
  assertEquals(faultForCode("quota_exceeded"), "account");
  assertEquals(faultForCode("rate_limited"), "account");
});

Deno.test("an unmapped or missing code is attributed to us, not excused", () => {
  // Deliberate: a failure mode nobody has classified yet must show up as our
  // problem. Defaulting the other way would let a new bug hide in `caller`.
  assertEquals(faultForCode("something_new_we_have_not_seen"), "server");
  assertEquals(faultForCode(null), "server");
  assertEquals(faultForCode(undefined), "server");
});

Deno.test("buckets carry counts, percent of all calls, and an action", () => {
  // 4 errors in 50 calls: 2 caller, 1 server, 1 account.
  const got = attributeErrors(
    ["protocol_-32601", "validation_error", "db_error", "quota_exceeded"].map(rowOf),
    50,
  );

  assertEquals(got.caller.count, 2);
  assertEquals(got.server.count, 1);
  assertEquals(got.account.count, 1);
  assertEquals(got.dependency.count, 0);

  // 2/50 = 4%, 1/50 = 2%.
  assertEquals(got.caller.percent, 4);
  assertEquals(got.server.percent, 2);
  assertEquals(got.account.percent, 2);
  assertEquals(got.dependency.percent, 0);

  assertEquals(got.caller.codes, { "protocol_-32601": 1, "validation_error": 1 });
  assertEquals(got.server.codes, { "db_error": 1 });

  // Every bucket says what to do, including the empty one, so a reader looking
  // at zero still learns what would land there.
  for (const bucket of Object.values(got)) {
    assertEquals(bucket.action.length > 0, true);
  }
});

Deno.test("codes within a bucket are ordered commonest first", () => {
  const got = attributeErrors(
    ["validation_error", "protocol_-32601", "protocol_-32601", "protocol_-32601"].map(rowOf),
    10,
  );
  assertEquals(Object.keys(got.caller.codes), ["protocol_-32601", "validation_error"]);
});

Deno.test("the real incident: caller noise cannot make the server look degraded", () => {
  // The 2026-10-13 shape, scaled to doctor's 50-row window: 12 of 50 calls
  // failed, every one of them a caller fault. The old rate read 24% against a
  // 25% threshold, one point from `degraded`.
  const codes = [
    ...Array(9).fill("protocol_-32601"),
    ...Array(3).fill("validation_error"),
  ];
  assertEquals(codes.length, 12);

  const raw = Math.round((100 * codes.length) / 50);
  assertEquals(raw, 24, "the old signal");
  assertEquals(actionableErrorPercent(codes.map(rowOf), 50), 0, "nothing here is ours to fix");

  // And the inverse: a real outage still trips it. 13 of 50 is 26%.
  const outage = Array(13).fill("db_error").map(rowOf);
  assertEquals(actionableErrorPercent(outage, 50), 26);
  assertEquals(actionableErrorPercent(outage, 50) >= 25, true);
});

Deno.test("dependency failures count toward the verdict; account and caller do not", () => {
  assertEquals(actionableErrorPercent(Array(13).fill("ai_gateway_failed").map(rowOf), 50), 26);
  assertEquals(actionableErrorPercent(Array(13).fill("timeout").map(rowOf), 50), 26);
  assertEquals(actionableErrorPercent(Array(40).fill("confirmation_required").map(rowOf), 50), 0);
  assertEquals(actionableErrorPercent(Array(40).fill("protocol_-32601").map(rowOf), 50), 0);
});

Deno.test("an empty window is 0, not a division by zero", () => {
  assertEquals(actionableErrorPercent([], 0), 0);
  const got = attributeErrors([], 0);
  assertEquals(got.server.percent, 0);
  assertEquals(got.server.count, 0);
});

/**
 * The envelope bug, caught in review on PR #452 before it shipped.
 *
 * `tool-rpc.ts` wraps every tool error as JSON-RPC `-32603`, so `error_code`
 * reads `protocol_-32603` whatever actually failed. The first version of this
 * module classified on that column, which put plain caller validation errors in
 * the `server` bucket. All 12 errors in the live `doctor` window were exactly
 * this shape, so that version recomputed the original 24% and changed nothing.
 */

/** Verbatim from mcp_request_logs, the commonest -32603 body in 30 days. */
const WRAPPED_VALIDATION_ERROR = JSON.stringify({
  error: {
    code: "validation_error",
    message: "brand_kit_id is required",
    recoverable: true,
    retryable: false,
    suggested_fix: "Call list_brand_kits first and pass the id from the response.",
  },
}, null, 2);

const WRAPPED_INTERNAL_ERROR = JSON.stringify({
  error: {
    code: "internal_error",
    message: "Tool 'get_brand_kit_completeness' failed",
  },
}, null, 2);

Deno.test("reads through the -32603 envelope to the real code", () => {
  assertEquals(
    resolveErrorCode({ error_code: "protocol_-32603", error_message: WRAPPED_VALIDATION_ERROR }),
    "validation_error",
  );
  assertEquals(
    resolveErrorCode({ error_code: "protocol_-32603", error_message: WRAPPED_INTERNAL_ERROR }),
    "internal_error",
  );
});

Deno.test("a wrapped caller error is the caller's, a wrapped server error is ours", () => {
  assertEquals(
    faultForLoggedError({ error_code: "protocol_-32603", error_message: WRAPPED_VALIDATION_ERROR }),
    "caller",
  );
  assertEquals(
    faultForLoggedError({ error_code: "protocol_-32603", error_message: WRAPPED_INTERNAL_ERROR }),
    "server",
  );
});

Deno.test("the live doctor window: 12 wrapped validation errors in 50 calls read as 0% ours", () => {
  // The exact window that prompted this work. Every row was protocol_-32603,
  // and every one was a client omitting a required argument.
  const window = Array(12).fill({
    error_code: "protocol_-32603",
    error_message: WRAPPED_VALIDATION_ERROR,
  });

  assertEquals(Math.round((100 * window.length) / 50), 24, "what doctor used to report");
  assertEquals(actionableErrorPercent(window, 50), 0, "none of it is ours");

  // And the breakdown names the real cause rather than the envelope.
  const got = attributeErrors(window, 50);
  assertEquals(got.caller.count, 12);
  assertEquals(got.server.count, 0);
  assertEquals(got.caller.codes, { "validation_error": 12 });
});

Deno.test("a wrapped server error still trips the verdict", () => {
  // The inverse: 13 of 50 real internal errors, all wearing the same envelope.
  const outage = Array(13).fill({
    error_code: "protocol_-32603",
    error_message: WRAPPED_INTERNAL_ERROR,
  });
  assertEquals(actionableErrorPercent(outage, 50), 26);
  assertEquals(attributeErrors(outage, 50).server.codes, { "internal_error": 13 });
});

Deno.test("a body that is not JSON, or carries no code, falls back to the logged code", () => {
  // -32601 logs a bare string, not JSON.
  assertEquals(
    resolveErrorCode({ error_code: "protocol_-32601", error_message: "Method not found: server/discover" }),
    "protocol_-32601",
  );
  assertEquals(
    faultForLoggedError({ error_code: "protocol_-32601", error_message: "Method not found: server/discover" }),
    "caller",
  );
  // Some batch tools echo their payload, which has no `error` key at all.
  assertEquals(
    resolveErrorCode({ error_code: "protocol_-32603", error_message: '{"session_id":"abc","brand_kit_id":"def"}' }),
    "protocol_-32603",
  );
  // An unmapped envelope with no inner code is still ours, as before.
  assertEquals(
    faultForLoggedError({ error_code: "protocol_-32603", error_message: '{"session_id":"abc"}' }),
    "server",
  );
});
