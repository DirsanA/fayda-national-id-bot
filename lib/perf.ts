import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface PerfContext {
  requestId: string;
  updateId?: number;
  service: "vercel-bot" | "vercel-callback" | "vercel-admin" | "pdf-worker";
  startedAt: number;
}

const perfStorage = new AsyncLocalStorage<PerfContext>();

export function runWithPerfContext<T>(
  context: Omit<PerfContext, "requestId" | "startedAt"> & { requestId?: string },
  fn: () => Promise<T>
): Promise<T> {
  const ctx: PerfContext = {
    requestId: context.requestId || randomUUID(),
    updateId: context.updateId,
    service: context.service,
    startedAt: performance.now(),
  };
  return perfStorage.run(ctx, fn);
}

export function getPerfContext(): PerfContext | undefined {
  return perfStorage.getStore();
}

export function logPerf(
  operation: string,
  durationMs: number,
  ok: boolean,
  extra?: Record<string, string | number | boolean | null | undefined>
): void {
  const ctx = perfStorage.getStore();
  const payload: Record<string, unknown> = {
    metric: operation,
    service: ctx?.service ?? "vercel-bot",
    duration_ms: Math.round(durationMs),
    ok,
  };
  if (ctx?.requestId) payload.request_id = ctx.requestId;
  if (typeof ctx?.updateId === "number") payload.update_id = ctx.updateId;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) payload[k] = v;
    }
  }
  console.info(JSON.stringify(payload));
}

export async function measureAsync<T>(
  operation: string,
  fn: () => Promise<T>,
  extra?: Record<string, string | number | boolean | null | undefined>
): Promise<T> {
  const startedAt = performance.now();
  let ok = true;
  try {
    return await fn();
  } catch (err) {
    ok = false;
    throw err;
  } finally {
    logPerf(operation, performance.now() - startedAt, ok, extra);
  }
}
