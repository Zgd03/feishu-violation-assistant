import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalJobs } from '../src/local-jobs.js';

test('the local queue persists jobs, deduplicates delivery, and hands off follow-up jobs atomically', () => {
    const folder = mkdtempSync(join(tmpdir(), 'violation-jobs-test-'));
    const file = join(folder, 'queue.sqlite');
    let queue = new LocalJobs(file);
    try {
        queue.enqueue('om_test', 'ingest', { text: 'first delivery' });
        queue.enqueue('om_test', 'ingest', { text: 'duplicate' });
        queue.close();
        queue = new LocalJobs(file);

        const intake = queue.claim();
        assert.deepEqual(JSON.parse(intake.payload), { text: 'first delivery' });
        assert.equal(queue.claim(), null);
        assert.throws(() => queue.transaction(() => {
            queue.enqueue('om_test', 'reply', { id: '42' });
            queue.finish({ ...intake, lock_token: 'different-owner' }, '42');
        }), { code: 'JOB_LEASE_LOST' });
        assert.equal(queue.claim(), null);

        queue.transaction(() => {
            queue.enqueue('om_test', 'sync', { id: '42' });
            queue.finish(intake, '42');
        });
        const sync = queue.claim();
        assert.equal(sync.kind, 'sync');
        queue.fail(sync, 'OFFLINE', null);
        assert.equal(queue.list()[0].last_error, 'OFFLINE');
        assert.equal(queue.retry(sync.id, false), true);
        assert.equal(queue.claim().request_token, sync.request_token);
    } finally {
        queue.close();
        unlinkSync(file);
        rmdirSync(folder);
    }
});
