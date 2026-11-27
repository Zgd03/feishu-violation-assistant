import { readFileSync } from 'node:fs';

export const MESSAGE_ID = /^om_[a-zA-Z0-9_-]{1,125}$/;
export const CHAT_ID = /^oc_[a-zA-Z0-9_-]{1,125}$/;

export function required(name) {
    const value = process.env[name];
    if (!value || !value.trim()) throw new Error(`请在 .env 配置 ${name}`);
    return name.endsWith('PASSWORD') ? value : value.trim();
}

export function appConfig() {
    return { appId: required('FEISHU_APP_ID'), appSecret: required('FEISHU_APP_SECRET') };
}

export function baseConfig() {
    return {
        appToken: required('FEISHU_BASE_APP_TOKEN'),
        tableId: required('FEISHU_BASE_TABLE_ID'),
    };
}

export function allowedChats() {
    const ids = required('FEISHU_ALLOWED_CHAT_IDS').split(',').map(id => id.trim());
    if (ids.some(id => !CHAT_ID.test(id))) {
        throw new Error('FEISHU_ALLOWED_CHAT_IDS 必须填写以 oc_ 开头的群 ID，以逗号分隔');
    }
    return new Set(ids);
}

export function databaseConfig() {
    const port = Number(process.env.DB_PORT || 3306);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('DB_PORT 必须是 1 到 65535 的整数');
    }
    const ca = process.env.DB_TLS_CA_FILE?.trim();
    return {
        host: required('DB_HOST'),
        port,
        database: process.env.DB_DATABASE?.trim() || 'yg_ht_test',
        user: required('DB_USER'),
        password: required('DB_PASSWORD'),
        charset: 'utf8mb4',
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
        multipleStatements: false,
        connectTimeout: 2_000,
        ...(ca ? { ssl: { ca: readFileSync(ca), rejectUnauthorized: true, verifyIdentity: true } } : {}),
    };
}

export function idMappings() {
    const file = process.env.ID_MAPPING_FILE?.trim();
    return file ? parseIdMappings(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))) : new Map();
}

export function publisherSource() {
    const source = process.env.DB_PUBLISHER_SOURCE?.trim() || 'users';
    if (!['users', 'rankings'].includes(source)) throw new Error('DB_PUBLISHER_SOURCE 必须是 users 或 rankings');
    return source;
}

export function parseIdMappings(specification) {
    const mappings = new Map();
    if (!isObject(specification)) throw new Error('ID 映射文件必须是 JSON 对象');
    for (const [network, entries] of Object.entries(specification)) {
        const key = normalizeName(network);
        if (!key || !isObject(entries) || mappings.has(key)) throw new Error('ID 映射文件中的联盟名称无效或重复');
        const mapping = {};
        for (const type of ['publishers', 'merchants']) {
            const values = entries[type] ?? {};
            if (!isObject(values)) throw new Error(`ID 映射的 ${type} 必须是对象`);
            mapping[type] = new Map();
            for (const [externalId, internalId] of Object.entries(values)) {
                const id = parseInternalId(internalId);
                if (!externalId.trim() || id === null || mapping[type].has(externalId.trim())) {
                    throw new Error(`ID 映射的 ${type} 包含无效或重复条目`);
                }
                mapping[type].set(externalId.trim(), id);
            }
        }
        mappings.set(key, mapping);
    }
    return mappings;
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseInternalId(value) {
    if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value))) return null;
    const id = Number(value);
    return id > 0 && id <= 2_147_483_647 ? id : null;
}

export function normalizeName(value) {
    return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
