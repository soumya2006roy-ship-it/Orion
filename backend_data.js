'use strict';

const { logError } = require('./logger');
const {
    IDatabaseAdapter,
    SqliteDatabaseAdapter,
    PostgresDatabaseAdapter,
    createDatabaseAdapter
} = require('./db_adapter');

class BackendData {
    constructor(options = {}) {
        this.adapter = options.adapter || createDatabaseAdapter(options);
        if (this.adapter.db) {
            this.db = this.adapter.db;
        }
        this._sessionCache = null;
    }

    get dialect() {
        return this.adapter.dialect;
    }

    set sessionCache(cache) {
        this._sessionCache = cache;
        this.adapter.sessionCache = cache;
    }

    get sessionCache() {
        return this._sessionCache;
    }

    init() {
        return this.adapter.init();
    }

    ensureColumn(table, column, definition) {
        return this.adapter.ensureColumn(table, column, definition);
    }

    run(sql, params = []) {
        return this.adapter.run(sql, params);
    }

    get(sql, params = []) {
        return this.adapter.get(sql, params);
    }

    all(sql, params = []) {
        return this.adapter.all(sql, params);
    }

    each(sql, params = [], onRow) {
        return this.adapter.each(sql, params, onRow);
    }

    async createSession(tokenHash, userId, expiresAt) {
        await this.run('INSERT INTO sessions (tokenHash,userId,createdAt,expiresAt) VALUES (?,?,?,?)', [tokenHash, userId, Date.now(), expiresAt]);
    }

    getSession(tokenHash) {
        return this.get('SELECT userId,expiresAt FROM sessions WHERE tokenHash=?', [tokenHash]);
    }

    deleteSession(tokenHash) {
        return this.run('DELETE FROM sessions WHERE tokenHash=?', [tokenHash]);
    }

    deleteSessionsForUser(userId) {
        return this.run('DELETE FROM sessions WHERE userId=?', [userId]);
    }

    deleteExpiredSessions(now = Date.now()) {
        return this.run('DELETE FROM sessions WHERE expiresAt<=?', [now]);
    }

    createPasswordResetToken(tokenHash, userId, expiresAt) {
        return this.run('INSERT INTO password_reset_tokens (tokenHash,userId,createdAt,expiresAt,usedAt) VALUES (?,?,?,?,NULL)', [tokenHash, userId, Date.now(), expiresAt]);
    }

    getPasswordResetToken(tokenHash) {
        return this.get('SELECT tokenHash,userId,expiresAt,usedAt FROM password_reset_tokens WHERE tokenHash=?', [tokenHash]);
    }

    deletePasswordResetTokensForUser(userId) {
        return this.run('DELETE FROM password_reset_tokens WHERE userId=?', [userId]);
    }

    consumePasswordResetToken(tokenHash, now = Date.now()) {
        return this.run('UPDATE password_reset_tokens SET usedAt=? WHERE tokenHash=? AND usedAt IS NULL AND expiresAt>?', [now, tokenHash, now]);
    }

    withTransaction(work) {
        return this.adapter.withTransaction(work);
    }

    addUpdate(author, text, organizationId = null) {
        return this.run(
            'INSERT INTO updates (author, text, timestamp, organizationId) VALUES (?, ?, ?, ?)',
            [String(author || 'System'), String(text || ''), Date.now(), organizationId == null ? null : Number(organizationId)]
        ).catch((err) => {
            logError('system_update_write_failed', err);
        });
    }

    close() {
        return this.adapter.close();
    }
}

module.exports = {
    BackendData,
    IDatabaseAdapter,
    SqliteDatabaseAdapter,
    PostgresDatabaseAdapter,
    createDatabaseAdapter
};
