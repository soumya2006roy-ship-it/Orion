'use strict';

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { logError } = require('./logger');

const TABLES_WITH_ID = new Set([
    'users',
    'institutions',
    'projects',
    'tasks',
    'updates',
    'task_reports',
    'organization_applications',
    'organization_invites',
    'organization_invite_events',
    'subtasks',
    'subtask_events',
    'assistant_conversations',
    'government_schemes',
    'project_scheme_matches'
]);

const PG_CAMEL_CASE_MAP = Object.freeze({
    organizationid: 'organizationId',
    createdat: 'createdAt',
    updatedat: 'updatedAt',
    tokenhash: 'tokenHash',
    userid: 'userId',
    expiresat: 'expiresAt',
    usedat: 'usedAt',
    verificationstatus: 'verificationStatus',
    entitytype: 'entityType',
    sectortags: 'sectorTags',
    turnoverband: 'turnoverBand',
    manufacturingcapability: 'manufacturingCapability',
    registrationstatus: 'registrationStatus',
    dpiitnumber: 'dpiitNumber',
    udyamnumber: 'udyamNumber',
    msmeclass: 'msmeClass',
    niccode: 'nicCode',
    projecttype: 'projectType',
    projectid: 'projectId',
    assignedto: 'assignedTo',
    createdby: 'createdBy',
    parenttaskid: 'parentTaskId',
    duedate: 'dueDate',
    submissiontext: 'submissionText',
    evidenceurl: 'evidenceUrl',
    submittedat: 'submittedAt',
    reviewedby: 'reviewedBy',
    reviewedat: 'reviewedAt',
    reviewcomment: 'reviewComment',
    subtaskid: 'subtaskId',
    actorid: 'actorId',
    taskid: 'taskId',
    submittedby: 'submittedBy',
    proposedprogress: 'proposedProgress',
    reporttext: 'reportText',
    codehash: 'codeHash',
    maxuses: 'maxUses',
    usedcount: 'usedCount',
    revokedat: 'revokedAt',
    inviteid: 'inviteId',
    legalname: 'legalName',
    officialemail: 'officialEmail',
    contactname: 'contactName',
    contactrole: 'contactRole',
    applicantid: 'applicantId',
    institutionid: 'institutionId',
    bucketkey: 'bucketKey',
    windowstart: 'windowStart',
    requestcount: 'requestCount',
    eligibilitycriteria: 'eligibilityCriteria',
    maxfundingamount: 'maxFundingAmount',
    subsidypercentage: 'subsidyPercentage',
    portalurl: 'portalUrl',
    sourceurl: 'sourceUrl',
    targetsectors: 'targetSectors',
    allowedentitytypes: 'allowedEntityTypes',
    minturnover: 'minTurnover',
    maxturnover: 'maxTurnover',
    mindvapercentage: 'minDvaPercentage',
    requireddocuments: 'requiredDocuments',
    targetniccodes: 'targetNicCodes',
    allowedmsmeclasses: 'allowedMsmeClasses',
    lastverified: 'lastVerified',
    issampledata: 'isSampleData',
    schemeid: 'schemeId',
    matchscore: 'matchScore',
    matchreason: 'matchReason',
    applicationstatus: 'applicationStatus',
    appliedat: 'appliedAt',
    criterionkey: 'criterionKey',
    documentref: 'documentRef',
    selfattested: 'selfAttested',
    appliedat_ts: 'appliedAt',
    assigneename: 'assigneeName',
    avgprogress: 'avgProgress',
    creatorname: 'creatorName',
    maxcreated: 'maxCreated',
    projectname: 'projectName',
    projectorgid: 'projectOrgId',
    submittedbyname: 'submittedByName',
    reviewedbyname: 'reviewedByName',
    tasktitle: 'taskTitle',
    taskcreator: 'taskCreator',
    latestreportstatus: 'latestReportStatus',
    latestreviewcomment: 'latestReviewComment',
    schemetitle: 'schemeTitle',
    workername: 'workerName'
});

function normalizePgRow(row) {
    if (!row || typeof row !== 'object') return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        const mapped = PG_CAMEL_CASE_MAP[k] || k;
        out[mapped] = v;
    }
    return out;
}

/**
 * Translates parameterized SQL written for SQLite (?, COLLATE NOCASE, LIKE, PRAGMA,
 * INSERT ... RETURNING id, and FOR UPDATE hints) into PostgreSQL-compatible SQL.
 */
function translateSqlToPostgres(sql, inTransaction = false) {
    let text = String(sql || '').trim();

    // Handle PRAGMA table_info(table) cleanly
    const pragmaTableMatch = text.match(/^PRAGMA\s+table_info\(([^)]+)\)$/i);
    if (pragmaTableMatch) {
        const tbl = pragmaTableMatch[1].trim().replace(/['"`]/g, '').toLowerCase();
        return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${tbl}'`;
    }

    // Handle FOR_UPDATE hints inside active transactions
    let forUpdateClause = '';
    if (inTransaction) {
        const ofMatch = text.match(/\/\*\s*FOR_UPDATE_OF:(\w+)\s*\*\//i);
        if (ofMatch) {
            forUpdateClause = ` FOR UPDATE OF ${ofMatch[1]}`;
        } else if (/\/\*\s*FOR_UPDATE\s*\*\//i.test(text)) {
            forUpdateClause = ' FOR UPDATE';
        }
    }
    text = text.replace(/\s*\/\*\s*FOR_UPDATE(?:_OF:\w+)?\s*\*\//gi, '');

    // Translate SQLite AUTOINCREMENT DDL if encountered
    text = text.replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'BIGSERIAL PRIMARY KEY');

    // Replace COLLATE NOCASE with LOWER(col) in ORDER BY or remove standalone COLLATE NOCASE
    text = text.replace(/(\b[\w."]+)\s+COLLATE\s+NOCASE\b/gi, 'LOWER($1)');

    // Replace ? placeholders and LIKE outside single-quoted string literals
    let out = '';
    let paramIndex = 1;
    let inSingleQuote = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "'") {
            out += ch;
            if (inSingleQuote && text[i + 1] === "'") {
                out += "'";
                i++;
            } else {
                inSingleQuote = !inSingleQuote;
            }
            continue;
        }
        if (!inSingleQuote) {
            if (ch === '?') {
                out += `$${paramIndex++}`;
                continue;
            }
            if (
                (text.slice(i, i + 4).toUpperCase() === 'LIKE') &&
                (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1])) &&
                (i + 4 === text.length || !/[A-Za-z0-9_]/.test(text[i + 4]))
            ) {
                out += 'ILIKE';
                i += 3;
                continue;
            }
        }
        out += ch;
    }

    // Handle RETURNING id for INSERT statements into tables with auto-increment id
    const insertMatch = out.match(/^\s*INSERT\s+INTO\s+([a-zA-Z0-9_]+)/i);
    if (insertMatch && TABLES_WITH_ID.has(insertMatch[1].toLowerCase()) && !/\bRETURNING\b/i.test(out)) {
        out = `${out.replace(/;\s*$/, '')} RETURNING id`;
    }

    if (forUpdateClause && !/\bFOR\s+UPDATE\b/i.test(out)) {
        out = `${out.replace(/;\s*$/, '')}${forUpdateClause}`;
    }

    return out;
}

/**
 * Database adapter interface implemented by SqliteDatabaseAdapter and PostgresDatabaseAdapter.
 */
class IDatabaseAdapter {
    get dialect() { throw new Error('IDatabaseAdapter.dialect not implemented'); }
    async init() { throw new Error('IDatabaseAdapter.init() not implemented'); }
    run(_sql, _params = []) { throw new Error('IDatabaseAdapter.run() not implemented'); }
    get(_sql, _params = []) { throw new Error('IDatabaseAdapter.get() not implemented'); }
    all(_sql, _params = []) { throw new Error('IDatabaseAdapter.all() not implemented'); }
    each(_sql, _params = [], _onRow) { throw new Error('IDatabaseAdapter.each() not implemented'); }
    withTransaction(_work) { throw new Error('IDatabaseAdapter.withTransaction() not implemented'); }
    async ensureColumn(_table, _column, _definition) { throw new Error('IDatabaseAdapter.ensureColumn() not implemented'); }
    async close() { throw new Error('IDatabaseAdapter.close() not implemented'); }
}

/**
 * Default zero-setup SQLite adapter preserving WAL mode and serialized _txQueue transactions.
 */
class SqliteDatabaseAdapter extends IDatabaseAdapter {
    constructor(options = {}) {
        super();
        // Load the native SQLite driver only when SQLite is selected. Production
        // PostgreSQL deployments (including serverless builds) do not need its
        // install-time native binary.
        const sqlite3 = require('sqlite3').verbose();
        const dbPath = options.databasePath
            || (process.env.ORION_DB_PATH ? path.resolve(process.env.ORION_DB_PATH) : path.join(__dirname, 'orion.db'));
        this.dbPath = dbPath;
        this.db = new sqlite3.Database(dbPath);
        this.db.configure('busyTimeout', 10000);
        this._txQueue = Promise.resolve();
        this.sessionCache = null;
    }

    get dialect() {
        return 'sqlite';
    }

    async init() {
        await this.run('PRAGMA journal_mode = WAL');
        await this.run('PRAGMA synchronous = NORMAL');
        await this.run('PRAGMA busy_timeout = 10000');
        await this.run('PRAGMA foreign_keys = ON');
        await this.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, appliedAt INTEGER NOT NULL)');
        const migrationDir = path.join(__dirname, 'migrations');
        const files = fs.readdirSync(migrationDir).filter((name) => /^\d+_[a-z0-9_]+\.js$/i.test(name)).sort();
        for (const filename of files) {
            const version = Number(filename.split('_')[0]);
            const applied = await this.get('SELECT version FROM schema_migrations WHERE version=?', [version]);
            if (applied) continue;
            const migration = require(path.join(migrationDir, filename));
            await this.withTransaction(async () => {
                await migration(this);
                await this.run('INSERT INTO schema_migrations (version,appliedAt) VALUES (?,?)', [version, Date.now()]);
            });
        }
    }

    ensureColumn(table, column, definition) {
        const allowedTables = new Set(['tasks', 'users', 'projects', 'updates', 'institutions']);
        const allowedColumns = new Set(['createdBy', 'organizationId', 'verificationStatus', 'description', 'priority']);
        const allowedDefs = new Set(['INTEGER', "TEXT NOT NULL DEFAULT 'unverified'", "TEXT DEFAULT ''", "TEXT DEFAULT 'normal'"]);
        if (!allowedTables.has(table) || !allowedColumns.has(column) || !allowedDefs.has(definition)) {
            return Promise.reject(new Error('Invalid schema migration'));
        }
        return this.all(`PRAGMA table_info(${table})`).then((columns) => {
            const exists = columns.some((entry) => entry.name === column);
            if (!exists) {
                return this.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            }
            return null;
        });
    }

    _invalidateCacheForSessionSql(sql, params) {
        if (this.sessionCache && typeof sql === 'string' && /sessions/i.test(sql)) {
            if (/update\s+sessions/i.test(sql) || /delete\s+from\s+sessions/i.test(sql)) {
                for (const p of params) {
                    if (typeof p === 'string' && p.length === 64) {
                        this.sessionCache.delete(p);
                    } else if (typeof p === 'number') {
                        this.sessionCache.invalidateUser(p);
                    }
                }
            }
        }
    }

    run(sql, params = []) {
        this._invalidateCacheForSessionSql(sql, params);
        return new Promise((resolve, reject) => {
            this.db.run(sql, params, function onRun(err) {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ lastID: this.lastID, changes: this.changes });
            });
        });
    }

    get(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(row);
            });
        });
    }

    all(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(rows);
            });
        });
    }

    each(sql, params = [], onRow) {
        return new Promise((resolve, reject) => {
            let callbackError = null;
            this.db.each(
                sql,
                params,
                (err, row) => {
                    if (callbackError) return;
                    if (err) {
                        callbackError = err;
                        return;
                    }
                    try {
                        onRow(row);
                    } catch (syncErr) {
                        callbackError = syncErr;
                    }
                },
                (completeErr, count) => {
                    if (callbackError) {
                        reject(callbackError);
                        return;
                    }
                    if (completeErr) {
                        reject(completeErr);
                        return;
                    }
                    resolve(count);
                }
            );
        });
    }

    withTransaction(work) {
        const execute = async () => {
            await this.run('BEGIN IMMEDIATE TRANSACTION');
            try {
                const result = await work();
                await this.run('COMMIT');
                return result;
            } catch (error) {
                try {
                    await this.run('ROLLBACK');
                } catch (_rollbackError) {
                    // Connection may already be rolled back after a failed statement.
                }
                throw error;
            }
        };

        const current = this._txQueue.then(execute, execute);
        this._txQueue = current.catch(() => {});
        return current;
    }

    close() {
        return new Promise((resolve, reject) => {
            this.db.close((err) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve();
            });
        });
    }
}

/**
 * Multi-pod PostgreSQL adapter using pg.Pool, AsyncLocalStorage-scoped BEGIN/COMMIT/ROLLBACK,
 * SELECT ... FOR UPDATE row locking, and cursor streaming in each().
 */
class PostgresDatabaseAdapter extends IDatabaseAdapter {
    constructor(connectionString, options = {}) {
        super();
        const pg = options.pgModule || require('pg');
        if (pg.types && typeof pg.types.setTypeParser === 'function') {
            pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
            pg.types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));
        }
        const Pool = options.Pool || pg.Pool;
        this.connectionString = connectionString;
        this.pool = options.pool || new Pool({
            connectionString,
            max: Number(process.env.PG_POOL_MAX || 20),
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 10000
        });
        this._txStorage = new AsyncLocalStorage();
        this.sessionCache = null;
    }

    get dialect() {
        return 'postgres';
    }

    async init() {
        await this.pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, appliedAt BIGINT NOT NULL)');
        const applied = await this.get('SELECT version FROM schema_migrations WHERE version = ?', [1]);
        if (!applied) {
            const schemaSqlPath = path.join(__dirname, 'migrations', 'postgres', '001_initial_schema.sql');
            const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');
            await this.withTransaction(async () => {
                const client = this._txStorage.getStore();
                await client.query(schemaSql);
                // Seed verified official government schemes using existing migrations 004, 008, 009
                const seed004 = require('./migrations/004_government_schemes');
                const seed008 = require('./migrations/008_expand_schemes_and_criteria');
                const seed009 = require('./migrations/009_structured_org_attributes');
                await seed004(this);
                await seed008(this);
                await seed009(this);
                await this.run('INSERT INTO schema_migrations (version, appliedAt) VALUES (?, ?) ON CONFLICT (version) DO NOTHING', [1, Date.now()]);
            });
        }
    }

    async ensureColumn(table, column, definition) {
        const cols = await this.all(`PRAGMA table_info(${table})`);
        if (!cols.some(c => String(c.name).toLowerCase() === column.toLowerCase())) {
            await this.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
    }

    _invalidateCacheForSessionSql(sql, params) {
        if (this.sessionCache && typeof sql === 'string' && /sessions/i.test(sql)) {
            if (/update\s+sessions/i.test(sql) || /delete\s+from\s+sessions/i.test(sql)) {
                for (const p of params) {
                    if (typeof p === 'string' && p.length === 64) {
                        this.sessionCache.delete(p);
                    } else if (typeof p === 'number') {
                        this.sessionCache.invalidateUser(p);
                    }
                }
            }
        }
    }

    async run(sql, params = []) {
        this._invalidateCacheForSessionSql(sql, params);
        const activeClient = this._txStorage.getStore();
        const pgSql = translateSqlToPostgres(sql, Boolean(activeClient));
        const executor = activeClient || this.pool;
        const result = await executor.query(pgSql, params);
        const lastID = result.rows && result.rows[0] && result.rows[0].id !== undefined
            ? Number(result.rows[0].id)
            : null;
        return { lastID, changes: result.rowCount || 0 };
    }

    async get(sql, params = []) {
        const activeClient = this._txStorage.getStore();
        const pgSql = translateSqlToPostgres(sql, Boolean(activeClient));
        const executor = activeClient || this.pool;
        const result = await executor.query(pgSql, params);
        return result.rows && result.rows[0] ? normalizePgRow(result.rows[0]) : undefined;
    }

    async all(sql, params = []) {
        const activeClient = this._txStorage.getStore();
        const pgSql = translateSqlToPostgres(sql, Boolean(activeClient));
        const executor = activeClient || this.pool;
        const result = await executor.query(pgSql, params);
        return (result.rows || []).map(normalizePgRow);
    }

    async each(sql, params = [], onRow) {
        const activeClient = this._txStorage.getStore();
        const pgSql = translateSqlToPostgres(sql, Boolean(activeClient));
        const cursorName = `orion_cur_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
        const client = activeClient || await this.pool.connect();
        let ownTx = false;
        let count = 0;

        try {
            if (!activeClient) {
                await client.query('BEGIN');
                ownTx = true;
            }
            await client.query(`DECLARE ${cursorName} NO SCROLL CURSOR FOR ${pgSql}`, params);
            try {
                while (true) {
                    const batch = await client.query(`FETCH 500 FROM ${cursorName}`);
                    if (!batch.rows || batch.rows.length === 0) break;
                    for (const row of batch.rows) {
                        onRow(normalizePgRow(row));
                        count += 1;
                    }
                }
            } finally {
                await client.query(`CLOSE ${cursorName}`).catch(() => {});
            }
            if (ownTx) await client.query('COMMIT');
            return count;
        } catch (err) {
            if (ownTx) await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            if (!activeClient) client.release();
        }
    }

    async withTransaction(work) {
        const existingClient = this._txStorage.getStore();
        if (existingClient) {
            // Re-entrant nested transaction uses SAVEPOINT on the same client
            const sp = `sp_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
            await existingClient.query(`SAVEPOINT ${sp}`);
            try {
                const res = await work();
                await existingClient.query(`RELEASE SAVEPOINT ${sp}`);
                return res;
            } catch (err) {
                await existingClient.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
                throw err;
            }
        }

        const client = await this.pool.connect();
        await client.query('BEGIN');
        try {
            const result = await this._txStorage.run(client, work);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch (_rollbackErr) {}
            throw error;
        } finally {
            client.release();
        }
    }

    async close() {
        await this.pool.end();
    }
}

function createDatabaseAdapter(options = {}) {
    const databaseUrl = options.databaseUrl !== undefined ? options.databaseUrl : process.env.DATABASE_URL;
    if (databaseUrl && String(databaseUrl).trim()) {
        return new PostgresDatabaseAdapter(String(databaseUrl).trim(), options);
    }
    return new SqliteDatabaseAdapter(options);
}

module.exports = {
    IDatabaseAdapter,
    SqliteDatabaseAdapter,
    PostgresDatabaseAdapter,
    createDatabaseAdapter,
    translateSqlToPostgres,
    normalizePgRow
};
