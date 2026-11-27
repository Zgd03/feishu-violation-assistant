export const REPORTS = 'cnpscy_oi_dtc_publisher_violations';
export const RANKINGS = 'cnpscy_oi_dtc_publisher_rankings';

const sourceColumns = {
    source_message_id: 'VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL',
    source_chat_id: 'VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL',
    affiliate_network: 'VARCHAR(64) NULL',
    site_id: 'VARCHAR(64) NULL',
    violation_type: 'VARCHAR(64) NULL',
    requested_action: 'TEXT NULL',
    source_text: 'MEDIUMTEXT NULL',
};

function hasUniqueKey(rows, columns) {
    const keys = new Map();
    for (const row of rows) {
        if (Number(row.Non_unique) !== 0) continue;
        if (!keys.has(row.Key_name)) keys.set(row.Key_name, []);
        keys.get(row.Key_name)[Number(row.Seq_in_index) - 1] = row.Sub_part === null ? row.Column_name : null;
    }
    return [...keys.values()].some(key => key.length === columns.length
        && columns.every((name, i) => key[i] === name));
}

export async function migrate(pool, publisherSource) {
    await checkLookups(pool, publisherSource);
    const connection = await pool.getConnection();
    try {
        await connection.query('SET SESSION lock_wait_timeout = 5');
        const [columns] = await connection.query(`SHOW COLUMNS FROM ${REPORTS}`);
        const existing = new Set(columns.map(column => column.Field));
        const additions = Object.entries(sourceColumns)
            .filter(([name]) => !existing.has(name))
            .map(([name, definition]) => `ADD COLUMN ${name} ${definition}`);
        const [indexes] = await connection.query(`SHOW INDEX FROM ${REPORTS}`);
        if (!hasUniqueKey(indexes, ['source_message_id'])) {
            additions.push('ADD UNIQUE KEY uk_violation_source_message (source_message_id)');
        }
        if (additions.length) await connection.query(`ALTER TABLE ${REPORTS} ${additions.join(', ')}`);
    } finally {
        connection.release();
    }
    await checkSchema(pool, publisherSource);
}

async function checkLookups(pool, publisherSource) {
    const publisherQuery = publisherSource === 'rankings'
        ? `SELECT id, publisher_id, publisher_name FROM ${RANKINGS} LIMIT 0`
        : 'SELECT user_id, user_name FROM cnpscy_user LIMIT 0';
    await pool.query(publisherQuery);
    await pool.query('SELECT advert_id, advert_name FROM cnpscy_advert LIMIT 0');
}

export async function checkSchema(pool, publisherSource) {
    await pool.query(`SELECT id, publisher_id, publisher_name, merchant_id, merchant_name,
        violation_date, violation_detail, feishu_record_id, created_at,
        ${Object.keys(sourceColumns).join(', ')} FROM ${REPORTS} LIMIT 0`);
    await checkLookups(pool, publisherSource);
    const [reportIndexes] = await pool.query(`SHOW INDEX FROM ${REPORTS}`);
    if (!hasUniqueKey(reportIndexes, ['source_message_id'])
        || !hasUniqueKey(reportIndexes, ['feishu_record_id'])) {
        throw new Error('违规表缺少去重索引，请检查迁移');
    }
}
