import { setTimeout as sleep } from 'node:timers/promises';
import { CHAT_ID, MESSAGE_ID, normalizeName, parseInternalId } from './config.js';
import { parseViolationMessage } from './parser.js';
import { JobError, errorCode } from './store.js';

const retryDelays = [5, 20, 60, 180, 600, 900, 1_200];
const replyWindowSeconds = 55 * 60;

export function mentionedGroupMessage(data, botOpenId) {
    const { message, sender } = data?.event ?? data ?? {};
    if (sender?.sender_type !== 'user' || message?.chat_type !== 'group'
        || message.message_type !== 'text' || !MESSAGE_ID.test(message.message_id)
        || !CHAT_ID.test(message.chat_id)) return null;
    return Array.isArray(message.mentions) && message.mentions.some(item => item.id?.open_id === botOpenId)
        ? message : null;
}

export function eventReceiver({ store, botOpenId, allowedChats, log }) {
    return async (data) => {
        const message = mentionedGroupMessage(data, botOpenId);
        if (!message || !allowedChats.has(message.chat_id)) return;
        const notice = parseViolationMessage(message);
        if (!notice.matched) return;
        try {
            await store.enqueueNotice(notice);
            log('notice_received', { messageId: message.message_id });
        } catch (error) {
            log('intake_failed', { messageId: message.message_id, code: errorCode(error) });
            // Keep the event unacknowledged so the SDK can signal that a retry is needed.
            throw new JobError('INTAKE_DATABASE_ERROR');
        }
    };
}

function validateLengths(notice) {
    const errors = [];
    for (const [key, label] of [['site_id', '站点'], ['affiliate_network', '联盟'], ['violation_type', '违规类型']]) {
        if (notice[key] && [...notice[key]].length > 64) errors.push(`${label}最多 64 个字符`);
    }
    for (const [key, label] of [['violation_detail', '违规详情'], ['requested_action', '处理要求']]) {
        if (notice[key] && Buffer.byteLength(notice[key], 'utf8') > 65_535) errors.push(`${label}太长`);
    }
    return errors;
}

export async function resolveReport(store, notice, mappings) {
    const errors = [...notice.errors, ...validateLengths(notice)];
    if (errors.length) return { errors };

    const mapping = mappings.get(normalizeName(notice.affiliate_network));
    const mappedPublisher = mapping?.publishers.get(notice.publisher_id);
    const mappedMerchant = mapping?.merchants.get(notice.merchant_id);
    const publisherId = mappedPublisher ?? parseInternalId(notice.publisher_id);
    const merchantId = mappedMerchant ?? parseInternalId(notice.merchant_id);
    if (publisherId === null) errors.push('违规媒体 ID 需要填写内部编号或配置联盟映射');
    if (merchantId === null) errors.push('商家 ID 需要填写内部编号或配置联盟映射');
    if (errors.length) return { errors };

    const names = await store.lookupEntities(publisherId, merchantId);
    if (!names.publisher_name || (mappedPublisher === undefined
        && normalizeName(names.publisher_name) !== normalizeName(notice.publisher_name))) {
        errors.push('违规媒体 ID 与内部媒体名称不匹配，请核对编号或联盟映射');
    }
    if (!names.merchant_name || (mappedMerchant === undefined
        && normalizeName(names.merchant_name) !== normalizeName(notice.merchant_name))) {
        errors.push('商家 ID 与内部商家名称不匹配，请核对编号或联盟映射');
    }
    if (errors.length) return { errors };
    if ([...names.publisher_name].length > 25 || [...names.merchant_name].length > 100) {
        return { errors: ['内部媒体或商家名称超过违规表字段长度，请联系管理员处理'] };
    }

    return { report: {
        ...notice,
        publisher_id: publisherId, publisher_name: names.publisher_name,
        merchant_id: merchantId, merchant_name: names.merchant_name,
    } };
}

export async function processJob({ store, feishu, mappings, log }, job) {
    try {
        const payload = JSON.parse(job.payload);
        if (job.kind === 'ingest') {
            const { report, errors } = await resolveReport(store, payload, mappings);
            const id = await store.finishIngest(job, {
                report, reply: errors ? `请补充或更正后重新发送\n${errors.join('\n')}` : null,
            });
            log(id ? 'report_committed' : 'notice_rejected', { messageId: job.source_message_id, violationId: id });
        } else if (job.kind === 'reply') {
            if (Number(job.age_seconds) >= replyWindowSeconds) throw new JobError('REPLY_WINDOW_EXPIRED', true);
            const replyId = await feishu.reply(job.source_message_id, payload.text, job.request_token);
            await store.finishReply(job, replyId);
            log('reply_sent', { messageId: job.source_message_id });
        } else if (job.kind === 'sync') {
            const report = await store.getReport(job.source_message_id);
            if (!report) throw new JobError('REPORT_NOT_FOUND', true);
            const recordId = await feishu.sync(report, job.request_token);
            await store.finishSync(job, report.id, recordId);
            log('base_synced', { violationId: report.id });
        } else {
            throw new JobError('JOB_KIND_UNKNOWN', true);
        }
    } catch (error) {
        const code = errorCode(error);
        const delay = error.permanent ? null : (retryDelays[job.tries - 1] ?? null);
        await store.fail(job, code, delay);
        log(delay === null ? 'job_failed' : 'job_retry_scheduled', {
            jobId: job.id, kind: job.kind, attempt: job.tries, code,
        });
    }
}

export async function runWorker(context, signal) {
    while (!signal.aborted) {
        let delay = 900;
        try {
            const job = await context.store.claim();
            if (job) {
                await processJob(context, job);
                continue;
            }
        } catch (error) {
            context.log('worker_database_error', { code: errorCode(error) });
            delay = 3_000;
        }
        await sleep(delay, undefined, { signal }).catch((error) => {
            if (error.name !== 'AbortError') throw error;
        });
    }
}
