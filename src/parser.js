const violationTypeCodes = new Map([
    ['brand bidding', 'brand_bidding'],
    ['ad hijacking', 'ad_hijacking'],
]);

const requestPrefix = /^(?:辛苦|麻烦|请(?:帮忙)?)\s*/u;
const actionVerb = /^(?:暂停|停止|下架|撤下|移除|禁用)/u;
const sendDateFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

export function messageSendDate(createTime) {
    const timestamp = typeof createTime === 'string' && /^\d+$/.test(createTime)
        ? Number(createTime) : createTime;
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return null;

    const parts = Object.fromEntries(sendDateFormatter.formatToParts(date).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
}

function violationTypeCode(label) {
    const normalized = label.trim().replace(/\s*违规$/u, '').toLowerCase().replace(/[\s_-]+/g, ' ');
    return violationTypeCodes.get(normalized);
}

export function parseViolationMessage(message) {
    if (!message || message.chat_type !== 'group' || message.message_type !== 'text') {
        return { matched: false };
    }

    let content;
    try {
        content = typeof message.content === 'string'
            ? JSON.parse(message.content)
            : message.content;
    } catch (error) {
        return { matched: false, error: '无法解析飞书消息内容' };
    }
    if (!content || typeof content.text !== 'string') return { matched: false };

    const sourceText = content.text;
    let text = sourceText;
    for (const mention of message.mentions || []) {
        if (mention.key) text = text.split(mention.key).join('');
    }

    const lines = text.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
    if (lines[0] !== '媒体违规通知') return { matched: false };

    const labels = {
        '商家': 'merchant_name',
        '商家名称': 'merchant_name',
        'ID': 'merchant_id',
        '商家ID': 'merchant_id',
        '联盟': 'affiliate_network',
        '违规媒体': 'publisher_name',
        '违规媒体ID': 'publisher_id',
        '媒体ID': 'publisher_id',
        '站点': 'site_id',
        '站点ID': 'site_id',
        '违规类型': 'violation_type',
        '违规日期': 'violation_date',
        '违规说明': 'violation_detail',
        '违规详情': 'violation_detail',
        '处理要求': 'requested_action',
    };
    const required = {
        merchant_name: '商家',
        merchant_id: '商家 ID',
        affiliate_network: '联盟',
        publisher_name: '违规媒体',
        publisher_id: '违规媒体 ID',
        site_id: '站点',
    };
    const fields = {};
    const detailLines = [];
    const errors = [];
    if (!message.message_id || !message.chat_id) errors.push('缺少飞书消息 ID 或群 ID');

    for (const line of lines.slice(1)) {
        const pair = line.match(/^([^:：]+)[:：](.*)$/);
        const label = pair && pair[1].replace(/\s+/g, '').toUpperCase();
        if (!label || !Object.prototype.hasOwnProperty.call(labels, label)) {
            detailLines.push(line);
            continue;
        }

        const field = labels[label];
        const value = pair[2].trim();
        if (Object.prototype.hasOwnProperty.call(fields, field) && fields[field] !== value) {
            errors.push(`${label} 出现不同的值`);
            continue;
        }
        fields[field] = value;
    }

    for (const field of Object.keys(required)) {
        if (!fields[field]) errors.push(`缺少${required[field]}`);
    }

    const detail = [fields.violation_detail, ...detailLines].filter(Boolean).join('\n');
    if (!detail && !fields.violation_type) errors.push('缺少违规说明或违规类型');

    const violationDate = fields.violation_date || messageSendDate(message.create_time);
    if (violationDate) {
        const date = new Date(`${violationDate}T00:00:00Z`);
        if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(violationDate)
            || Number.isNaN(date.getTime())
            || date.toISOString().slice(0, 10) !== violationDate) {
            errors.push('违规日期请使用有效的 YYYY-MM-DD 日期');
        }
    }

    const descriptionLines = detail.split('\n');
    const heading = descriptionLines[0].match(/^(.+?)\s*违规\s*(.*)$/u);
    const inferredType = heading && violationTypeCode(heading[1]);
    const violationType = fields.violation_type
        ? (violationTypeCode(fields.violation_type) || fields.violation_type)
        : (inferredType || null);

    const standaloneAction = descriptionLines.find(line =>
        requestPrefix.test(line) && actionVerb.test(line.replace(requestPrefix, '')));
    const inlineAction = inferredType && heading[2].match(/^[，,:：]\s*(.+)$/u)?.[1];
    const requestedAction = (inlineAction || standaloneAction)?.replace(requestPrefix, '').trim();

    return {
        matched: true,
        valid: errors.length === 0,
        errors,
        source_message_id: message.message_id,
        source_chat_id: message.chat_id,
        source_text: sourceText,
        merchant_name: fields.merchant_name || null,
        merchant_id: fields.merchant_id || null,
        affiliate_network: fields.affiliate_network || null,
        publisher_name: fields.publisher_name || null,
        publisher_id: fields.publisher_id || null,
        site_id: fields.site_id || null,
        violation_date: violationDate,
        violation_type: violationType,
        violation_detail: detail || fields.violation_type || null,
        requested_action: fields.requested_action || requestedAction || null,
    };
}
