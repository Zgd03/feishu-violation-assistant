import * as Lark from '@larksuiteoapi/node-sdk';
import { JobError, errorCode } from './store.js';

const sourceMessageField = '来源消息 ID';
const baseFields = {
    '数据库记录 ID': 'id',
    [sourceMessageField]: 'source_message_id',
    '媒体 ID': 'publisher_id',
    '媒体名称': 'publisher_name',
    '商家 ID': 'merchant_id',
    '商家名称': 'merchant_name',
    '联盟': 'affiliate_network',
    '站点': 'site_id',
    '违规类型': 'violation_type',
    '违规日期': 'violation_date',
    '违规详情': 'violation_detail',
    '处理要求': 'requested_action',
    '入库时间': 'created_at',
};

// The SDK can log HTTP objects containing credentials. Print service-level status instead.
const sdkLogger = {
    error() {}, warn() {}, info() {}, debug() {}, trace() {},
};

async function callApi(operation, request) {
    let response;
    try {
        response = await request();
    } catch (error) {
        const code = error.response?.data?.code || error.response?.status || errorCode(error);
        throw new JobError(`FEISHU_${operation}_${errorCode({ code })}`);
    }
    if (response?.code !== 0) {
        throw new JobError(`FEISHU_${operation}_${errorCode({ code: response?.code })}`);
    }
    return response;
}

export function makeFeishuClient(credentials) {
    Lark.defaultHttpInstance.defaults.timeout = 12_000;
    return new Lark.Client({ ...credentials, logger: sdkLogger });
}

export function makeEventClient(credentials, onMessage, lifecycle) {
    const client = new Lark.WSClient({
        ...credentials,
        logger: sdkLogger,
        handshakeTimeoutMs: 15_000,
        ...lifecycle,
    });
    const dispatcher = new Lark.EventDispatcher({ logger: sdkLogger }).register({
        'im.message.receive_v1': onMessage,
    });
    return { start: () => client.start({ eventDispatcher: dispatcher }), close: () => client.close({ force: true }) };
}

export class FeishuGateway {
    constructor(client, base = null) {
        this.client = client;
        this.base = base && { app_token: base.appToken, table_id: base.tableId };
    }

    async getBotOpenId() {
        const response = await callApi('BOT', () => this.client.request({
            url: '/open-apis/bot/v3/info', method: 'GET',
        }));
        if (!response.bot?.open_id) throw new JobError('FEISHU_BOT_OPEN_ID_MISSING');
        return response.bot.open_id;
    }

    async reply(messageId, text, uuid) {
        const response = await callApi('REPLY', () => this.client.im.v1.message.reply({
            path: { message_id: messageId },
            data: { msg_type: 'text', content: JSON.stringify({ text }), uuid },
        }));
        if (!response.data?.message_id) throw new JobError('FEISHU_REPLY_ID_MISSING');
        return response.data.message_id;
    }

    async findBaseRecord(sourceMessageId, fieldNames = [sourceMessageField]) {
        const response = await callApi('BASE_SEARCH', () => this.client.bitable.v1.appTableRecord.search({
            path: this.base,
            params: { page_size: 2 },
            data: {
                field_names: fieldNames,
                filter: {
                    conjunction: 'and',
                    conditions: [{ field_name: sourceMessageField, operator: 'is', value: [sourceMessageId] }],
                },
            },
        }));
        const items = response.data?.items || [];
        if (!response.data || !Array.isArray(items)) throw new JobError('FEISHU_BASE_SEARCH_INVALID');
        if (items.length > 1 || response.data.has_more) throw new JobError('FEISHU_BASE_DUPLICATE_ROW', true);
        if (items.length && !items[0].record_id) throw new JobError('FEISHU_BASE_RECORD_ID_MISSING');
        return items[0]?.record_id || null;
    }

    async checkBase() {
        await this.findBaseRecord('om_check_schema', Object.keys(baseFields));
    }

    async sync(report, clientToken) {
        const fields = Object.fromEntries(Object.entries(baseFields).map(([label, column]) => [
            label, String(report[column] ?? ''),
        ]));
        const records = this.client.bitable.v1.appTableRecord;
        const updateRecord = async recordId => {
            await callApi('BASE_UPDATE', () => records.update({
                path: { ...this.base, record_id: recordId }, data: { fields },
            }));
            return recordId;
        };
        if (report.feishu_record_id) {
            try {
                return await updateRecord(report.feishu_record_id);
            } catch (error) {
                if (error.code !== 'FEISHU_BASE_UPDATE_1254043') throw error;
            }
        }
        // Recover a completed Feishu write using the original message when a MySQL ID has been reused.
        const existing = await this.findBaseRecord(report.source_message_id);
        if (existing) {
            return updateRecord(existing);
        }
        const response = await callApi('BASE_CREATE', () => records.create({
            path: this.base, params: { client_token: clientToken }, data: { fields },
        }));
        if (!response.data?.record?.record_id) throw new JobError('FEISHU_BASE_RECORD_ID_MISSING');
        return response.data.record.record_id;
    }
}
