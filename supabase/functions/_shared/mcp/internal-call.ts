import { toolError } from "./tool-errors.ts";
import { WRITER_CONTEXT_HEADER } from "../writer-context.ts";

/**
 * Call one of the app's own edge functions as a trusted internal caller: the
 * service-role key as bearer plus `internal_user_id`. The MCP server has
 * already authenticated the API key and verified brand-kit access; the target
 * function re-checks access for the resolved user id.
 *
 * Single source of truth for every MCP handler that delegates to an edge
 * function, so auth headers and error shaping cannot drift per handler.
 */
export type InternalCallFailure = { ok: false; error: string; status: number; retryAfterSeconds?: number };
export type InternalCallResult = { ok: true; data: Record<string, unknown> } | InternalCallFailure;

export async function callInternalFunction(
  name: string,
  body: Record<string, unknown>,
  userId: string,
  opts: { provenance?: string } = {},
): Promise<InternalCallResult> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return { ok: false, error: "Service is not configured (missing SUPABASE_URL / service key).", status: 500 };
  }

  const response = await fetch(`${supabaseUrl}/functions/v1/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${serviceKey}`,
      // The MCP call's change-log context; the target keeps its request_id,
      // run_id and user (writer-context.ts correlationFrom).
      ...(opts.provenance ? { [WRITER_CONTEXT_HEADER]: opts.provenance } : {}),
    },
    body: JSON.stringify({ ...body, internal_user_id: userId }),
  });

  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text.slice(0, 400) };
  }

  if (!response.ok || parsed.success !== true) {
    const message = typeof parsed.error === "string" ? parsed.error : `Request failed with status ${response.status}`;
    const retryAfter = Number(response.headers.get("Retry-After"));
    return {
      ok: false,
      error: message,
      status: response.status,
      ...(response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
        ? { retryAfterSeconds: Math.ceil(retryAfter) }
        : {}),
    };
  }
  return { ok: true, data: parsed };
}

/**
 * A downstream function's own per-user limit (e.g. firecrawl-scrape, 10/hr)
 * returned 429. Surface it as a retryable rate_limited error with the wait,
 * instead of the non-retryable internal_error every caller used to map it to.
 */
export function internalRateLimitError(result: InternalCallFailure) {
  const wait = result.retryAfterSeconds;
  return toolError(result.error, {
    code: "rate_limited",
    retryable: true,
    data: wait ? { retry_after_seconds: wait } : undefined,
    recovery: wait
      ? `This step is rate limited. Retry in ${wait} seconds.`
      : "This step is rate limited. Wait a few minutes before retrying.",
  });
}
