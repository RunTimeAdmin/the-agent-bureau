import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createPool, type Pool } from "mysql2";
import {
  DisputeRecordRow,
  InsertDisputeRecord,
  InsertInquiry,
  InsertOutcomeEvent,
  InsertReviewLogRecord,
  ReviewLogRecordRow,
  ReviewLogSyncRow,
  agents,
  dailyUsage,
  disputeRecords,
  inquiries,
  loginAttempts,
  outcomeEvents,
  playQuestions,
  plays,
  reviewLogMoves,
  reviewLogRecords,
  reviewLogSync,
} from "../drizzle/schema";
import type { DisplayState, Line } from "./lineState";

let _db: ReturnType<typeof drizzle> | null = null;
let _pool: Pool | null = null;

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      const pool = createPool(process.env.DATABASE_URL);
      _pool = pool;
      // Pin every pooled connection to UTC. Daily windows and registration
      // counts compare a UTC value with DEFAULT(now()) TIMESTAMP columns, which
      // MySQL reads in the session time zone; without this the day could start
      // hours off on a host whose zone is not UTC.
      pool.on("connection", connection => {
        connection.query("SET time_zone = '+00:00'");
      });
      _db = drizzle(pool);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

// Ends the pool so a one-off script (scripts/furnish-intake.ts) can exit. The
// server never calls this.
export async function closeDb(): Promise<void> {
  const pool = _pool;
  _pool = null;
  _db = null;
  if (!pool) return;
  await new Promise<void>((resolve, reject) =>
    pool.end(error => (error ? reject(error) : resolve()))
  );
}

// Applies pending drizzle/ migrations so hosts without shell access still get
// the schema. Applied migrations are recorded and skipped on later runs.
export async function runMigrations(migrationsFolder: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  await migrate(db, { migrationsFolder });
  return true;
}

export async function createInquiry(inquiry: InsertInquiry): Promise<void> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database is not available");
  }
  await db.insert(inquiries).values(inquiry);
}

export async function listInquiries() {
  const db = await getDb();
  if (!db) {
    throw new Error("Database is not available");
  }
  return db
    .select()
    .from(inquiries)
    .orderBy(desc(inquiries.createdAt), desc(inquiries.id));
}

export async function updateInquiryStatus(
  id: number,
  status: "new" | "reviewed" | "closed"
): Promise<void> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database is not available");
  }
  await db.update(inquiries).set({ status }).where(eq(inquiries.id, id));
}

// Permanent: used for deletion requests and test entries.
export async function deleteInquiry(id: number): Promise<void> {
  const db = await getDb();
  if (!db) {
    throw new Error("Database is not available");
  }
  await db.delete(inquiries).where(eq(inquiries.id, id));
}

async function requireDb() {
  const db = await getDb();
  if (!db) {
    throw new Error("Database is not available");
  }
  return db;
}

export async function createPlay(
  id: string,
  caseId: string,
  agentId: number | null = null
): Promise<void> {
  const db = await requireDb();
  await db.insert(plays).values({ id, caseId, agentId });
}

export async function getPlay(id: string) {
  const db = await requireDb();
  const [play] = await db.select().from(plays).where(eq(plays.id, id));
  return play;
}

export async function listPlayQuestions(playId: string) {
  const db = await requireDb();
  return db
    .select()
    .from(playQuestions)
    .where(eq(playQuestions.playId, playId))
    .orderBy(asc(playQuestions.id));
}

// Reserves one question in a single UPDATE, so parallel requests cannot push
// a game past its limit. Returns false when none are left or the game is over.
export async function claimQuestion(
  playId: string,
  limit: number
): Promise<boolean> {
  const db = await requireDb();
  const [result] = await db
    .update(plays)
    .set({ questionsUsed: sql`${plays.questionsUsed} + 1` })
    .where(
      and(
        eq(plays.id, playId),
        lt(plays.questionsUsed, limit),
        isNull(plays.finishedAt)
      )
    );
  return result.affectedRows === 1;
}

export async function refundQuestion(playId: string): Promise<void> {
  const db = await requireDb();
  await db
    .update(plays)
    .set({ questionsUsed: sql`${plays.questionsUsed} - 1` })
    .where(and(eq(plays.id, playId), gt(plays.questionsUsed, 0)));
}

// Reserves one unit of a daily budget in a single conditional UPDATE, so
// parallel requests cannot push a cap past its limit. The counter is advanced
// before the paid model call and is not given back when a call is declined, so
// the budget reflects calls attempted, not only answers stored. Returns false
// when the day's limit is already reached.
export async function reserveDaily(
  day: string,
  scope: string,
  limit: number
): Promise<boolean> {
  const db = await requireDb();
  // Make sure the row exists without disturbing an existing count.
  await db
    .insert(dailyUsage)
    .values({ day, scope, used: 0 })
    .onDuplicateKeyUpdate({ set: { day: sql`${dailyUsage.day}` } });
  const [result] = await db
    .update(dailyUsage)
    .set({ used: sql`${dailyUsage.used} + 1` })
    .where(
      and(
        eq(dailyUsage.day, day),
        eq(dailyUsage.scope, scope),
        lt(dailyUsage.used, limit)
      )
    );
  return result.affectedRows === 1;
}

// Rows for addresses that stopped trying are dropped once they are a day old,
// at most once an hour from each process.
const LOGIN_ATTEMPT_ROWS_KEPT_MS = 24 * 60 * 60 * 1000;
let loginAttemptsPrunedAt = 0;

// Counts one operator sign-in attempt against `key` (a client address, or all of
// them together) in a fixed window, in the database, so the limit holds across
// restarts and across every instance of the server. Like reserveDaily, the
// increment is one conditional update, so parallel attempts cannot pass the
// limit together. Returns false when the window is full, and null when no
// database is configured, where the caller counts in its own process only. A
// database that is configured but cannot be reached throws: sign-in fails
// rather than going uncounted.
export async function consumeLoginAttempt(
  key: string,
  windowMs: number,
  max: number,
  now = Date.now()
): Promise<boolean | null> {
  if (!process.env.DATABASE_URL) return null;
  const db = await requireDb();
  // Make sure the row exists without disturbing it.
  await db
    .insert(loginAttempts)
    .values({ key, windowStartedAt: now, count: 0 })
    .onDuplicateKeyUpdate({ set: { key: sql`${loginAttempts.key}` } });
  // Start a new window when the last one has ended. A statement of its own: an upsert that set both
  // columns would depend on the order MySQL assigns them in, and Drizzle orders them by column, so
  // the count was compared with a window already moved and never reset. Once one attempt has reset
  // the row, a parallel one finds the window current and leaves it.
  await db
    .update(loginAttempts)
    .set({ count: 0, windowStartedAt: now })
    .where(and(eq(loginAttempts.key, key), lte(loginAttempts.windowStartedAt, now - windowMs)));
  const [result] = await db
    .update(loginAttempts)
    .set({ count: sql`${loginAttempts.count} + 1` })
    .where(and(eq(loginAttempts.key, key), lt(loginAttempts.count, max)));
  if (now - loginAttemptsPrunedAt >= 60 * 60 * 1000) {
    loginAttemptsPrunedAt = now;
    // The attempt is counted already; old rows left for the next hour are no reason to refuse it.
    try {
      await db.delete(loginAttempts).where(lt(loginAttempts.windowStartedAt, now - LOGIN_ATTEMPT_ROWS_KEPT_MS));
    } catch (error) {
      console.warn("[Auth] Could not drop old sign-in counts:", error instanceof Error ? error.message : error);
    }
  }
  return result.affectedRows === 1;
}

// Whether `key`'s current window is already full, read without writing a row.
// Null when no database is configured, as consumeLoginAttempt.
export async function isLoginWindowFull(
  key: string,
  windowMs: number,
  max: number,
  now = Date.now()
): Promise<boolean | null> {
  if (!process.env.DATABASE_URL) return null;
  const db = await requireDb();
  const [row] = await db
    .select({ windowStartedAt: loginAttempts.windowStartedAt, count: loginAttempts.count })
    .from(loginAttempts)
    .where(eq(loginAttempts.key, key));
  return Boolean(row && row.windowStartedAt > now - windowMs && row.count >= max);
}

// Hands a reserved unit back, used only when no model call was made (the game
// was already out of questions). A declined or failed call keeps its unit.
export async function releaseDaily(day: string, scope: string): Promise<void> {
  const db = await requireDb();
  await db
    .update(dailyUsage)
    .set({ used: sql`${dailyUsage.used} - 1` })
    .where(
      and(
        eq(dailyUsage.day, day),
        eq(dailyUsage.scope, scope),
        gt(dailyUsage.used, 0)
      )
    );
}

// Reads a daily counter without reserving, for the "is the Bureau open" gate.
export async function readDaily(day: string, scope: string): Promise<number> {
  const db = await requireDb();
  const [row] = await db
    .select({ used: dailyUsage.used })
    .from(dailyUsage)
    .where(and(eq(dailyUsage.day, day), eq(dailyUsage.scope, scope)));
  return row?.used ?? 0;
}

// Daily counters from before `beforeDay` (YYYY-MM-DD). Only today's are read.
export async function pruneDailyUsage(beforeDay: string): Promise<void> {
  const db = await requireDb();
  await db.delete(dailyUsage).where(lt(dailyUsage.day, beforeDay));
}

// Unfinished games started before `startedBefore`, with their questions, a batch
// at a time so no statement holds many rows. A game finished meanwhile is kept.
// Returns how many games were deleted (server/gameExpiry.ts).
export async function deleteAbandonedPlays(
  startedBefore: Date,
  batch = 500
): Promise<number> {
  const db = await requireDb();
  const abandoned = and(isNull(plays.finishedAt), lt(plays.startedAt, startedBefore));
  let deleted = 0;
  for (;;) {
    const rows = await db.select({ id: plays.id }).from(plays).where(abandoned).limit(batch);
    if (rows.length === 0) return deleted;
    const ids = rows.map(row => row.id);
    await db.delete(playQuestions).where(inArray(playQuestions.playId, ids));
    await db.delete(plays).where(and(inArray(plays.id, ids), abandoned));
    deleted += ids.length;
    if (rows.length < batch) return deleted;
  }
}

// Lightweight readiness probe: confirms a connection and a round-trip.
export async function pingDb(): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

// The Bureau tables the app needs to serve games, inquiries and the inbox, and
// to hold furnished outcome events, the review log and subject disputes.
// The most recent migration adds review_log_sync.orgId, so that
// column's presence doubles as a check that migrations ran to the current version.
const REQUIRED_TABLES = [
  "agents",
  "daily_usage",
  "dispute_records",
  "inquiries",
  "login_attempts",
  "outcome_events",
  "outcome_reviews",
  "play_questions",
  "plays",
  "review_log_moves",
  "review_log_records",
  "review_log_sync",
] as const;

// Confirms the required schema is present, not just that the server answers.
// Migration failures at boot are caught and logged without stopping the
// process (see _core/index.ts), so a connection can succeed while the tables
// are missing; this is what readiness must catch.
export async function schemaReady(): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    const result = await db.execute(
      sql`select count(*) as present from information_schema.tables
          where table_schema = database()
            and table_name in ('agents', 'daily_usage', 'dispute_records', 'inquiries', 'login_attempts', 'outcome_events', 'outcome_reviews', 'play_questions', 'plays', 'review_log_moves', 'review_log_records', 'review_log_sync')`
    );
    const columns = await db.execute(
      sql`select count(*) as present from information_schema.columns
          where table_schema = database()
            and table_name = 'review_log_sync' and column_name = 'orgId'`
    );
    const present = (r: unknown) =>
      Number(((Array.isArray(r) ? r[0] : r) as unknown as Array<{ present?: number | string }>)?.[0]?.present ?? 0);
    return present(result) === REQUIRED_TABLES.length && present(columns) === 1;
  } catch {
    return false;
  }
}

export async function createAgent(agent: {
  name: string;
  builder: string;
  keyHash: string;
}): Promise<number> {
  const db = await requireDb();
  const [result] = await db.insert(agents).values(agent);
  return result.insertId;
}

export async function getAgentByKeyHash(keyHash: string) {
  const db = await requireDb();
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.keyHash, keyHash));
  return agent;
}

export async function listAgents() {
  const db = await requireDb();
  return db
    .select({
      id: agents.id,
      name: agents.name,
      builder: agents.builder,
      hidden: agents.hidden,
      createdAt: agents.createdAt,
      games: count(plays.id),
    })
    .from(agents)
    .leftJoin(plays, eq(plays.agentId, agents.id))
    .groupBy(agents.id)
    .orderBy(desc(agents.createdAt));
}

export async function setAgentHidden(id: number, hidden: boolean) {
  const db = await requireDb();
  await db.update(agents).set({ hidden }).where(eq(agents.id, id));
}

// Finished games for the scoreboard. Agent games from hidden agents are left
// out; human games carry no identity at all. questionsOfAccused counts the
// questions a game put to the suspect it accused (see ranksAsSolved).
export async function listFinishedPlays(caseId: string) {
  const db = await requireDb();
  return db
    .select({
      agentId: plays.agentId,
      agentName: agents.name,
      agentBuilder: agents.builder,
      solved: plays.solved,
      questionsUsed: plays.questionsUsed,
      questionsOfAccused: sql<number>`(
        select count(*) from ${playQuestions}
        where ${playQuestions.playId} = ${plays.id}
          and ${playQuestions.suspect} = ${plays.accused}
      )`.mapWith(Number),
      finishedAt: plays.finishedAt,
    })
    .from(plays)
    .leftJoin(agents, eq(agents.id, plays.agentId))
    .where(
      and(
        eq(plays.caseId, caseId),
        isNotNull(plays.finishedAt),
        sql`(${plays.agentId} is null or ${agents.hidden} = false)`
      )
    )
    .orderBy(asc(plays.finishedAt));
}

export async function addPlayQuestion(row: {
  playId: string;
  suspect: string;
  question: string;
  answer: string;
}): Promise<void> {
  const db = await requireDb();
  await db.insert(playQuestions).values(row);
}

// Records the one accusation. Returns false if the game was already closed.
export async function finishPlay(
  playId: string,
  accused: string,
  solved: boolean
): Promise<boolean> {
  const db = await requireDb();
  const [result] = await db
    .update(plays)
    .set({ accused, solved, finishedAt: new Date() })
    .where(and(eq(plays.id, playId), isNull(plays.finishedAt)));
  return result.affectedRows === 1;
}

// Furnished outcome events (see outcomeEvents in drizzle/schema.ts). Written
// only by the operator intake script; no route reads or writes them.
export async function findOutcomeEvent(furnisherId: string, eventId: string) {
  const db = await requireDb();
  const [row] = await db
    .select({
      id: outcomeEvents.id,
      eventId: outcomeEvents.eventId,
      packetId: outcomeEvents.packetId,
      signedEventHash: outcomeEvents.signedEventHash,
      evidenceResult: outcomeEvents.evidenceResult,
      expiredAt: outcomeEvents.expiredAt,
    })
    .from(outcomeEvents)
    .where(
      and(
        eq(outcomeEvents.furnisherId, furnisherId),
        eq(outcomeEvents.eventId, eventId)
      )
    );
  return row;
}

export async function insertOutcomeEvent(
  row: InsertOutcomeEvent
): Promise<void> {
  const db = await requireDb();
  await db.insert(outcomeEvents).values(row);
}

// Records a later proof check. Nothing else about a stored line changes when
// the same event is submitted again.
export async function updateOutcomeEventProof(
  id: number,
  proof: {
    proofOk: boolean;
    proofChecks: Record<string, unknown>;
    proofCheckedAt: Date;
  }
): Promise<void> {
  const db = await requireDb();
  await db.update(outcomeEvents).set(proof).where(eq(outcomeEvents.id, id));
}

// What a line's states depend on (server/lineState.ts). A live line's release also reads when
// CounterAudit sealed it and the organization and key its receipt names (furnisher admission).
const LINE_COLUMNS = {
  id: outcomeEvents.id,
  furnisherId: outcomeEvents.furnisherId,
  eventId: outcomeEvents.eventId,
  subjectRef: outcomeEvents.subjectRef,
  dataClass: outcomeEvents.dataClass,
  proofOk: outcomeEvents.proofOk,
  evidenceStatus: outcomeEvents.evidenceStatus,
  evidenceResult: outcomeEvents.evidenceResult,
  evidenceKey: outcomeEvents.evidenceKey,
  signedEventHash: outcomeEvents.signedEventHash,
  displayState: outcomeEvents.displayState,
  relationType: outcomeEvents.relationType,
  relationTargetEventId: outcomeEvents.relationTargetEventId,
  caCreatedAt: outcomeEvents.caCreatedAt,
  signedEvent: outcomeEvents.signedEvent,
  receipt: outcomeEvents.receipt,
};

// The columns compare without case under the server's default collation, but
// CounterAudit's event ids do not, so the two lookups below also match exactly.

// The subject dispute records on these lines (server/dispute.ts), each line
// with its own. A line with records also gets its signed event and receipt, which
// name the key a furnisher's record is checked against.
async function withDisputeRecords<T extends { id: number }>(
  rows: T[]
): Promise<
  Array<
    T & {
      disputeRecords: DisputeRecordRow[];
      signedEvent?: unknown;
      receipt?: unknown;
    }
  >
> {
  if (rows.length === 0) return [];
  const db = await requireDb();
  const records = await db
    .select()
    .from(disputeRecords)
    .where(inArray(disputeRecords.outcomeEventId, rows.map(r => r.id)))
    .orderBy(asc(disputeRecords.id));
  const disputed = [...new Set(records.map(r => r.outcomeEventId))];
  const keys = disputed.length
    ? await db
        .select({
          id: outcomeEvents.id,
          signedEvent: outcomeEvents.signedEvent,
          receipt: outcomeEvents.receipt,
        })
        .from(outcomeEvents)
        .where(inArray(outcomeEvents.id, disputed))
    : [];
  return rows.map(row => {
    const keyed = keys.find(k => k.id === row.id);
    return {
      ...row,
      disputeRecords: records.filter(r => r.outcomeEventId === row.id),
      ...(keyed ? { signedEvent: keyed.signedEvent, receipt: keyed.receipt } : {}),
    };
  });
}

// A stored line with what its states depend on (server/lineState.ts),
// including the subject's disputes on it.
export async function getOutcomeLine(
  furnisherId: string,
  eventId: string
): Promise<Line | undefined> {
  const db = await requireDb();
  const [row] = await db
    .select(LINE_COLUMNS)
    .from(outcomeEvents)
    .where(
      and(
        eq(outcomeEvents.furnisherId, furnisherId),
        eq(outcomeEvents.eventId, eventId)
      )
    );
  return row && row.furnisherId === furnisherId && row.eventId === eventId
    ? (await withDisputeRecords([row]))[0]
    : undefined;
}

// The same furnisher's lines whose relation points at this event, with when
// CounterAudit sealed each (a subject dispute's deadline compares with it).
export async function findRelatingOutcomeLines(
  furnisherId: string,
  eventId: string
): Promise<Line[]> {
  const db = await requireDb();
  const rows = await db
    .select({ ...LINE_COLUMNS, caCreatedAt: outcomeEvents.caCreatedAt })
    .from(outcomeEvents)
    .where(
      and(
        eq(outcomeEvents.furnisherId, furnisherId),
        eq(outcomeEvents.relationTargetEventId, eventId)
      )
    );
  return rows.filter(
    row =>
      row.furnisherId === furnisherId && row.relationTargetEventId === eventId
  );
}

export async function setOutcomeEventDisplayState(
  id: number,
  displayState: DisplayState
): Promise<void> {
  const db = await requireDb();
  await db
    .update(outcomeEvents)
    .set({ displayState })
    .where(eq(outcomeEvents.id, id));
}

// Another stored line that claims the same settlement log, if any.
export async function findOtherOutcomeEventWithEvidence(
  evidenceKey: string,
  furnisherId: string,
  eventId: string
): Promise<Line | undefined> {
  const db = await requireDb();
  const [row] = await db
    .select(LINE_COLUMNS)
    .from(outcomeEvents)
    .where(
      and(
        eq(outcomeEvents.evidenceKey, evidenceKey),
        or(
          ne(outcomeEvents.furnisherId, furnisherId),
          ne(outcomeEvents.eventId, eventId)
        )
      )
    )
    .limit(1);
  return row;
}

// Hands a line's settlement claim on, for a line that corrects or supersedes
// it (lineState takesOverClaim). Only clears the claim it was given.
export async function releaseEvidenceClaim(
  id: number,
  evidenceKey: string
): Promise<void> {
  const db = await requireDb();
  await db
    .update(outcomeEvents)
    .set({ evidenceKey: null })
    .where(
      and(eq(outcomeEvents.id, id), eq(outcomeEvents.evidenceKey, evidenceKey))
    );
}

// Records a later evidence check (server/evidence.ts).
export async function updateOutcomeEventEvidence(
  id: number,
  evidence: Pick<
    InsertOutcomeEvent,
    "evidenceStatus" | "evidenceResult" | "evidenceCheckedAt" | "evidenceKey"
  >
): Promise<void> {
  const db = await requireDb();
  await db.update(outcomeEvents).set(evidence).where(eq(outcomeEvents.id, id));
}

// Every stored line, with what the review queue shows (pnpm review) and the
// subject's disputes on it.
export async function listOutcomeLines() {
  const db = await requireDb();
  return withDisputeRecords(
    await db
      .select({
        ...LINE_COLUMNS,
        outcome: outcomeEvents.outcome,
        expiredAt: outcomeEvents.expiredAt,
      })
      .from(outcomeEvents)
      .orderBy(asc(outcomeEvents.id))
  );
}

// Every stored line, with what pnpm lines expire needs to judge its source
// (server/lineExpiry.ts), and the subject's disputes on it, erased with it.
export async function listExpiryLines() {
  const db = await requireDb();
  return withDisputeRecords(
    await db
      .select({
        ...LINE_COLUMNS,
        outcome: outcomeEvents.outcome,
        caCreatedAt: outcomeEvents.caCreatedAt,
        packetId: outcomeEvents.packetId,
        entryHash: outcomeEvents.entryHash,
        sequence: outcomeEvents.sequence,
        expiredAt: outcomeEvents.expiredAt,
      })
      .from(outcomeEvents)
      .orderBy(asc(outcomeEvents.id))
  );
}

// Each line's evidence result as stored, for pnpm lines seal-evidence (server/evidenceBackfill.ts).
export async function listEvidenceLines() {
  const db = await requireDb();
  return db
    .select({
      id: outcomeEvents.id,
      furnisherId: outcomeEvents.furnisherId,
      eventId: outcomeEvents.eventId,
      signedEventHash: outcomeEvents.signedEventHash,
      evidenceResult: outcomeEvents.evidenceResult,
      evidenceCheckedAt: outcomeEvents.evidenceCheckedAt,
      expiredAt: outcomeEvents.expiredAt,
    })
    .from(outcomeEvents)
    .orderBy(asc(outcomeEvents.id));
}

// Erases what a line says once its source has expired, and marks when. Only a
// row not erased already, so a second run changes nothing.
export async function eraseOutcomeEventContent(
  id: number,
  columns: Partial<InsertOutcomeEvent> & { expiredAt: Date }
): Promise<boolean> {
  const db = await requireDb();
  const [result] = await db
    .update(outcomeEvents)
    .set(columns)
    .where(and(eq(outcomeEvents.id, id), isNull(outcomeEvents.expiredAt)));
  return result.affectedRows === 1;
}

// Every stored line with its signed event, which an agent's file reads it
// from (server/agentFile.ts), and the subject's disputes on it.
export async function listFileLines() {
  const db = await requireDb();
  return withDisputeRecords(
    await db
      .select({
        ...LINE_COLUMNS,
        outcome: outcomeEvents.outcome,
        occurredAt: outcomeEvents.occurredAt,
        receivedAt: outcomeEvents.receivedAt,
        caCreatedAt: outcomeEvents.caCreatedAt,
        packetId: outcomeEvents.packetId,
        entryHash: outcomeEvents.entryHash,
        sequence: outcomeEvents.sequence,
        signedEvent: outcomeEvents.signedEvent,
        expiredAt: outcomeEvents.expiredAt,
      })
      .from(outcomeEvents)
      .orderBy(asc(outcomeEvents.id))
  );
}

const DISPUTE_LINE_COLUMNS = {
  ...LINE_COLUMNS,
  caCreatedAt: outcomeEvents.caCreatedAt,
  signedEvent: outcomeEvents.signedEvent,
  receipt: outcomeEvents.receipt,
  expiredAt: outcomeEvents.expiredAt,
};

// A line as pnpm dispute submit checks a record against it: what its states
// depend on, its signed event and receipt (the key that signed it), and its
// disputes. Matched exactly, as getOutcomeLine does.
export async function findDisputeLine(furnisherId: string, eventId: string) {
  const db = await requireDb();
  const [row] = await db
    .select(DISPUTE_LINE_COLUMNS)
    .from(outcomeEvents)
    .where(
      and(
        eq(outcomeEvents.furnisherId, furnisherId),
        eq(outcomeEvents.eventId, eventId)
      )
    );
  return row && row.furnisherId === furnisherId && row.eventId === eventId
    ? (await withDisputeRecords([row]))[0]
    : undefined;
}

// The same, by the line's id, as a dispute record names it.
export async function getDisputeLine(id: number) {
  const db = await requireDb();
  const [row] = await db
    .select(DISPUTE_LINE_COLUMNS)
    .from(outcomeEvents)
    .where(eq(outcomeEvents.id, id));
  return row ? (await withDisputeRecords([row]))[0] : undefined;
}

// Every stored record of one subject dispute, in the order they were stored.
export async function listDisputeRecords(
  disputeId: string
): Promise<DisputeRecordRow[]> {
  const db = await requireDb();
  return db
    .select()
    .from(disputeRecords)
    .where(eq(disputeRecords.disputeId, disputeId))
    .orderBy(asc(disputeRecords.id));
}

// Erases what a line's dispute records say about the subject once the line has
// expired with its source (server/lineExpiry.ts). Returns how many rows changed.
export async function eraseDisputeRecordContent(
  outcomeEventId: number,
  columns: Partial<InsertDisputeRecord>
): Promise<number> {
  const db = await requireDb();
  const [result] = await db
    .update(disputeRecords)
    .set(columns)
    .where(
      and(
        eq(disputeRecords.outcomeEventId, outcomeEventId),
        isNotNull(disputeRecords.record)
      )
    );
  return result.affectedRows;
}

// Every stored dispute record, with the line it is stored on, so a sync can hold each one to the
// record CounterAudit sealed and store each sealed record once.
export async function listStoredDisputes() {
  const db = await requireDb();
  return db
    .select({
      packetId: disputeRecords.packetId,
      disputeId: disputeRecords.disputeId,
      kind: disputeRecords.kind,
      outcomeEventId: disputeRecords.outcomeEventId,
      record: disputeRecords.record,
      sequence: disputeRecords.sequence,
      sealedAt: disputeRecords.sealedAt,
      lineFurnisherId: outcomeEvents.furnisherId,
      lineEventId: outcomeEvents.eventId,
      lineSignedEventHash: outcomeEvents.signedEventHash,
      lineExpiredAt: outcomeEvents.expiredAt,
    })
    .from(disputeRecords)
    .leftJoin(outcomeEvents, eq(outcomeEvents.id, disputeRecords.outcomeEventId))
    .orderBy(asc(disputeRecords.id));
}

// Stores a sealed dispute record. Returns false when its packet is stored already.
export async function insertDisputeRecord(
  row: InsertDisputeRecord
): Promise<boolean> {
  const db = await requireDb();
  try {
    await db.insert(disputeRecords).values(row);
    return true;
  } catch (error) {
    const { code, cause } = error as { code?: string; cause?: { code?: string } };
    if ((code ?? cause?.code) !== "ER_DUP_ENTRY") throw error;
    return false;
  }
}

// The last pnpm review sync, or undefined before the first.
export async function getReviewLogSync(): Promise<ReviewLogSyncRow | undefined> {
  const db = await requireDb();
  const [row] = await db.select().from(reviewLogSync).where(eq(reviewLogSync.id, 1));
  return row;
}

// Records a pnpm review sync. A sync that stopped keeps the last success; one whose listing did
// not finish keeps the last complete count.
export async function recordReviewLogSync(sync: {
  at: Date;
  problem: string | null;
  listedCount: number | null;
}): Promise<void> {
  const db = await requireDb();
  const set = {
    lastAttemptAt: sync.at,
    problem: sync.problem ? sync.problem.slice(0, 500) : null,
    ...(sync.problem ? {} : { lastSuccessAt: sync.at }),
    ...(sync.listedCount === null ? {} : { listedCount: sync.listedCount, listedAt: sync.at }),
  };
  await db.insert(reviewLogSync).values({ id: 1, ...set }).onDuplicateKeyUpdate({ set });
}

// The newest signed checkpoint a read of the review log has reached, or null before the first.
export async function getReviewLogHead(): Promise<{ sequence: number; entryHash: string } | null> {
  const row = await getReviewLogSync();
  if (!row || row.checkpointSequence === null || row.checkpointEntryHash === null) return null;
  return { sequence: row.checkpointSequence, entryHash: row.checkpointEntryHash };
}

// Records a signed checkpoint a read reached, if it is newer than the one recorded. Never moves the
// recorded one back: the read that reached it has already checked it is not below it. Only for the
// organization the copy holds, so a read overtaken by pnpm review move changes nothing. With none
// recorded yet, only from a read that reached the whole log: one that stopped may be of another's.
export async function recordReviewLogCheckpoint(checkpoint: {
  sequence: number;
  entryHash: string;
  issuedAt: Date;
}, at: Date, read: { orgId: string; whole: boolean }): Promise<void> {
  const db = await requireDb();
  await db
    .insert(reviewLogSync)
    .values({ id: 1, lastAttemptAt: at })
    .onDuplicateKeyUpdate({ set: { id: sql`${reviewLogSync.id}` } });
  await db
    .update(reviewLogSync)
    .set({
      checkpointSequence: checkpoint.sequence,
      checkpointEntryHash: checkpoint.entryHash,
      checkpointIssuedAt: checkpoint.issuedAt,
    })
    .where(
      and(
        eq(reviewLogSync.id, 1),
        or(isNull(reviewLogSync.checkpointSequence), lt(reviewLogSync.checkpointSequence, checkpoint.sequence)),
        read.whole
          ? or(isNull(reviewLogSync.orgId), eq(reviewLogSync.orgId, read.orgId))
          : eq(reviewLogSync.orgId, read.orgId)
      )
    );
}

// Records whose log the copy holds, the first time a read reaches the whole of it. Never changes
// one already recorded: only moveReviewLog does.
export async function bindReviewLogOrg(orgId: string, at: Date): Promise<void> {
  const db = await requireDb();
  await db
    .insert(reviewLogSync)
    .values({ id: 1, lastAttemptAt: at })
    .onDuplicateKeyUpdate({ set: { id: sql`${reviewLogSync.id}` } });
  await db
    .update(reviewLogSync)
    .set({ orgId })
    .where(and(eq(reviewLogSync.id, 1), isNull(reviewLogSync.orgId)));
}

// The head the copy had reached when it last left this organization, or null if it never did.
export async function getReviewLogMoveHead(orgId: string): Promise<{ sequence: number; entryHash: string } | null> {
  const db = await requireDb();
  const [left] = await db
    .select()
    .from(reviewLogMoves)
    .where(eq(reviewLogMoves.fromOrgId, orgId))
    .orderBy(desc(reviewLogMoves.id))
    .limit(1);
  if (!left || left.fromCheckpointSequence === null || left.fromCheckpointEntryHash === null) return null;
  return { sequence: left.fromCheckpointSequence, entryHash: left.fromCheckpointEntryHash };
}

// Replaces the copy with another organization's whole log, all at once (pnpm review move, which
// checks that it may, against what `expected` says the copy held). Refuses if the copy has changed
// since: the sync row's lock keeps a read's writes out until this is done. What it held is noted in
// review_log_moves; CounterAudit keeps the packets.
export async function moveReviewLog(move: {
  expected: { orgId: string | null; packets: number };
  toOrgId: string;
  rows: InsertReviewLogRecord[];
  checkpoint: { sequence: number; entryHash: string; issuedAt: Date } | null;
  pinnedGenesis: string | null;
  at: Date;
}): Promise<void> {
  const db = await requireDb();
  await db.transaction(async tx => {
    await tx
      .insert(reviewLogSync)
      .values({ id: 1, lastAttemptAt: move.at })
      .onDuplicateKeyUpdate({ set: { id: sql`${reviewLogSync.id}` } });
    const [sync] = await tx.select().from(reviewLogSync).where(eq(reviewLogSync.id, 1)).for("update");
    const [held] = await tx.select({ packets: sql<number>`count(*)` }).from(reviewLogRecords);
    if (sync.orgId !== move.expected.orgId || Number(held.packets) !== move.expected.packets) {
      throw new Error("the Bureau's copy of the review log changed while this ran");
    }
    await tx.insert(reviewLogMoves).values({
      fromOrgId: sync?.orgId ?? null,
      toOrgId: move.toOrgId,
      fromPackets: Number(held.packets),
      fromCheckpointSequence: sync?.checkpointSequence ?? null,
      fromCheckpointEntryHash: sync?.checkpointEntryHash ?? null,
      pinnedGenesis: move.pinnedGenesis,
      movedAt: move.at,
    });
    await tx.delete(reviewLogRecords);
    for (const row of move.rows) await tx.insert(reviewLogRecords).values(row);
    const set = {
      orgId: move.toOrgId,
      lastAttemptAt: move.at,
      lastSuccessAt: move.at,
      listedCount: move.rows.length,
      listedAt: move.at,
      problem: null,
      checkpointSequence: move.checkpoint?.sequence ?? null,
      checkpointEntryHash: move.checkpoint?.entryHash ?? null,
      checkpointIssuedAt: move.checkpoint?.issuedAt ?? null,
    };
    await tx.insert(reviewLogSync).values({ id: 1, ...set }).onDuplicateKeyUpdate({ set });
  });
}

// The review log's packets, in sequence order (server/reviewLog.ts).
export async function listReviewLogRecords(): Promise<ReviewLogRecordRow[]> {
  const db = await requireDb();
  return db.select().from(reviewLogRecords).orderBy(asc(reviewLogRecords.sequence));
}

// Stores packets read from this organization's review log. A packet already stored is left as it
// was. Refuses if the copy has moved to another organization since the read began: pnpm review
// move takes the same lock.
export async function insertReviewLogRecords(rows: InsertReviewLogRecord[], orgId: string): Promise<number> {
  if (rows.length === 0) return 0;
  const db = await requireDb();
  return db.transaction(async tx => {
    await tx
      .insert(reviewLogSync)
      .values({ id: 1, lastAttemptAt: rows[0].readAt })
      .onDuplicateKeyUpdate({ set: { id: sql`${reviewLogSync.id}` } });
    const [sync] = await tx
      .select({ orgId: reviewLogSync.orgId })
      .from(reviewLogSync)
      .where(eq(reviewLogSync.id, 1))
      .for("update");
    if (sync?.orgId && sync.orgId !== orgId) {
      throw new Error(`the Bureau's copy of the review log moved to organization ${sync.orgId} during this read`);
    }
    let added = 0;
    for (const row of rows) {
      try {
        await tx.insert(reviewLogRecords).values(row);
        added++;
      } catch (error) {
        const { code, cause } = error as { code?: string; cause?: { code?: string } };
        if ((code ?? cause?.code) !== "ER_DUP_ENTRY") throw error;
      }
    }
    return added;
  });
}
