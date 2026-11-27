import { once } from 'node:events';
import mysql from 'mysql2/promise';
import { allowedChats, appConfig, baseConfig, databaseConfig, idMappings, publisherSource } from './config.js';
import { FeishuGateway, makeEventClient, makeFeishuClient } from './feishu.js';
import { checkSchema, migrate } from './schema.js';
import { eventReceiver, mentionedGroupMessage, runWorker } from './service.js';
import { ViolationStore, errorCode } from './store.js';

function log(event, fields = {}) {
    console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

async function withEventStream(credentials, receive, run) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const socket = makeEventClient(credentials, receive, {
        onReady: () => log('feishu_connected'),
        onReconnecting: () => log('feishu_reconnecting'),
        onReconnected: () => log('feishu_reconnected'),
        onError: (error) => {
            log('feishu_connection_failed', { code: errorCode(error) });
            process.exitCode = 1;
            stop();
        },
    });
    try {
        await socket.start();
        if (!controller.signal.aborted) await run(controller.signal);
    } finally {
        socket.close();
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
    }
}

async function discoverChat() {
    const credentials = appConfig();
    const feishu = new FeishuGateway(makeFeishuClient(credentials));
    const botOpenId = await feishu.getBotOpenId();
    log('discovery_started', { instruction: '在测试群同一条消息内 @违规记录助手，记下 chatId 后按 Ctrl+C' });
    await withEventStream(credentials, async (data) => {
        const message = mentionedGroupMessage(data, botOpenId);
        if (message) log('chat_discovered', { chatId: message.chat_id });
    }, signal => once(signal, 'abort'));
}

async function main() {
    try {
        process.loadEnvFile();
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const [command = 'start', jobId, confirmation, extra] = process.argv.slice(2);
    if (command === 'discover') return discoverChat();
    if (!['start', 'check', 'migrate', 'jobs', 'retry'].includes(command)) {
        throw new Error(`未知命令 ${command}`);
    }
    if (command === 'retry' && (!/^\d{1,20}$/.test(jobId)
        || (confirmation && confirmation !== '--reply-confirmed-missing') || extra)) {
        throw new Error('用法 npm run retry -- <任务ID> [--reply-confirmed-missing]');
    }

    const options = databaseConfig();
    const pool = mysql.createPool({ ...options, connectionLimit: 4 });
    let store;
    try {
        const source = publisherSource();
        if (command === 'migrate') {
            await migrate(pool, source);
            log('migration_complete', { database: options.database });
            return;
        }
        store = new ViolationStore(pool, { publisherSource: source });
        if (command === 'jobs') {
            const jobs = await store.listJobs();
            console.table(jobs);
            return;
        }
        if (command === 'retry') {
            const retried = await store.retryJob(jobId, !!confirmation);
            if (!retried) throw new Error('没有可重试的失败任务。回复任务须先确认群里没有回执');
            log('job_requeued', { jobId });
            return;
        }

        const credentials = appConfig();
        const chats = allowedChats();
        const mappings = idMappings();
        const feishu = new FeishuGateway(makeFeishuClient(credentials), baseConfig());
        await checkSchema(pool, source);
        const botOpenId = await feishu.getBotOpenId();
        if (command === 'check') {
            await feishu.checkBase();
            log('checks_passed', { database: options.database, chatCount: chats.size });
            return;
        }

        const receive = eventReceiver({ store, botOpenId, allowedChats: chats, log });
        await withEventStream(credentials, receive, signal => runWorker({ store, feishu, mappings, log }, signal));
    } finally {
        store?.close();
        await pool.end();
    }
}

main().catch((error) => {
    const output = error.code ? errorCode(error) : error.message;
    console.error(`启动或执行失败 ${output}`);
    process.exitCode = 1;
});
