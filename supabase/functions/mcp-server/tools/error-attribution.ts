/**
 * Who caused a logged MCP error, and what to do about it.
 *
 * WHY THIS EXISTS
 *
 * `mcp_request_logs.request_status` is binary: `success` or `error`. `doctor`
 * divided one by the other and called the result a health signal. Over the 30
 * days to 2026-10-13 that read 1005 errors in 4527 calls (22%), and `doctor`
 * turns `degraded` at 25%, so the server was three points from reporting itself
 * broken.
 *
 * Almost none of it was server breakage. 874 of those 1005 were a client polling
 * `server/discover`, which this server did not implement until 2.18.0 (the
 * 2026-07-28 spec says servers MUST, so those were a spec gap, now closed, not
 * caller error); 80 more were a client calling a tool without a required
 * argument, which is the server behaving correctly. Meanwhile the one genuine
 * defect in the window (16 `get_brand_kit_completeness` crashes, fixed in
 * 2.0.3) was 1.6% of the total and invisible underneath the noise.
 *
 * An error rate that a third party can inflate is not a health signal. It is
 * worse than no signal, because a permanently alarming number trains the reader
 * to ignore it, and the one time it means something they will ignore that too.
 *
 * So errors are attributed to the party that can actually fix them, and only
 * the ones we can fix decide the health verdict.
 *
 * READ THE INNER CODE, NOT THE ENVELOPE
 *
 * `mcp_request_logs.error_code` is not the semantic code for most failures.
 * `index.ts` writes `protocol_${r.error.code}` for anything that came back as a
 * JSON-RPC error, and `tool-rpc.ts` wraps EVERY tool error as `-32603`
 * ("Internal error") whatever actually went wrong. So `protocol_-32603` is an
 * envelope, not a cause: the 80 `indexing___get_resource_state` failures in the
 * 30-day window were plain `validation_error` ("brand_kit_id is required")
 * wearing it.
 *
 * Classifying on the envelope got this exactly backwards on the first attempt.
 * All 12 errors in the live `doctor` window that prompted this work were
 * `protocol_-32603`, so mapping that code to `server` reproduced the original
 * 24% verbatim and fixed nothing. The real code is in the response body as
 * `.error.code`, so that is what gets classified when it is there.
 *
 * KEEPING THIS CURRENT: every bucket is keyed off the error-code vocabulary the
 * tool handlers already emit (`toolError({ code })`) plus the JSON-RPC protocol
 * codes. An unmapped code attributes to `server`, which is the safe direction:
 * a new failure mode shows up as our problem and gets looked at, rather than
 * being silently filed as someone else's.
 */

/** The party that can fix it. */
export type ErrorFault = "server" | "dependency" | "caller" | "account";

export interface AttributionBucket {
  count: number;
  percent: number;
  /** What the reader should do about this bucket. */
  action: string;
  /** Error codes seen in this bucket, commonest first. */
  codes: Record<string, number>;
}

/**
 * Error codes by fault. Codes come from `toolError({ code })` across the tool
 * handlers; `protocol_*` codes are synthesised in `index.ts` from the JSON-RPC
 * error code.
 */
const FAULT_BY_CODE: Record<string, ErrorFault> = {
  // The request was malformed, or asked for something it may not have. The
  // server answered correctly and there is nothing here to fix.
  "validation_error": "caller",
  "missing_field": "caller",
  "invalid_reference": "caller",
  "not_found": "caller",
  "access_denied": "caller",
  "scope_denied": "caller",
  "record_locked": "caller",
  "record_archived": "caller",
  "record_hidden": "caller",
  "file_too_large": "caller",
  // JSON-RPC: unparseable, malformed, unknown method, bad params.
  "protocol_-32700": "caller",
  "protocol_-32600": "caller",
  "protocol_-32601": "caller",
  "protocol_-32602": "caller",

  // The caller is allowed in principle but the account's state says no. A
  // person resolves this by approving, upgrading or topping up; it is not a
  // bug and not something the caller can fix by retrying.
  "confirmation_required": "account",
  "quota_exceeded": "account",
  "rate_limited": "account",

  // Something we depend on failed. Not our logic, not the caller's request.
  "ai_gateway_failed": "dependency",
  "timeout": "dependency",

  // Ours.
  "internal_error": "server",
  "db_error": "server",
};

const ACTIONS: Record<ErrorFault, string> = {
  server:
    "Our defect. Read the error_message on these rows in mcp_request_logs and fix the handler.",
  dependency:
    "An upstream service failed (AI gateway, website reader, or a call that timed out). Check the provider before changing code.",
  caller:
    "The client sent a malformed or unpermitted request and the server answered correctly. Nothing to fix here. A high count means a client is looping on a bad call; tell whoever owns it.",
  account:
    "Blocked by this account's own state: a write awaiting approval, a quota, or a credit balance. A person resolves it, not a code change.",
};

/** One failed row as `doctor` reads it out of `mcp_request_logs`. */
export interface LoggedError {
  error_code: string | null;
  error_message?: string | null;
}

/**
 * The semantic code for a failure: the `.error.code` from the response body
 * when there is one, otherwise the logged `error_code`.
 *
 * The body wins because `error_code` is frequently the JSON-RPC envelope
 * (`protocol_-32603`) rather than the cause. A body that is absent, not JSON,
 * or carries no string `.error.code` leaves the logged code in place, which is
 * what happens for genuine protocol errors like `Method not found:
 * server/discover`.
 */
export function resolveErrorCode(row: LoggedError): string | null {
  const raw = row.error_message;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const inner = parsed?.error?.code;
      if (typeof inner === "string" && inner.length > 0) return inner;
    } catch {
      // Not JSON. Several handlers log a bare string or an echoed payload;
      // neither carries a code, so fall through to the logged one.
    }
  }
  return row.error_code ?? null;
}

/**
 * Attribute a single code. An unrecognised code is attributed to `server` on
 * purpose, so a new failure mode surfaces rather than hiding.
 */
export function faultForCode(code: string | null | undefined): ErrorFault {
  if (!code) return "server";
  return FAULT_BY_CODE[code] ?? "server";
}

/** Attribute a logged row, reading through the envelope to the real code. */
export function faultForLoggedError(row: LoggedError): ErrorFault {
  return faultForCode(resolveErrorCode(row));
}

/**
 * Split error codes into buckets with counts, percentages and what to do.
 *
 * `percent` is of ALL recent calls, not of the errors, so the buckets are
 * directly comparable with the overall rate and sum to it.
 */
export function attributeErrors(
  rows: LoggedError[],
  totalCalls: number,
): Record<ErrorFault, AttributionBucket> {
  const out = {} as Record<ErrorFault, AttributionBucket>;
  for (const fault of ["server", "dependency", "caller", "account"] as ErrorFault[]) {
    out[fault] = { count: 0, percent: 0, action: ACTIONS[fault], codes: {} };
  }
  for (const row of rows) {
    // Keyed by the resolved code, so the breakdown reads `validation_error`
    // rather than the `protocol_-32603` envelope that hides it.
    const code = resolveErrorCode(row);
    const fault = faultForCode(code);
    const key = code ?? "unknown";
    out[fault].count += 1;
    out[fault].codes[key] = (out[fault].codes[key] ?? 0) + 1;
  }
  for (const fault of Object.keys(out) as ErrorFault[]) {
    out[fault].percent = totalCalls ? Math.round((100 * out[fault].count) / totalCalls) : 0;
    // Commonest code first, so the reader sees the dominant cause immediately.
    out[fault].codes = Object.fromEntries(
      Object.entries(out[fault].codes).sort((a, b) => b[1] - a[1]),
    );
  }
  return out;
}

/**
 * The share of recent calls that failed for a reason we own. This, not the raw
 * error rate, is what decides the health verdict: a caller looping on a bad
 * request must not be able to make this server call itself degraded.
 */
export function actionableErrorPercent(
  rows: LoggedError[],
  totalCalls: number,
): number {
  if (!totalCalls) return 0;
  const ours = rows.filter((r) => {
    const f = faultForLoggedError(r);
    return f === "server" || f === "dependency";
  }).length;
  return Math.round((100 * ours) / totalCalls);
}
