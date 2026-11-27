import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class LocalJobs {
    constructor(path) {
        if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`PRAGMA busy_timeout = 1500;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS jobs (
                id INTEGER PRIMARY KEY,
                source_message_id TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('ingest', 'reply', 'sync')),
                payload TEXT NOT NULL,
                request_token TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'pending',
                tries INTEGER NOT NULL DEFAULT 0,
                first_attempt_at INTEGER,
                next_attempt_at INTEGER NOT NULL,
                lock_token TEXT,
                lock_until INTEGER,
                last_error TEXT,
                outcome_ref TEXT,
                UNIQUE (source_message_id, kind)
            );
            CREATE INDEX IF NOT EXISTS jobs_due ON jobs (state, next_attempt_at, id);`);
    }

    enqueue(messageId, kind, payload) {
        this.db.prepare(`INSERT INTO jobs (source_message_id, kind, payload, request_token, next_attempt_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT (source_message_id, kind) DO NOTHING`)
            .run(messageId, kind, JSON.stringify(payload), randomUUID(), Date.now());
    }

    claim() {
        const now = Date.now();
        const job = this.db.prepare(`UPDATE jobs SET lock_token = $token, lock_until = $until,
                first_attempt_at = COALESCE(first_attempt_at, $now), tries = tries + 1
            WHERE id = (
                SELECT id FROM jobs WHERE state = 'pending' AND next_attempt_at <= $now
                    AND (lock_until IS NULL OR lock_until <= $now)
                ORDER BY next_attempt_at, id LIMIT 1
            ) RETURNING *, CAST(($now - first_attempt_at) / 1000 AS INTEGER) AS age_seconds`)
            .get({ $token: randomUUID(), $until: now + 120_000, $now: now });
        return job || null;
    }

    transaction(action) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = action();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    finish(job, reference) {
        const change = this.db.prepare(`UPDATE jobs SET state = 'done', outcome_ref = ?,
                last_error = NULL, lock_token = NULL, lock_until = NULL
            WHERE id = ? AND lock_token = ? AND state = 'pending'`)
            .run(reference, job.id, job.lock_token);
        if (!change.changes) throw Object.assign(new Error('JOB_LEASE_LOST'), { code: 'JOB_LEASE_LOST' });
    }

    fail(job, code, delaySeconds) {
        this.db.prepare(`UPDATE jobs SET state = ?, last_error = ?,
                lock_token = NULL, lock_until = NULL, next_attempt_at = ?
            WHERE id = ? AND lock_token = ? AND state = 'pending'`)
            .run(delaySeconds === null ? 'failed' : 'pending', code,
                Date.now() + (delaySeconds ?? 0) * 1000, job.id, job.lock_token);
    }

    list() {
        return this.db.prepare(`SELECT id, kind, state, source_message_id, tries, last_error,
            datetime(next_attempt_at / 1000, 'unixepoch') AS next_attempt_at_utc
            FROM jobs WHERE state <> 'done' ORDER BY state = 'failed' DESC, next_attempt_at, id LIMIT 50`).all();
    }

    retry(id, confirmedMissingReply) {
        const result = this.db.prepare(`UPDATE jobs SET state = 'pending', next_attempt_at = ?,
            first_attempt_at = NULL, tries = 0, last_error = NULL
            WHERE id = ? AND state = 'failed' AND (kind <> 'reply' OR ? = 1)`)
            .run(Date.now(), id, Number(confirmedMissingReply));
        return Boolean(result.changes);
    }

    close() {
        this.db.close();
    }
}
