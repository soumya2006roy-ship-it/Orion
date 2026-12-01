'use strict';

const { logError } = require('./logger');

/**
 * Cache interface for session lookups and cross-node invalidation.
 */
class ICache {
    get(_key) { throw new Error('ICache.get() not implemented'); }
    set(_key, _value, _expiresAt) { throw new Error('ICache.set() not implemented'); }
    delete(_key) { throw new Error('ICache.delete() not implemented'); }
    invalidateUser(_userId) { throw new Error('ICache.invalidateUser() not implemented'); }
    clear() { throw new Error('ICache.clear() not implemented'); }
    size() { throw new Error('ICache.size() not implemented'); }
    async close() {}
}

/**
 * Bounded in-memory LRU + TTL session cache (zero-setup single-node default).
 */
class InMemorySessionCache extends ICache {
    constructor(maxEntries = 2000, ttlMs = 45000) {
        super();
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.cache = new Map();
        this.hits = 0;
        this.misses = 0;
    }

    get(tokenHash) {
        if (!tokenHash) return null;
        const entry = this.cache.get(tokenHash);
        if (!entry) {
            this.misses++;
            return null;
        }
        const now = Date.now();
        if (entry.expiresAt <= now || (now - entry.cachedAt) > this.ttlMs) {
            this.cache.delete(tokenHash);
            this.misses++;
            return null;
        }
        // Refresh LRU order
        this.cache.delete(tokenHash);
        this.cache.set(tokenHash, entry);
        this.hits++;
        return entry.userId;
    }

    set(tokenHash, userId, expiresAt) {
        if (!tokenHash) return;
        if (this.cache.size >= this.maxEntries) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
        this.cache.set(tokenHash, {
            userId: Number(userId),
            expiresAt: Number(expiresAt),
            cachedAt: Date.now()
        });
    }

    delete(tokenHash) {
        if (!tokenHash) return;
        this.cache.delete(tokenHash);
    }

    invalidateUser(userId) {
        if (!userId) return;
        const targetId = Number(userId);
        for (const [key, entry] of this.cache.entries()) {
            if (entry.userId === targetId) {
                this.cache.delete(key);
            }
        }
    }

    clear() {
        this.cache.clear();
        this.hits = 0;
        this.misses = 0;
    }

    size() {
        return this.cache.size;
    }
}

/**
 * Distributed Redis session cache with native Redis PX TTLs and Pub/Sub L1 invalidation
 * across multiple application replicas.
 */
class RedisSessionCache extends ICache {
    constructor(redisUrl, {
        maxEntries = 2000,
        ttlMs = 45000,
        keyPrefix = 'orion:sess:',
        channel = 'orion:session:invalidate',
        RedisClient = null
    } = {}) {
        super();
        const Redis = RedisClient || require('ioredis');
        this.ttlMs = ttlMs;
        this.keyPrefix = keyPrefix;
        this.userPrefix = `${keyPrefix}user:`;
        this.channel = channel;
        this.localL1 = new InMemorySessionCache(maxEntries, ttlMs);
        this.hits = 0;
        this.misses = 0;

        this.client = typeof redisUrl === 'string'
            ? new Redis(redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true, lazyConnect: false })
            : redisUrl.client;
        this.subscriber = typeof redisUrl === 'string'
            ? new Redis(redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true, lazyConnect: false })
            : redisUrl.subscriber;

        this._ready = this._initSubscriber();
    }

    async _initSubscriber() {
        if (!this.subscriber) return;
        this.subscriber.on('message', (chan, payload) => {
            if (chan !== this.channel) return;
            try {
                const msg = JSON.parse(payload);
                if (msg.type === 'token' && msg.tokenHash) {
                    this.localL1.delete(msg.tokenHash);
                } else if (msg.type === 'user' && msg.userId) {
                    this.localL1.invalidateUser(msg.userId);
                } else if (msg.type === 'clear') {
                    this.localL1.clear();
                }
            } catch (_e) {}
        });
        await this.subscriber.subscribe(this.channel);
    }

    _tokenKey(tokenHash) {
        return `${this.keyPrefix}${tokenHash}`;
    }

    _userSetKey(userId) {
        return `${this.userPrefix}${Number(userId)}`;
    }

    async get(tokenHash) {
        if (!tokenHash) return null;
        await this._ready;
        const l1Hit = this.localL1.get(tokenHash);
        if (l1Hit !== null) {
            this.hits++;
            return l1Hit;
        }
        try {
            const raw = await this.client.get(this._tokenKey(tokenHash));
            if (!raw) {
                this.misses++;
                return null;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || Number(parsed.expiresAt) <= Date.now()) {
                await this.client.del(this._tokenKey(tokenHash));
                this.misses++;
                return null;
            }
            this.localL1.set(tokenHash, Number(parsed.userId), Number(parsed.expiresAt));
            this.hits++;
            return Number(parsed.userId);
        } catch (err) {
            logError('redis_session_get_failed', err);
            this.misses++;
            return null;
        }
    }

    async set(tokenHash, userId, expiresAt) {
        if (!tokenHash) return;
        await this._ready;
        const remainingMs = Math.max(1000, Number(expiresAt) - Date.now());
        const ttl = Math.min(this.ttlMs, remainingMs);
        this.localL1.set(tokenHash, Number(userId), Number(expiresAt));
        try {
            const payload = JSON.stringify({ userId: Number(userId), expiresAt: Number(expiresAt) });
            await this.client.set(this._tokenKey(tokenHash), payload, 'PX', ttl);
            await this.client.sadd(this._userSetKey(userId), tokenHash);
            await this.client.pexpire(this._userSetKey(userId), remainingMs);
        } catch (err) {
            logError('redis_session_set_failed', err);
        }
    }

    async delete(tokenHash) {
        if (!tokenHash) return;
        await this._ready;
        this.localL1.delete(tokenHash);
        try {
            await this.client.del(this._tokenKey(tokenHash));
            await this.client.publish(this.channel, JSON.stringify({ type: 'token', tokenHash }));
        } catch (err) {
            logError('redis_session_delete_failed', err);
        }
    }

    async invalidateUser(userId) {
        if (!userId) return;
        await this._ready;
        const targetId = Number(userId);
        this.localL1.invalidateUser(targetId);
        try {
            const setKey = this._userSetKey(targetId);
            const hashes = await this.client.smembers(setKey);
            if (Array.isArray(hashes) && hashes.length > 0) {
                await this.client.del(...hashes.map(h => this._tokenKey(h)));
            }
            await this.client.del(setKey);
            await this.client.publish(this.channel, JSON.stringify({ type: 'user', userId: targetId }));
        } catch (err) {
            logError('redis_session_invalidate_user_failed', err);
        }
    }

    async clear() {
        this.localL1.clear();
        this.hits = 0;
        this.misses = 0;
        try {
            const keys = await this.client.keys(`${this.keyPrefix}*`);
            if (Array.isArray(keys) && keys.length > 0) {
                await this.client.del(...keys);
            }
            await this.client.publish(this.channel, JSON.stringify({ type: 'clear' }));
        } catch (err) {
            logError('redis_session_clear_failed', err);
        }
    }

    size() {
        return this.localL1.size();
    }

    async close() {
        try {
            if (this.subscriber && typeof this.subscriber.quit === 'function') await this.subscriber.quit();
        } catch (_e) {}
        try {
            if (this.client && typeof this.client.quit === 'function') await this.client.quit();
        } catch (_e) {}
    }
}

function createSessionCache(options = {}) {
    const redisUrl = options.redisUrl !== undefined ? options.redisUrl : process.env.REDIS_URL;
    if (redisUrl && String(redisUrl).trim()) {
        return new RedisSessionCache(String(redisUrl).trim(), options);
    }
    return new InMemorySessionCache(options.maxEntries || 2000, options.ttlMs || 45000);
}

module.exports = {
    ICache,
    InMemorySessionCache,
    RedisSessionCache,
    createSessionCache
};
