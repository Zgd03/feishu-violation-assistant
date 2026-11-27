import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { REPORTS, migrate } from '../src/schema.js';
import { eventReceiver, processJob } from '../src/service.js';
import { ViolationStore } from '../src/store.js';
import { body, botOpenId, chatId, event, merchant } from './fixture.js';

// This script creates fixtures only in a disposable local MySQL container.
const port = Number(process.env.VIOLATION_TEST_MYSQL_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 3306) {
    throw new Error('Set VIOLATION_TEST_MYSQL_PORT to the disposable container port.');
}
const pool = mysql.createPool({
    host: '127.0.0.1', port, user: 'root', password: 'codex_fixture_only_9f31',
    database: 'violation_fixture', dateStrings: true, charset: 'utf8mb4', connectionLimit: 4,
});
const store = new ViolationStore(pool, { jobsPath: ':memory:' });

try {
    const [[server]] = await pool.query('SELECT VERSION() AS version');
    await pool.query('CREATE TABLE cnpscy_user (user_id INT PRIMARY KEY, user_name VARCHAR(25))');
    await pool.query('CREATE TABLE cnpscy_advert (advert_id INT PRIMARY KEY, advert_name VARCHAR(100))');
    await pool.query(`CREATE TABLE ${REPORTS} (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        publisher_id INT NOT NULL, publisher_name VARCHAR(25) NOT NULL,
        merchant_id INT NOT NULL, merchant_name VARCHAR(100) NOT NULL,
        violation_date DATE NULL, violation_detail TEXT NULL,
        feishu_record_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin UNIQUE,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await pool.query(`INSERT INTO ${REPORTS} (publisher_id, publisher_name, merchant_id, merchant_name)
        VALUES (1, 'historical', 2, 'historical')`);
    await pool.query(`INSERT INTO ${REPORTS} (id, publisher_id, publisher_name, merchant_id, merchant_name)
        VALUES (68, 1, 'deleted fixture', 2, 'deleted fixture')`);
    await pool.query(`DELETE FROM ${REPORTS} WHERE id = 68`);
    await pool.execute('INSERT INTO cnpscy_user (user_id, user_name) VALUES (?, ?)', [20001, 'sample_media']);
    await pool.execute('INSERT INTO cnpscy_advert (advert_id, advert_name) VALUES (?, ?)', [10001, merchant]);
    await migrate(pool);
    await migrate(pool);

    const queue = eventReceiver({ store, botOpenId, allowedChats: new Set([chatId]), log() {} });
    let syncAttempts = 0;
    const replies = [];
    const context = { store, mappings: new Map(), log() {}, feishu: {
        reply: async (id, text, uuid) => { replies.push({ id, text, uuid }); return 'om_reply'; },
        sync: async () => {
            if (++syncAttempts === 1) throw Object.assign(new Error('offline'), { code: 'TEST_BASE_OFFLINE' });
            return 'rec_saved';
        },
    } };

    await Promise.all([queue(event()), queue(event())]);
    const [ingest, competing] = await Promise.all([store.claim(), store.claim()]);
    const intake = ingest || competing;
    assert.equal([ingest, competing].filter(Boolean).length, 1);
    await processJob(context, intake);
    await processJob(context, await store.claim());
    await processJob(context, await store.claim());
    const [pending] = await store.listJobs();
    assert.equal(pending.kind, 'sync');
    assert.equal(pending.last_error, 'TEST_BASE_OFFLINE');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, '已入库 #2');
    store.jobs.db.prepare('UPDATE jobs SET next_attempt_at = ? WHERE id = ?').run(Date.now(), pending.id);
    await processJob(context, await store.claim());

    const [reports] = await pool.query(`SELECT id, publisher_id, violation_date, feishu_record_id, source_message_id
        FROM ${REPORTS} ORDER BY id`);
    assert.equal(reports.length, 2);
    assert.equal(reports[0].source_message_id, null);
    assert.equal(reports[1].source_message_id, 'om_violation_test');
    assert.equal(reports[1].publisher_id, 20001);
    assert.equal(reports[1].violation_date, null);
    assert.equal(reports[1].feishu_record_id, 'rec_saved');
    assert.equal(replies.length, 1);

    await queue(event('om_incomplete', body.replace('站点：30001', '')));
    await processJob(context, await store.claim());
    await processJob(context, await store.claim());
    assert.match(replies[1].text, /缺少站点/);
    assert.equal(await store.claim(), null);
    assert.equal((await pool.query(`SELECT id FROM ${REPORTS}`))[0].length, 2);
    console.log(`MySQL ${server.version} passed migration twice, simultaneous claims, group replay, reply, Base retry, and invalid notice handling.`);
} finally {
    store.close();
    await pool.end();
}
