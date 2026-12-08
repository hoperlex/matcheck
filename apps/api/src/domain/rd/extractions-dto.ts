/**
 * Попытки извлечения OpenRouter (`rd_or_extractions`) в виде DTO окна RD.
 *
 * `listExtractionsForRun` входит в деталь прогона, `listExtractionRaws` — в ответ `/result`
 * (сырой ответ модели лежит в `llm_calls.response_raw`, в деталь его не кладём: он большой).
 * `result` и `pages` отдаются КАК ХРАНЯТСЯ, без схемы `UpdPdfParsed` и без правок значений.
 * `leaseLive` — попытка идёт и её аренда жива по часам БД (`phase = 'running' AND lease_until > now()`);
 * веб опирается на него, а не на `leaseUntil` и часы браузера.
 */
import { asc, eq, getTableColumns, sql } from 'drizzle-orm';
import type { RdOrExtraction } from '@matcheck/contracts';
import { db as defaultDb, type Db } from '../../db/client.js';
import { llmCalls, rdOrExtractions } from '../../db/schema.js';

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** numeric приходит строкой: «0.00123» → число; нет значения или не число → null. */
function costToNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Попытки прогона по `attempt_no` (первая — первой). Пустой прогон — пустой массив. */
export async function listExtractionsForRun(
  runId: string,
  db: Db = defaultDb,
): Promise<RdOrExtraction[]> {
  const rows = await db
    .select({
      ...getTableColumns(rdOrExtractions),
      // Живость попытки — по часам БД (как у аренды отправки, `runs-dto.ts`), а не по часам
      // браузера: расхождение часов сдвигало бы «оборвана» и остановку опроса окна.
      leaseLive: sql<boolean>`(${rdOrExtractions.phase} = 'running' AND coalesce(${rdOrExtractions.leaseUntil} > now(), false))`,
    })
    .from(rdOrExtractions)
    .where(eq(rdOrExtractions.runId, runId))
    .orderBy(asc(rdOrExtractions.attemptNo));
  return rows.map((r) => ({
    id: r.id,
    attemptNo: r.attemptNo,
    phase: r.phase,
    leaseUntil: iso(r.leaseUntil),
    leaseLive: r.leaseLive,
    model: r.model,
    promptId: r.promptId,
    promptDocKind: r.promptDocKind,
    startedAt: r.startedAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    latencyMs: r.latencyMs,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    reasoningTokens: r.reasoningTokens,
    costUsd: costToNumber(r.costUsd),
    finishReason: r.finishReason,
    llmCallId: r.llmCallId,
    result: r.resultJson ?? null,
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    pages: r.pages ?? null,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Сырой ответ OpenRouter каждой попытки прогона (`llm_calls.response_raw` по `llm_call_id`),
 * по `attempt_no`. Попытка без вызова (или с удалённой строкой журнала) — `responseRaw: null`.
 */
export async function listExtractionRaws(
  runId: string,
  db: Db = defaultDb,
): Promise<Array<{ attemptNo: number; responseRaw: string | null }>> {
  const rows = await db
    .select({ attemptNo: rdOrExtractions.attemptNo, responseRaw: llmCalls.responseRaw })
    .from(rdOrExtractions)
    .leftJoin(llmCalls, eq(llmCalls.id, rdOrExtractions.llmCallId))
    .where(eq(rdOrExtractions.runId, runId))
    .orderBy(asc(rdOrExtractions.attemptNo));
  return rows.map((r) => ({ attemptNo: r.attemptNo, responseRaw: r.responseRaw ?? null }));
}
