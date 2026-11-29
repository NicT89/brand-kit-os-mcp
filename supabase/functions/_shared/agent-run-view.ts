/**
 * The read side of `agent_runs` for the 3.0 `get_run(run_id)` MCP tool: a pure
 * function from one row to what an agent needs to decide whether to wait, read
 * results or recover. Not registered as a tool yet; the 3.0 consolidation does
 * that. Kept free of imports so vitest can test it directly.
 *
 * Writers: `_shared/agent-run.ts` (startRun / step / updateStep / finishRun).
 */

export type RunStatus = "queued" | "running" | "success" | "partial" | "error";
export type RunStepStatus = "pending" | "running" | "success" | "error";

/** One `agent_runs` row as PostgREST returns it. Loose on purpose: jsonb is unvalidated. */
export interface AgentRunRow {
  id: string;
  brand_kit_id: string;
  action: string;
  status: string | null;
  target?: string | null;
  target_id?: string | null;
  steps?: unknown;
  progress_current?: number | null;
  progress_total?: number | null;
  sources?: unknown;
  writes?: unknown;
  credits_charged?: number | null;
  error?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface RunStepView {
  id: string;
  label: string;
  status: RunStepStatus;
  detail: string | null;
  items: Array<{ label: string; url: string | null; note: string | null }>;
  started_at: string | null;
  ended_at: string | null;
}

export interface RunView {
  run_id: string;
  brand_kit_id: string;
  action: string;
  target: string | null;
  target_id: string | null;
  status: RunStatus;
  /** True once the run will not change again. */
  done: boolean;
  /** A running row with no update for longer than STALE_AFTER_MS: the worker likely died. */
  stalled: boolean;
  progress: {
    current: number;
    total: number;
    /** 0-100. From progress_current/total when set, otherwise from finished steps. */
    percent: number;
    steps_total: number;
    steps_done: number;
    steps_failed: number;
    current_step: string | null;
  };
  steps: RunStepView[];
  credits_spent: number;
  written: Array<{ field: string; value: string }>;
  sources: Array<{ label: string; url: string | null; count: number | null }>;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  /** What the caller should do next, in one sentence. */
  next_step: string;
}

/** The edge runtime kills a worker well before this; a run silent this long is not coming back. */
export const STALE_AFTER_MS = 10 * 60 * 1000;

const RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "success", "partial", "error"];
const STEP_STATUSES: readonly RunStepStatus[] = ["pending", "running", "success", "error"];

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function normalizeRunStatus(raw: unknown): RunStatus {
  return RUN_STATUSES.includes(raw as RunStatus) ? (raw as RunStatus) : "running";
}

/** Legacy step words ("done", "active") are still in older rows. */
function normalizeStepStatus(raw: unknown): RunStepStatus {
  if (raw === "done") return "success";
  if (raw === "active") return "running";
  return STEP_STATUSES.includes(raw as RunStepStatus) ? (raw as RunStepStatus) : "pending";
}

function toSteps(raw: unknown): RunStepView[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value, index) => {
      const s = obj(value);
      if (!s) return null;
      const items = Array.isArray(s.items)
        ? s.items.map(obj).filter((i): i is Record<string, unknown> => i !== null && str(i.label) !== null).map((i) => ({
          label: String(i.label),
          url: str(i.url),
          note: str(i.note),
        }))
        : [];
      return {
        id: str(s.id) ?? `step-${index + 1}`,
        label: str(s.label) ?? str(s.id) ?? `Step ${index + 1}`,
        status: normalizeStepStatus(s.status),
        detail: str(s.detail),
        items,
        started_at: str(s.startedAt),
        ended_at: str(s.endedAt),
      };
    })
    .filter((s): s is RunStepView => s !== null);
}

function nextStepFor(status: RunStatus, stalled: boolean, action: string): string {
  if (stalled) return "The run stopped reporting and will not finish. Start the job again.";
  switch (status) {
    case "queued":
    case "running":
      return "Still running. Call get_run again in a few seconds.";
    case "success":
      return `Finished. Read the written fields with the matching get_ tool for ${action}.`;
    case "partial":
      return "Finished with some steps failed. Check steps with status 'error', then re-run only those.";
    case "error":
      return "Failed. Read `error`; nothing after the failing step was written.";
  }
}

/**
 * Shape an agent_runs row for an agent. `now` is injectable for tests.
 */
export function viewAgentRun(row: AgentRunRow, now: Date = new Date()): RunView {
  const status = normalizeRunStatus(row.status);
  const steps = toSteps(row.steps);
  const done = status === "success" || status === "partial" || status === "error";

  // The writer appends a terminal "finish" step; it is bookkeeping, not work.
  const work = steps.filter((s) => s.id !== "finish");
  const stepsDone = work.filter((s) => s.status === "success" || s.status === "error").length;
  const stepsFailed = work.filter((s) => s.status === "error").length;

  const current = num(row.progress_current);
  const total = num(row.progress_total);
  let percent: number;
  if (done) percent = 100;
  else if (total > 0) percent = Math.min(99, Math.round((current / total) * 100));
  else if (work.length > 0) percent = Math.min(99, Math.round((stepsDone / work.length) * 100));
  else percent = 0;

  const lastTouch = Date.parse(row.updated_at ?? row.started_at ?? row.created_at ?? "");
  const stalled = !done && Number.isFinite(lastTouch) && now.getTime() - lastTouch > STALE_AFTER_MS;

  const startedAt = row.started_at ?? row.created_at ?? null;
  const startMs = Date.parse(startedAt ?? "");
  const endMs = row.finished_at ? Date.parse(row.finished_at) : NaN;
  const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null;

  const written = Array.isArray(row.writes)
    ? row.writes.map(obj).filter((w): w is Record<string, unknown> => w !== null && str(w.field) !== null).map((w) => ({
      field: String(w.field),
      value: typeof w.value === "string" ? w.value : JSON.stringify(w.value ?? null),
    }))
    : [];
  const sources = Array.isArray(row.sources)
    ? row.sources.map(obj).filter((s): s is Record<string, unknown> => s !== null && str(s.label) !== null).map((s) => ({
      label: String(s.label),
      url: str(s.url),
      count: typeof s.count === "number" ? s.count : null,
    }))
    : [];

  const running = work.find((s) => s.status === "running");
  return {
    run_id: row.id,
    brand_kit_id: row.brand_kit_id,
    action: row.action,
    target: row.target ?? null,
    target_id: row.target_id ?? null,
    status,
    done,
    stalled,
    progress: {
      current,
      total,
      percent,
      steps_total: work.length,
      steps_done: stepsDone,
      steps_failed: stepsFailed,
      current_step: done ? null : running?.label ?? null,
    },
    steps,
    credits_spent: num(row.credits_charged),
    written,
    sources,
    error: row.error ?? null,
    started_at: startedAt,
    finished_at: row.finished_at ?? null,
    duration_ms: durationMs,
    next_step: nextStepFor(status, stalled, row.action),
  };
}
