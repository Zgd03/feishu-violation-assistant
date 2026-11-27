import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, EventDispatcher } from '@larksuiteoapi/node-sdk';
import { parseIdMappings } from '../src/config.js';
import { FeishuGateway } from '../src/feishu.js';
import { parseViolationMessage } from '../src/parser.js';
import { eventReceiver, processJob, resolveReport } from '../src/service.js';
import { body, botOpenId, chatId, event, merchant } from './fixture.js';

const silent = () => {};

test('parses the supplied template and rejects missing or conflicting fields', () => {
    const notice = parseViolationMessage(event().message);
    assert.equal(notice.valid, true);
    assert.equal(notice.merchant_id, '10001');
    assert.equal(notice.publisher_id, '20001');
    assert.equal(notice.violation_date, null);
    assert.equal(notice.violation_type, 'brand_bidding');
    assert.equal(notice.requested_action, '暂停这个媒体的链接，并让媒体下架广告。');
    assert.equal(notice.source_text, body);
    const bad = parseViolationMessage(event('om_bad', `${body.replace('站点：30001', '')}\n商家ID：7`).message);
    assert.equal(bad.valid, false);
    assert.match(bad.errors.join(' '), /站点/);
    assert.match(bad.errors.join(' '), /出现不同的值/);
});

test('parses AD hijacking and keeps an action-only notice unclassified', () => {
    const description = 'Brand bidding违规，辛苦暂停这个媒体的链接，并让媒体下架广告。';
    const action = '暂停这个媒体的链接，并让媒体下架广告';
    const parse = text => parseViolationMessage(event('om_ad_hijacking', body.replace(description, text)).message);

    const inferred = parse(`AD hijacking违规，辛苦${action}`);
    assert.equal(inferred.valid, true);
    assert.equal(inferred.violation_type, 'ad_hijacking');
    assert.equal(inferred.violation_detail, `AD hijacking违规，辛苦${action}`);
    assert.equal(inferred.requested_action, action);

    const explicit = parse(`违规类型：AD_HIJACKING\nAD hijacking违规，辛苦${action}\n处理要求：复核投放`);
    assert.equal(explicit.violation_type, 'ad_hijacking');
    assert.equal(explicit.requested_action, '复核投放');

    const actionOnly = parse(`辛苦${action}`);
    assert.equal(actionOnly.violation_type, null);
    assert.equal(actionOnly.requested_action, action);
    assert.equal(parse('发现链接跳转异常').requested_action, null);
    assert.equal(parse('违规类型：其他违规').violation_type, '其他违规');
});

test('defaults the violation date to the Feishu send date in Hong Kong', () => {
    const create_time = String(Date.parse('2026-11-25T16:02:01.123Z'));
    const parse = text => parseViolationMessage({ ...event('om_sent_date', text).message, create_time });

    assert.equal(parse(body).violation_date, '2026-11-26');
    assert.equal(parse(`${body}\n违规日期：2026-11-24`).violation_date, '2026-11-24');
    const invalid = parse(`${body}\n违规日期：2026-11-31`);
    assert.equal(invalid.valid, false);
    assert.match(invalid.errors.join(' '), /违规日期/);
    assert.equal(parseViolationMessage({ ...event().message, create_time: 'invalid' }).violation_date, null);
});

test('queues only an allowed group notice that actually mentions the bot', async () => {
    const messages = [];
    const receive = eventReceiver({
        store: { enqueueNotice: async notice => messages.push(notice) },
        botOpenId, allowedChats: new Set([chatId]), log: silent,
    });
    const otherGroup = event('om_other_group');
    otherGroup.message.chat_id = 'oc_other';
    const otherMention = event('om_other_mention');
    otherMention.message.mentions[0].id.open_id = 'ou_someone_else';
    await receive(otherGroup);
    await receive(otherMention);
    await receive(event('om_other_body', '不相关消息'));
    await receive({ event: event() });
    assert.deepEqual(messages.map(message => message.source_message_id), ['om_violation_test']);
});

test('uses an explicit network mapping and rejects a wrong internal ID/name pair', async () => {
    const notice = parseViolationMessage(event().message);
    const names = { publisher_name: 'canonical publisher', merchant_name: merchant };
    const store = { lookupEntities: async () => names };
    const rejected = await resolveReport(store, notice, new Map());
    assert.match(rejected.errors.join(' '), /内部媒体名称不匹配/);
    const mappings = parseIdMappings({ impact: { publishers: { '20001': '999' } } });
    const resolved = await resolveReport(store, notice, mappings);
    assert.equal(resolved.report.publisher_id, 999);
    assert.equal(resolved.report.publisher_name, 'canonical publisher');
    assert.equal(resolved.report.merchant_id, 10001);
});

test('reconciles a lost Base create response without adding another row', async () => {
    const report = { id: '9007199254740993', source_message_id: 'om_replayed' };
    let existing = null;
    let creates = 0;
    let updates = 0;
    const records = {
        search: async ({ data }) => {
            assert.deepEqual(data.filter.conditions[0], { field_name: '来源消息 ID', operator: 'is', value: [report.source_message_id] });
            return { code: 0, data: { items: existing ? [{ record_id: existing }] : [] } };
        },
        create: async ({ params, data }) => {
            assert.equal(params.client_token, 'stable-token');
            assert.equal(data.fields['数据库记录 ID'], report.id);
            assert.equal(data.fields['来源消息 ID'], report.source_message_id);
            creates++;
            existing = 'rec_recovered';
            throw Object.assign(new Error('network timeout'), { code: 'ECONNABORTED' });
        },
        update: async ({ path }) => {
            assert.equal(path.record_id, existing);
            updates++;
            return { code: 0 };
        },
    };
    const gateway = new FeishuGateway({ bitable: { v1: { appTableRecord: records } } }, { appToken: 'base', tableId: 'tbl' });
    await assert.rejects(gateway.sync(report, 'stable-token'), /FEISHU_BASE_CREATE_ECONNABORTED/);
    assert.equal(await gateway.sync(report, 'stable-token'), 'rec_recovered');
    assert.equal(creates, 1);
    assert.equal(updates, 1);
});

test('an ambiguous reply outside the time window is held for manual verification', async () => {
    const failures = [];
    await processJob({
        store: { fail: async (_job, code, delay) => failures.push([code, delay]) },
        feishu: { reply: () => assert.fail('expired reply should not be sent') },
        log: silent,
    }, { kind: 'reply', payload: '{"text":"已入库 #1"}', age_seconds: 4_000 });
    assert.deepEqual(failures, [['REPLY_WINDOW_EXPIRED', null]]);
});

test('the installed SDK dispatches a v2 event and calls the expected OpenAPI endpoints', async () => {
    const notices = [];
    const logger = { error: silent, warn: silent, info: silent, debug: silent, trace: silent };
    const dispatcher = new EventDispatcher({ logger }).register({
        'im.message.receive_v1': eventReceiver({
            store: { enqueueNotice: async notice => notices.push(notice) },
            botOpenId, allowedChats: new Set([chatId]), log: silent,
        }),
    });
    await dispatcher.invoke({ schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: event() }, { needCheck: false });
    assert.equal(notices[0].source_message_id, 'om_violation_test');

    const requests = [];
    async function request(options) {
        const path = new URL(options.url).pathname;
        if (path.endsWith('/tenant_access_token/internal')) {
            return { code: 0, tenant_access_token: 'mock-token', expire: 7200 };
        }
        requests.push({ path, ...options });
        if (path.endsWith('/bot/v3/info')) return { code: 0, bot: { open_id: botOpenId } };
        if (path.endsWith('/reply')) return { code: 0, data: { message_id: 'om_reply' } };
        if (path.endsWith('/search')) return { code: 0, data: { items: [] } };
        if (path.endsWith('/records')) return { code: 0, data: { record: { record_id: 'rec_created' } } };
        assert.fail(`unexpected SDK path ${path}`);
    }
    const httpInstance = { request, post: (url, data) => request({ url, data, method: 'POST' }) };
    const client = new Client({ appId: 'cli_unit_test', appSecret: 'unit-test-only', httpInstance, logger });
    const gateway = new FeishuGateway(client, { appToken: 'base_value', tableId: 'tbl_value' });
    const uuid = 'a0d69e20-1dd1-458b-8525-dfeca4015204';
    assert.equal(await gateway.getBotOpenId(), botOpenId);
    assert.equal(await gateway.reply('om_violation_test', '已入库 #8', uuid), 'om_reply');
    assert.equal(await gateway.sync({ id: '8', source_message_id: 'om_violation_test' }, uuid), 'rec_created');
    assert.deepEqual(requests.map(request => request.path), [
        '/open-apis/bot/v3/info', '/open-apis/im/v1/messages/om_violation_test/reply',
        '/open-apis/bitable/v1/apps/base_value/tables/tbl_value/records/search',
        '/open-apis/bitable/v1/apps/base_value/tables/tbl_value/records',
    ]);
    assert.equal(requests[1].data.uuid, uuid);
    assert.equal(JSON.parse(requests[1].data.content).text, '已入库 #8');
    assert.equal(requests[3].params.client_token, uuid);
});
