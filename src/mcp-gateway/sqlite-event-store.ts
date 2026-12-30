import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  EventId,
  EventStore,
  StreamId,
} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { redactSecrets, redactText } from "../security/redactor.ts";

export interface SqliteEventStoreOptions {
  /** Maximum number of stored events across all streams (default: 2000). */
  maxEvents?: number;
  /** Event time-to-live in milliseconds (default: 3_600_000 = 1 hour). */
  ttlMs?: number;
  /** Extra secret literals to redact before persistence. */
  extraSecretValues?: string[];
  /** Optional clock override for deterministic testing. */
  now?: () => number;
}

const DEFAULT_MAX_EVENTS = 2000;
const DEFAULT_TTL_MS = 3_600_000;

export class SqliteEventStore implements EventStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly maxEvents: number;
  private readonly ttlMs: number;
  private readonly extraSecretValues: string[];
  private readonly now: () => number;
  private closed = false;

  constructor(
    dbOrPath: string | DatabaseSync = ":memory:",
    opts: SqliteEventStoreOptions = {},
  ) {
    if (typeof dbOrPath === "string") {
      if (dbOrPath !== ":memory:") {
        fs.mkdirSync(path.dirname(dbOrPath), { recursive: true });
      }
      this.db = new DatabaseSync(dbOrPath);
      this.ownsDb = true;
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }

    this.maxEvents = Math.max(1, Math.floor(opts.maxEvents ?? DEFAULT_MAX_EVENTS));
    this.ttlMs = Math.max(0, Math.floor(opts.ttlMs ?? DEFAULT_TTL_MS));
    this.extraSecretValues = opts.extraSecretValues ?? [];
    this.now = opts.now ?? (() => Date.now());

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_stream_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        stream_id TEXT NOT NULL,
        message_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_stream_events_stream_seq
        ON mcp_stream_events (stream_id, seq);
      CREATE INDEX IF NOT EXISTS idx_mcp_stream_events_created_at
        ON mcp_stream_events (created_at_ms);
    `);
  }

  async storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId> {
    const nowMs = this.now();
    const eventId: EventId = `${nowMs}_${crypto.randomUUID()}`;
    const sanitized = redactSecrets(message, this.extraSecretValues);
    const messageJson = redactText(JSON.stringify(sanitized), this.extraSecretValues);

    this.db
      .prepare(
        `INSERT INTO mcp_stream_events (event_id, stream_id, message_json, created_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(eventId, streamId, messageJson, nowMs);

    this.prune(nowMs);
    return eventId;
  }

  async getStreamIdForEventId(eventId: EventId): Promise<StreamId | undefined> {
    this.pruneExpired(this.now());
    const row = this.db
      .prepare(`SELECT stream_id FROM mcp_stream_events WHERE event_id = ?`)
      .get(eventId) as { stream_id?: string } | undefined;
    return row?.stream_id;
  }

  async replayEventsAfter(
    lastEventId: EventId,
    {
      send,
    }: {
      send: (eventId: EventId, message: JSONRPCMessage) => Promise<void>;
    },
  ): Promise<StreamId> {
    this.pruneExpired(this.now());
    const anchor = this.db
      .prepare(`SELECT seq, stream_id FROM mcp_stream_events WHERE event_id = ?`)
      .get(lastEventId) as { seq?: number; stream_id?: string } | undefined;

    if (!anchor || anchor.seq === undefined || !anchor.stream_id) {
      return "";
    }

    const rows = this.db
      .prepare(
        `SELECT event_id, message_json
         FROM mcp_stream_events
         WHERE stream_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(anchor.stream_id, anchor.seq) as Array<{
      event_id: string;
      message_json: string;
    }>;

    for (const row of rows) {
      const parsed = JSON.parse(row.message_json) as JSONRPCMessage;
      await send(row.event_id, parsed);
    }

    return anchor.stream_id;
  }

  pruneExpired(nowMs: number = this.now()): number {
    if (this.ttlMs <= 0) return 0;
    const cutoff = nowMs - this.ttlMs;
    const res = this.db
      .prepare(`DELETE FROM mcp_stream_events WHERE created_at_ms < ?`)
      .run(cutoff);
    return Number(res.changes ?? 0);
  }

  prune(nowMs: number = this.now()): number {
    let deleted = this.pruneExpired(nowMs);
    const total = this.count();
    if (total > this.maxEvents) {
      const res = this.db
        .prepare(
          `DELETE FROM mcp_stream_events
           WHERE seq NOT IN (
             SELECT seq FROM mcp_stream_events ORDER BY seq DESC LIMIT ?
           )`,
        )
        .run(this.maxEvents);
      deleted += Number(res.changes ?? 0);
    }
    return deleted;
  }

  count(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM mcp_stream_events`)
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
