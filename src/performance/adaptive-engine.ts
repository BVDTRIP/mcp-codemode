import type { DatabaseSync } from "node:sqlite";
import type { AdaptiveOptimizationRecord } from "../types.ts";

export const DEFAULT_READ_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_READ_CACHE_TTL_MS = 30_000;
export const DEFAULT_ROLLING_WINDOW_SIZE = 200;
export const DEFAULT_LEAK_SLOPE_THRESHOLD_MB_PER_MIN = 1.0;

export function isP10Enabled(): boolean {
  const raw = process.env.CODEMODE_ENABLE_P10?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

interface CacheEntry {
  key: string;
  value: unknown;
  serverId: string;
  expiresAtMs: number;
}

export interface AdaptivePerformanceEngineOptions {
  maxCacheEntries?: number;
  defaultTtlMs?: number;
  rollingWindowSize?: number;
  leakSlopeThresholdMbPerMin?: number;
}

export interface RegisterOptimizationInput {
  id: string;
  kind: AdaptiveOptimizationRecord["kind"];
  targetCanonicalId?: string;
  baselineP95Ms: number;
  currentP95Ms?: number;
  trigger: string;
  expectedImprovementPct: number;
  regressionThresholdPct: number;
  status?: AdaptiveOptimizationRecord["status"];
}

function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[idx] * 100) / 100;
}

export class AdaptivePerformanceEngine {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly serverGenerations = new Map<string, number>();
  private readonly maxCacheEntries: number;
  private readonly defaultTtlMs: number;
  private readonly rollingWindowSize: number;
  private readonly leakSlopeThresholdMbPerMin: number;

  constructor(
    private readonly db: DatabaseSync,
    opts?: AdaptivePerformanceEngineOptions,
  ) {
    this.maxCacheEntries = Math.max(1, opts?.maxCacheEntries ?? DEFAULT_READ_CACHE_MAX_ENTRIES);
    this.defaultTtlMs = Math.max(1, opts?.defaultTtlMs ?? DEFAULT_READ_CACHE_TTL_MS);
    this.rollingWindowSize = Math.max(1, opts?.rollingWindowSize ?? DEFAULT_ROLLING_WINDOW_SIZE);
    this.leakSlopeThresholdMbPerMin =
      opts?.leakSlopeThresholdMbPerMin ?? DEFAULT_LEAK_SLOPE_THRESHOLD_MB_PER_MIN;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS perf_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        canonical_id TEXT NOT NULL,
        duration_ms REAL NOT NULL,
        ok INTEGER NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        recorded_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_perf_metrics_cap_time ON perf_metrics(canonical_id, recorded_at_ms DESC);

      CREATE TABLE IF NOT EXISTS adaptive_states (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_canonical_id TEXT,
        baseline_p95_ms REAL NOT NULL,
        current_p95_ms REAL NOT NULL,
        trigger_text TEXT NOT NULL,
        expected_improvement_pct REAL NOT NULL,
        regression_threshold_pct REAL NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  recordToolSample(canonicalId: string, durationMs: number, ok: boolean, bytes = 0): void {
    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    const safeBytes = Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes) : 0;
    this.db
      .prepare(
        `INSERT INTO perf_metrics (canonical_id, duration_ms, ok, bytes, recorded_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(canonicalId, safeDuration, ok ? 1 : 0, safeBytes, Date.now());

    // Keep rolling window bounded per capability
    this.db
      .prepare(
        `DELETE FROM perf_metrics
         WHERE canonical_id = ?
           AND id NOT IN (
             SELECT id FROM perf_metrics
             WHERE canonical_id = ?
             ORDER BY recorded_at_ms DESC, id DESC
             LIMIT ?
           )`,
      )
      .run(canonicalId, canonicalId, this.rollingWindowSize);
  }

  getToolStats(
    canonicalId: string,
  ): { count: number; p95Ms: number; avgMs: number; errorRate: number } | null {
    const rows = this.db
      .prepare(
        `SELECT duration_ms, ok FROM perf_metrics
         WHERE canonical_id = ?
         ORDER BY recorded_at_ms DESC, id DESC
         LIMIT ?`,
      )
      .all(canonicalId, this.rollingWindowSize) as Array<{ duration_ms: number; ok: number }>;

    if (rows.length === 0) return null;

    const durations = rows.map((r) => r.duration_ms).sort((a, b) => a - b);
    const sum = durations.reduce((acc, v) => acc + v, 0);
    const errors = rows.reduce((acc, r) => acc + (r.ok ? 0 : 1), 0);

    return {
      count: rows.length,
      p95Ms: computePercentile(durations, 95),
      avgMs: Math.round((sum / rows.length) * 100) / 100,
      errorRate: Math.round((errors / rows.length) * 10_000) / 10_000,
    };
  }

  getServerGeneration(serverId: string): number {
    return this.serverGenerations.get(serverId) ?? 0;
  }

  getCachedRead(key: string): unknown | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAtMs) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU position (Map preserves insertion order)
    this.cache.delete(key);
    this.cache.set(key, entry);
    try {
      return structuredClone(entry.value);
    } catch {
      return undefined;
    }
  }

  setCachedRead(
    key: string,
    value: unknown,
    serverId: string,
    ttlMs?: number,
    expectedGeneration?: number,
  ): void {
    if (
      expectedGeneration !== undefined &&
      expectedGeneration !== this.getServerGeneration(serverId)
    ) {
      return;
    }
    let clonedValue: unknown;
    try {
      clonedValue = structuredClone(value);
    } catch {
      return;
    }
    const effectiveTtl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : this.defaultTtlMs;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    while (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, {
      key,
      value: clonedValue,
      serverId,
      expiresAtMs: Date.now() + effectiveTtl,
    });
  }

  invalidateServer(serverId: string): number {
    this.serverGenerations.set(serverId, this.getServerGeneration(serverId) + 1);
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.serverId === serverId) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  registerOptimization(input: RegisterOptimizationInput): AdaptiveOptimizationRecord {
    const now = new Date().toISOString();
    const status = input.status ?? "active";
    const currentP95Ms = input.currentP95Ms ?? input.baselineP95Ms;
    this.db
      .prepare(
        `INSERT INTO adaptive_states (
           id, kind, target_canonical_id, baseline_p95_ms, current_p95_ms,
           trigger_text, expected_improvement_pct, regression_threshold_pct,
           status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           target_canonical_id = excluded.target_canonical_id,
           baseline_p95_ms = excluded.baseline_p95_ms,
           current_p95_ms = excluded.current_p95_ms,
           trigger_text = excluded.trigger_text,
           expected_improvement_pct = excluded.expected_improvement_pct,
           regression_threshold_pct = excluded.regression_threshold_pct,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.kind,
        input.targetCanonicalId ?? null,
        input.baselineP95Ms,
        currentP95Ms,
        input.trigger,
        input.expectedImprovementPct,
        input.regressionThresholdPct,
        status,
        now,
      );

    return {
      id: input.id,
      kind: input.kind,
      baselineP95Ms: input.baselineP95Ms,
      currentP95Ms,
      trigger: input.trigger,
      expectedImprovementPct: input.expectedImprovementPct,
      regressionThresholdPct: input.regressionThresholdPct,
      status,
    };
  }

  evaluateAndRollback(): AdaptiveOptimizationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, target_canonical_id, baseline_p95_ms, current_p95_ms,
                trigger_text, expected_improvement_pct, regression_threshold_pct, status
         FROM adaptive_states
         ORDER BY id`,
      )
      .all() as Array<{
      id: string;
      kind: AdaptiveOptimizationRecord["kind"];
      target_canonical_id: string | null;
      baseline_p95_ms: number;
      current_p95_ms: number;
      trigger_text: string;
      expected_improvement_pct: number;
      regression_threshold_pct: number;
      status: AdaptiveOptimizationRecord["status"];
    }>;

    const updateStmt = this.db.prepare(
      `UPDATE adaptive_states SET current_p95_ms = ?, status = ?, updated_at = ? WHERE id = ?`,
    );
    const now = new Date().toISOString();
    const results: AdaptiveOptimizationRecord[] = [];

    for (const row of rows) {
      let currentP95Ms = row.current_p95_ms;
      if (row.target_canonical_id) {
        const stats = this.getToolStats(row.target_canonical_id);
        if (stats) {
          currentP95Ms = stats.p95Ms;
        }
      }

      let status = row.status;
      const thresholdPct = Number.isFinite(row.regression_threshold_pct)
        ? row.regression_threshold_pct
        : Infinity;
      const limit = row.baseline_p95_ms * (1 + thresholdPct / 100);
      if (
        status === "active" &&
        Number.isFinite(row.baseline_p95_ms) &&
        row.baseline_p95_ms > 0 &&
        Number.isFinite(currentP95Ms) &&
        currentP95Ms > limit
      ) {
        status = "rolled_back";
      }

      if (status !== row.status || currentP95Ms !== row.current_p95_ms) {
        updateStmt.run(currentP95Ms, status, now, row.id);
      }

      results.push({
        id: row.id,
        kind: row.kind,
        baselineP95Ms: row.baseline_p95_ms,
        currentP95Ms,
        trigger: row.trigger_text,
        expectedImprovementPct: row.expected_improvement_pct,
        regressionThresholdPct: row.regression_threshold_pct,
        status,
      });
    }

    return results;
  }

  detectMemoryLeak(samples: Array<{ timestampMs: number; rssMb: number }>): {
    leaking: boolean;
    slopeMbPerMin: number;
  } {
    if (samples.length < 3) {
      return { leaking: false, slopeMbPerMin: 0 };
    }

    const t0 = samples[0].timestampMs;
    const xs = samples.map((s) => (s.timestampMs - t0) / 60_000);
    const ys = samples.map((s) => s.rssMb);
    const n = samples.length;

    const meanX = xs.reduce((a, b) => a + b, 0) / n;
    const meanY = ys.reduce((a, b) => a + b, 0) / n;

    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - meanX;
      const dy = ys[i] - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }

    if (sxx <= 0) {
      return { leaking: false, slopeMbPerMin: 0 };
    }

    const slope = sxy / sxx;
    const slopeMbPerMin = Math.round(slope * 1000) / 1000;
    const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;

    // Require both meaningful positive slope AND strong linear trend (R^2 >= 0.7)
    const leaking = slopeMbPerMin >= this.leakSlopeThresholdMbPerMin && r2 >= 0.7;
    return { leaking, slopeMbPerMin };
  }
}
