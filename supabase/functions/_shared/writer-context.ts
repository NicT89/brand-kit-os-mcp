/**
 * Writer context for the provenance change log (tasks/provenance-audit-decisions.md
 * [2.1], [2.4], [6.2]; build order [8.2] PR 2a and 2b).
 *
 * The trigger from 20261025010000_provenance_change_log.sql logs every write to
 * the 26 covered tables and reads who made it from the PostgREST request header
 * `x-bk-provenance`, a JSON object with author, basis, tool, model, source_ref,
 * run_id, request_id, actor_id and as_of. Without it a service-role write is
 * labelled system / legacy and a signed-in browser write human / operator_stated.
 *
 * One implementation for every writer: the MCP server (mcp-server/provenance.ts)
 * and the edge functions that write AI output or a person's answers.
 */

export const WRITER_CONTEXT_HEADER = "x-bk-provenance";

export type WriterAuthor = "ai" | "human" | "import" | "system";

export interface WriterContext {
  author: WriterAuthor;
  tool: string;
  basis?: string;
  model?: string;
  source_ref?: string;
  run_id?: string;
  request_id?: string;
  actor_id?: string;
  as_of?: string;
}

/**
 * JSON for a header value. HTTP header values must be Latin-1, so every
 * character outside printable ASCII is written as a \uXXXX escape, which
 * Postgres' jsonb parser reads back unchanged.
 */
export function encodeWriterContext(context: WriterContext | Record<string, unknown>): string {
  const clean = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  return JSON.stringify(clean).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const WRITE_METHODS = new Set(["insert", "update", "upsert", "delete"]);

/**
 * A view of a Supabase client whose table writes carry the header. Reads, rpc
 * and storage pass through unchanged. The header is set per query with
 * postgrest-js `setHeader`, which copies the headers first, so the client
 * itself is never modified: one request's context cannot leak into another's,
 * and a function can label different writes differently. A query builder
 * without `setHeader` (a test double) is left alone.
 */
// deno-lint-ignore no-explicit-any
export function withWriterContext<T = any>(client: T, context: WriterContext | string): T {
  // deno-lint-ignore no-explicit-any
  const c = client as any;
  if (!c || typeof c.from !== "function") return client;
  const headerValue = typeof context === "string" ? context : encodeWriterContext(context);
  return new Proxy(c, {
    get(target, prop) {
      if (prop === "from") {
        return (relation: string) => wrapQueryBuilder(target.from(relation), headerValue);
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as T;
}

// deno-lint-ignore no-explicit-any
function wrapQueryBuilder(qb: any, headerValue: string): any {
  if (!qb || typeof qb !== "object") return qb;
  return new Proxy(qb, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      if (typeof prop === "string" && WRITE_METHODS.has(prop)) {
        return (...a: unknown[]) => {
          const builder = v.apply(target, a);
          return builder && typeof builder.setHeader === "function"
            ? builder.setHeader(WRITER_CONTEXT_HEADER, headerValue)
            : builder;
        };
      }
      return v.bind(target);
    },
  });
}

/**
 * The correlation ids a caller passed on (the MCP server forwards its
 * request_id and run_id). Only these are taken from the request. Who wrote,
 * what it rests on and on whose behalf (actor_id) are decided by the function
 * from what it verified itself, so a caller can neither relabel a function's
 * AI output as a person's nor attribute it to another user.
 */
export function correlationFrom(req: Request | null | undefined): Pick<WriterContext, "request_id" | "run_id"> {
  const raw = req?.headers.get(WRITER_CONTEXT_HEADER);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Pick<WriterContext, "request_id" | "run_id"> = {};
    if (typeof parsed.request_id === "string" && parsed.request_id.length <= 200) out.request_id = parsed.request_id;
    if (typeof parsed.run_id === "string" && parsed.run_id.length <= 200) out.run_id = parsed.run_id;
    return out;
  } catch {
    return {};
  }
}

/**
 * Context for a function that writes AI output ([6.2]: enrichment and
 * generation functions are author ai, basis ai_inferred unless the value is
 * read off a page). A run id the function started wins over a forwarded one.
 */
export function aiWriter(
  tool: string,
  opts: { model?: string; basis?: string; source_ref?: string | null; run_id?: string | null; actor_id?: string | null; req?: Request | null } = {},
): WriterContext {
  const forwarded = correlationFrom(opts.req);
  return {
    author: "ai",
    tool,
    basis: opts.basis ?? "ai_inferred",
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.source_ref ? { source_ref: opts.source_ref } : {}),
    ...forwarded,
    ...(opts.run_id ? { run_id: opts.run_id } : {}),
    ...(opts.actor_id ? { actor_id: opts.actor_id } : {}),
  };
}

/** Context for a write of what a person typed, sent from a server-side function. */
export function humanWriter(tool: string, actorId: string, opts: { req?: Request | null } = {}): WriterContext {
  return { author: "human", tool, basis: "operator_stated", ...correlationFrom(opts.req), actor_id: actorId };
}
