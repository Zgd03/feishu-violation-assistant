export const botOpenId = 'ou_violation_bot';
export const chatId = 'oc_violation_test';
export const merchant = 'Example WordPress Plugins - Forms & Tables';
export const body = [
    '媒体违规通知', `商家：${merchant}`, 'ID:10001', '联盟:  Impact',
    '违规媒体：sample_media', '违规媒体 ID： 20001', '站点：30001',
    'Brand bidding违规，辛苦暂停这个媒体的链接，并让媒体下架广告。', '@_user_1',
].join('\r\n');

export function event(id = 'om_violation_test', text = body) {
    return {
        sender: { sender_type: 'user' },
        message: {
            message_id: id, chat_id: chatId, chat_type: 'group', message_type: 'text',
            content: JSON.stringify({ text }),
            mentions: [{ key: '@_user_1', id: { open_id: botOpenId } }],
        },
    };
}
