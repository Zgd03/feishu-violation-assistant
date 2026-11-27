import { LocalJobs } from './local-jobs.js';
import { RANKINGS, REPORTS } from './schema.js';

const putReport = `INSERT INTO ${REPORTS}
    (id, source_message_id, source_chat_id, publisher_id, publisher_name, merchant_id, merchant_name,
     affiliate_network, site_id, violation_type, violation_date, violation_detail, requested_action, source_text)
    SELECT COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    FROM ${REPORTS}`;

export class JobError extends Error {
    constructor(code, permanent = false) {
        super(code);
        this.code = code;
        this.permanent = permanent;
    }
}

export function errorCode(error) {
    const code = String(error?.code || 'UNEXPECTED_ERROR');
    return /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : 'UNEXPECTED_ERROR';
}

export class ViolationStore {
    constructor(pool, { jobsPath = '.data/violation-jobs.sqlite', publisherSource = 'users' } = {}) {
        this.pool = pool;
        this.jobs = new LocalJobs(jobsPath);
        this.publisherQuery = publisherSource === 'rankings'
            ? `SELECT publisher_name FROM ${RANKINGS} WHERE publisher_id = ? ORDER BY id DESC LIMIT 1`
            : 'SELECT user_name FROM cnpscy_user WHERE user_id = ? LIMIT 1';
    }

    enqueueNotice(notice) {
        this.jobs.enqueue(notice.source_message_id, 'ingest', notice);
    }

    claim() {
        return this.jobs.claim();
    }

    async lookupEntities(publisherId, merchantId) {
        const [rows] = await this.pool.execute(`SELECT
            (${this.publisherQuery}) AS publisher_name,
            (SELECT advert_name FROM cnpscy_advert WHERE advert_id = ? LIMIT 1) AS merchant_name`,
        [publisherId, merchantId]);
        return rows[0];
    }

    async finishIngest(job, { report = null, reply = null } = {}) {
        let id = null;
        let replyText = reply;
        if (report) {
            let duplicateKeyError;
            try {
                await this.pool.execute(putReport, [
                    report.source_message_id, report.source_chat_id,
                    report.publisher_id, report.publisher_name, report.merchant_id, report.merchant_name,
                    report.affiliate_network, report.site_id, report.violation_type, report.violation_date,
                    report.violation_detail, report.requested_action, report.source_text,
                ]);
            } catch (error) {
                if (error.code !== 'ER_DUP_ENTRY') throw error;
                duplicateKeyError = error;
            }
            const [rows] = await this.pool.execute(`SELECT CAST(id AS CHAR) AS id
                FROM ${REPORTS} WHERE source_message_id = ?`, [job.source_message_id]);
            // A replay finds the same message; a conflicting ID from another writer is retried.
            if (!rows.length) throw duplicateKeyError || new JobError('REPORT_ID_MISSING');
            id = rows[0].id;
            replyText = `已入库 #${id}`;
        }
        this.jobs.transaction(() => {
            this.jobs.finish(job, id);
            if (replyText) this.jobs.enqueue(job.source_message_id, 'reply', { text: replyText });
            if (id) this.jobs.enqueue(job.source_message_id, 'sync', {});
        });
        return id;
    }

    async getReport(sourceMessageId) {
        const [rows] = await this.pool.execute(`SELECT CAST(id AS CHAR) AS id,
            publisher_id, publisher_name, merchant_id, merchant_name, affiliate_network, site_id,
            violation_type, violation_date, violation_detail, requested_action, created_at,
            source_message_id, feishu_record_id FROM ${REPORTS} WHERE source_message_id = ?`, [sourceMessageId]);
        return rows[0] || null;
    }

    async finishSync(job, violationId, recordId) {
        const [updated] = await this.pool.execute(`UPDATE ${REPORTS} SET feishu_record_id = ?
            WHERE id = ? AND source_message_id = ?`, [recordId, violationId, job.source_message_id]);
        if (!updated.affectedRows) throw new JobError('REPORT_NOT_FOUND', true);
        this.jobs.finish(job, recordId);
    }

    finishReply(job, replyMessageId) {
        this.jobs.finish(job, replyMessageId);
    }

    fail(job, code, delaySeconds) {
        this.jobs.fail(job, code, delaySeconds);
    }

    listJobs() {
        return this.jobs.list();
    }

    retryJob(id, confirmedMissingReply) {
        return this.jobs.retry(id, confirmedMissingReply);
    }

    close() {
        this.jobs.close();
    }
}
