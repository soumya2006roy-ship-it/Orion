'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Writable } = require('stream');
const { EventEmitter } = require('events');

const {
    BackendData,
    IDatabaseAdapter,
    SqliteDatabaseAdapter,
    PostgresDatabaseAdapter,
    createDatabaseAdapter
} = require('./backend_data');
const {
    translateSqlToPostgres,
    normalizePgRow
} = require('./db_adapter');
const { BackendServices, ApiError } = require('./backend_services');
const {
    ICache,
    InMemorySessionCache,
    RedisSessionCache,
    createSessionCache
} = require('./cache');

/**
 * Shared adapter contract test suite: must pass identically on SQLite and PostgreSQL.
 */
async function runSharedDatabaseSuite(data, label) {
    console.log(`\n--- Running Shared Database Suite on [${label}] (dialect=${data.dialect}) ---`);
    assert.ok(data.adapter instanceof IDatabaseAdapter, `${label} adapter must extend IDatabaseAdapter`);
    await data.init();
    const services = new BackendServices(data);

    // 1. Seeded schemes present
    const schemes = await services.getGovernmentSchemes();
    assert.ok(schemes.length >= 15, `[${label}] must seed >= 15 schemes`);

    // 2. User registration, login, session roundtrip & invalidation
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const manager = await services.registerUser({
        name: 'Adapter Manager',
        username: `mgr_${suffix}@adapter.test`,
        password: 'Password123!',
        role: 'manager'
    });
    assert.ok(manager.id, `[${label}] registerUser must return numeric id`);

    const loggedIn = await services.login({
        username: `mgr_${suffix}@adapter.test`,
        password: 'Password123!'
    });
    assert.ok(loggedIn && loggedIn.token, `[${label}] login must return session token`);
    assert.strictEqual(await services.getUserIdByToken(loggedIn.token), manager.id);

    // 3. Organization creation & concurrent invite redemption
    const org = await services.addInstitution({
        name: `Adapter Org ${suffix}`,
        type: 'Aerospace',
        contact: `org_${suffix}@adapter.test`,
        creatorId: manager.id
    });
    assert.ok(org.id, `[${label}] addInstitution must return org id`);

    const invite = await services.createOrganizationInvite(manager.id, { maxUses: 1, expiresInDays: 7 });
    const worker1 = await services.registerUser({
        name: 'Worker One',
        username: `w1_${suffix}@adapter.test`,
        password: 'Password123!',
        role: 'worker'
    });
    const worker2 = await services.registerUser({
        name: 'Worker Two',
        username: `w2_${suffix}@adapter.test`,
        password: 'Password123!',
        role: 'worker'
    });

    const race = await Promise.allSettled([
        services.redeemOrganizationInvite(worker1.id, invite.code),
        services.redeemOrganizationInvite(worker2.id, invite.code)
    ]);
    const fulfilled = race.filter(r => r.status === 'fulfilled');
    const rejected = race.filter(r => r.status === 'rejected');
    assert.strictEqual(fulfilled.length, 1, `[${label}] single-use invite must succeed once under concurrency`);
    assert.strictEqual(rejected.length, 1, `[${label}] second concurrent invite redemption must fail`);

    const activeWorker = (await data.get('SELECT id, organizationId FROM users WHERE id = ?', [worker1.id])).organizationId
        ? worker1
        : worker2;

    // 4. Project, tasks, pagination, report review, and rollback
    const project = await services.createProject({ name: `Adapter Project ${suffix}`, creatorId: manager.id });
    const task = await services.createTask({
        projectId: project.id,
        title: `Adapter Task ${suffix}`,
        description: 'Cross-adapter test task',
        priority: 'high',
        assignedTo: activeWorker.id,
        createdBy: manager.id,
        deadline: '2026-12-31'
    });
    assert.ok(task.id, `[${label}] createTask must return task id`);

    const paged = await services.getTasksPaginated(manager.id, { limit: 10, search: 'Adapter Task' });
    assert.strictEqual(paged.data.length, 1);
    assert.strictEqual(paged.data[0].title, `Adapter Task ${suffix}`);

    const report = await services.submitReport({
        taskId: task.id,
        submittedBy: activeWorker.id,
        proposedProgress: 50,
        reportText: 'Halfway complete'
    });
    const review = await services.reviewReport(report.id, { reviewerId: manager.id, action: 'approve', reviewComment: 'LGTM' });
    assert.strictEqual(review.progress, 50);

    // 5. Transaction rollback safety
    await assert.rejects(
        () => data.withTransaction(async () => {
            await data.run('INSERT INTO projects (name, progress, status, organizationId) VALUES (?, 0, ?, ?)', [`Rollback Proj ${suffix}`, 'In Planning', org.id]);
            throw new Error('Force rollback');
        }),
        /Force rollback/
    );
    const rolledBack = await data.get('SELECT id FROM projects WHERE name = ?', [`Rollback Proj ${suffix}`]);
    assert.strictEqual(rolledBack, undefined, `[${label}] rolled-back row must not persist`);

    // 6. Structured org attributes & scheme matching
    await services.updateOrganizationAttributes(manager.id, org.id, {
        msmeClass: 'Small',
        nicCode: '3030',
        dpiitNumber: 'DIPP12345'
    });
    const evaluated = await services.getSchemesForProject(manager.id, project.id);
    const droneScheme = evaluated.find(s => s.sector.includes('Drones'));
    assert.ok(droneScheme && droneScheme.matchScore === 100, `[${label}] structured attributes must match 100%`);

    // 7. Streaming CSV export via adapter.each()
    const chunks = [];
    const mockRes = new Writable({
        write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); }
    });
    mockRes.headers = {};
    mockRes.trailers = {};
    mockRes.setHeader = (k, v) => { mockRes.headers[k] = v; };
    mockRes.addTrailers = (t) => { Object.assign(mockRes.trailers, t); };
    await services.exportTasksCsv(manager.id, { projectId: project.id }, mockRes);
    const csvOut = Buffer.concat(chunks).toString('utf8');
    assert.ok(csvOut.includes(`Adapter Task ${suffix}`), `[${label}] streamed CSV must contain task`);
    assert.strictEqual(mockRes.headers['Trailer'], 'X-Export-SHA256');
    assert.strictEqual(mockRes.trailers['X-Export-SHA256'], crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex'));

    // 8. Logout / session invalidation
    await services.destroySession(loggedIn.token);
    assert.strictEqual(await services.getUserIdByToken(loggedIn.token), null);
    console.log(`[PASS] Shared Database Suite passed on [${label}].`);
}

/**
 * Shared cache contract test suite: verifies ICache (InMemory & Redis Pub/Sub).
 */
async function runCacheContractSuite(cacheA, cacheB, label) {
    console.log(`\n--- Running Cache Contract Suite on [${label}] ---`);
    assert.ok(cacheA instanceof ICache);

    const h1 = crypto.createHash('sha256').update('tok1').digest('hex');
    const h2 = crypto.createHash('sha256').update('tok2').digest('hex');
    const exp = Date.now() + 60000;

    await cacheA.set(h1, 101, exp);
    await cacheA.set(h2, 101, exp);
    assert.strictEqual(await cacheA.get(h1), 101);

    if (cacheB) {
        // Seed Node B's L1 cache via lookup
        assert.strictEqual(await cacheB.get(h1), 101);
        assert.strictEqual(await cacheB.get(h2), 101);

        // destroySession / delete on Node A must propagate via Pub/Sub to evict Node B L1
        await cacheA.delete(h1);
        await new Promise(r => setTimeout(r, 40));
        assert.strictEqual(await cacheA.get(h1), null);
        assert.strictEqual(await cacheB.get(h1), null, `[${label}] delete() must invalidate peer L1 via Pub/Sub`);

        // invalidateUser on Node A must evict remaining h2 on both Redis and Node B L1
        await cacheA.invalidateUser(101);
        await new Promise(r => setTimeout(r, 40));
        assert.strictEqual(await cacheA.get(h2), null);
        assert.strictEqual(await cacheB.get(h2), null, `[${label}] invalidateUser() must evict peer L1 via Pub/Sub`);
    } else {
        await cacheA.delete(h1);
        assert.strictEqual(await cacheA.get(h1), null);
        await cacheA.invalidateUser(101);
        assert.strictEqual(await cacheA.get(h2), null);
    }

    console.log(`[PASS] Cache Contract Suite passed on [${label}].`);
}

/**
 * In-process mock Redis driver supporting GET/SET PX/DEL/SADD/SMEMBERS/PEXPIRE/PUBLISH/SUBSCRIBE
 * so RedisSessionCache Pub/Sub and TTL logic is tested even without a live Redis server.
 */
function createMockRedisPair() {
    const store = new Map();
    const sets = new Map();
    const bus = new EventEmitter();

    class MockRedis extends EventEmitter {
        async get(k) {
            const entry = store.get(k);
            if (!entry) return null;
            if (entry.expiresAt && entry.expiresAt <= Date.now()) {
                store.delete(k);
                return null;
            }
            return entry.val;
        }
        async set(k, v, mode, ttl) {
            const expiresAt = mode === 'PX' ? Date.now() + Number(ttl) : null;
            store.set(k, { val: v, expiresAt });
            return 'OK';
        }
        async del(...keys) {
            let count = 0;
            for (const k of keys) {
                if (store.delete(k)) count++;
                if (sets.delete(k)) count++;
            }
            return count;
        }
        async sadd(k, member) {
            if (!sets.has(k)) sets.set(k, new Set());
            sets.get(k).add(member);
            return 1;
        }
        async smembers(k) {
            return Array.from(sets.get(k) || []);
        }
        async pexpire(_k, _ms) { return 1; }
        async keys(pattern) {
            const prefix = pattern.replace(/\*$/, '');
            return [...store.keys(), ...sets.keys()].filter(k => k.startsWith(prefix));
        }
        async subscribe(chan) {
            bus.on(chan, (msg) => this.emit('message', chan, msg));
            return 1;
        }
        async publish(chan, msg) {
            setImmediate(() => bus.emit(chan, msg));
            return 1;
        }
        async quit() { return 'OK'; }
    }

    return {
        nodeA: { client: new MockRedis(), subscriber: new MockRedis() },
        nodeB: { client: new MockRedis(), subscriber: new MockRedis() }
    };
}

async function run() {
    console.log('=== STARTING ADAPTER & CACHE CONTRACT TEST SUITE (Phase 5) ===');

    // 1. Default adapter selection (SQLite & InMemory when env vars unset)
    const sqlitePath = path.join(os.tmpdir(), `orion-adapter-sqlite-${process.pid}.db`);
    try { fs.rmSync(sqlitePath, { force: true }); } catch (_e) {}
    const origDbUrl = process.env.DATABASE_URL;
    const origRedisUrl = process.env.REDIS_URL;
    delete process.env.DATABASE_URL;
    delete process.env.REDIS_URL;

    try {
        const defaultAdapter = createDatabaseAdapter({ databasePath: sqlitePath });
        assert.ok(defaultAdapter instanceof SqliteDatabaseAdapter, 'Default adapter must be SqliteDatabaseAdapter');
        const defaultCache = createSessionCache();
        assert.ok(defaultCache instanceof InMemorySessionCache, 'Default cache must be InMemorySessionCache');

        const sqliteData = new BackendData({ databasePath: sqlitePath });
        await runSharedDatabaseSuite(sqliteData, 'SQLite');
        await sqliteData.close();

        await runCacheContractSuite(new InMemorySessionCache(100, 45000), null, 'InMemorySessionCache');
    } finally {
        if (origDbUrl !== undefined) process.env.DATABASE_URL = origDbUrl;
        if (origRedisUrl !== undefined) process.env.REDIS_URL = origRedisUrl;
        try { fs.rmSync(sqlitePath, { force: true }); } catch (_e) {}
    }

    // 2. PostgreSQL SQL translation, row normalization, transaction & FOR UPDATE unit contract
    const pgFactoryAdapter = createDatabaseAdapter({
        databaseUrl: 'postgres://user:pass@localhost:5432/orion_unit',
        Pool: class FakePool {
            constructor() { this.ended = false; }
            async query() { return { rows: [], rowCount: 0 }; }
            async connect() {
                const executed = [];
                return {
                    executed,
                    async query(sql, params) {
                        executed.push({ sql, params });
                        if (sql.includes('INSERT INTO tasks')) return { rows: [{ id: 77 }], rowCount: 1 };
                        if (sql.includes('SELECT')) return { rows: [{ id: 77, organizationid: 9, assigneename: 'Alice' }], rowCount: 1 };
                        return { rows: [], rowCount: 1 };
                    },
                    release() {}
                };
            }
            async end() { this.ended = true; }
        }
    });
    assert.ok(pgFactoryAdapter instanceof PostgresDatabaseAdapter, 'DATABASE_URL must select PostgresDatabaseAdapter');
    assert.strictEqual(
        translateSqlToPostgres('SELECT * FROM organization_invites WHERE codeHash = ? /* FOR_UPDATE */', true),
        'SELECT * FROM organization_invites WHERE codeHash = $1 FOR UPDATE'
    );
    assert.strictEqual(
        translateSqlToPostgres('SELECT * FROM tasks WHERE title LIKE ? ORDER BY name COLLATE NOCASE ASC', false),
        'SELECT * FROM tasks WHERE title ILIKE $1 ORDER BY LOWER(name) ASC'
    );
    assert.strictEqual(
        translateSqlToPostgres('INSERT INTO projects (name, organizationId) VALUES (?, ?)', true),
        'INSERT INTO projects (name, organizationId) VALUES ($1, $2) RETURNING id'
    );
    assert.deepStrictEqual(
        normalizePgRow({ id: 1, organizationid: 5, assigneename: 'Priya' }),
        { id: 1, organizationId: 5, assigneeName: 'Priya' }
    );
    await pgFactoryAdapter.withTransaction(async () => {
        const res = await pgFactoryAdapter.run('INSERT INTO tasks (title) VALUES (?)', ['PG Test']);
        assert.strictEqual(res.lastID, 77);
        const row = await pgFactoryAdapter.get('SELECT id, organizationId, assigneeName FROM tasks WHERE id = ? /* FOR_UPDATE */', [77]);
        assert.strictEqual(row.organizationId, 9);
        assert.strictEqual(row.assigneeName, 'Alice');
    });
    await pgFactoryAdapter.close();
    console.log('[PASS] PostgresDatabaseAdapter SQL translation, FOR UPDATE, RETURNING id, and transaction lifecycle verified.');

    // 3. RedisSessionCache Pub/Sub contract (mock pair)
    const mockPair = createMockRedisPair();
    const redisCacheA = new RedisSessionCache(mockPair.nodeA, { ttlMs: 45000 });
    const redisCacheB = new RedisSessionCache(mockPair.nodeB, { ttlMs: 45000 });
    await runCacheContractSuite(redisCacheA, redisCacheB, 'RedisSessionCache (Mock Pub/Sub)');
    await redisCacheA.close();
    await redisCacheB.close();

    // 4. Optional LIVE PostgreSQL integration test if ORION_TEST_PG_URL or DATABASE_URL is provided
    const livePgUrl = process.env.ORION_TEST_PG_URL || origDbUrl;
    if (livePgUrl) {
        const pgData = new BackendData({ databaseUrl: livePgUrl });
        await runSharedDatabaseSuite(pgData, 'Live PostgreSQL');
        await pgData.close();
    }

    // 5. Optional LIVE Redis integration test if ORION_TEST_REDIS_URL or REDIS_URL is provided
    const liveRedisUrl = process.env.ORION_TEST_REDIS_URL || origRedisUrl;
    if (liveRedisUrl) {
        const liveRedisA = new RedisSessionCache(liveRedisUrl, { keyPrefix: `orion:test:${process.pid}:`, channel: `orion:test:ch:${process.pid}`, ttlMs: 45000 });
        const liveRedisB = new RedisSessionCache(liveRedisUrl, { keyPrefix: `orion:test:${process.pid}:`, channel: `orion:test:ch:${process.pid}`, ttlMs: 45000 });
        await runCacheContractSuite(liveRedisA, liveRedisB, 'Live Redis Pub/Sub');
        await liveRedisA.clear();
        await liveRedisA.close();
        await liveRedisB.close();
    }

    console.log('\n=== ALL ADAPTER & CACHE TESTS PASSED SUCCESSFULLY! ===\n');
}

run().catch((err) => {
    console.error('Adapter test suite failed:', err);
    process.exit(1);
});
