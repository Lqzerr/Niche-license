import {
    formatDuration,
    generateKey,
    hashHwid,
    hashKey,
    licenseStatus,
    maskKey,
    normalizeKey,
    parseDuration,
} from './keys.js';

const DISCORD_ID_RE = /^\d{17,20}$/;
const HWID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const REF_RE = /^#?(\d{1,15})$/;
// The injected client sends a license check every 4 seconds. A holder counts as in game
// while the last client check is no older than this window.
const CLIENT_ONLINE_WINDOW_MS = 15_000;

export class LicenseError extends Error {
    constructor(code, message, httpStatus = 400) {
        super(message);
        this.name = 'LicenseError';
        this.code = code;
        this.httpStatus = httpStatus;
    }
}

function toNumberOrNull(value) {
    return value == null ? null : Number(value);
}

function rowToLicense(row, now) {
    const base = {
        id: Number(row.id),
        keyMask: row.key_mask,
        durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
        durationLabel: formatDuration(row.duration_seconds == null ? null : Number(row.duration_seconds)),
        lifetime: row.duration_seconds == null,
        createdAt: Number(row.created_at),
        createdBy: row.created_by,
        note: row.note ?? null,
        discordUserId: row.discord_user_id ?? null,
        discordUsername: row.discord_username ?? null,
        assignedBy: row.assigned_by ?? null,
        assignedAt: toNumberOrNull(row.assigned_at),
        startsAt: toNumberOrNull(row.starts_at),
        expiresAt: toNumberOrNull(row.expires_at),
        hwidBound: Boolean(row.hwid_hash),
        hwidBoundAt: toNumberOrNull(row.hwid_bound_at),
        revokedAt: toNumberOrNull(row.revoked_at),
        revokedBy: row.revoked_by ?? null,
        revokeReason: row.revoke_reason ?? null,
        lastUsedAt: toNumberOrNull(row.last_used_at),
        clientLastSeenAt: toNumberOrNull(row.client_last_seen_at),
        inGame: row.client_last_seen_at != null && now - Number(row.client_last_seen_at) <= CLIENT_ONLINE_WINDOW_MS,
    };
    return { ...base, status: licenseStatus(base, now) };
}

export function toApiLicense(license) {
    return {
        id: license.id,
        keyMask: license.keyMask,
        status: license.status,
        durationSeconds: license.durationSeconds,
        durationLabel: license.durationLabel,
        lifetime: license.lifetime,
        createdAt: license.createdAt,
        startsAt: license.startsAt,
        expiresAt: license.expiresAt,
        discordUserId: license.discordUserId,
        discordUsername: license.discordUsername,
        hwidBound: license.hwidBound,
        note: license.note,
    };
}

export function validateDiscordId(id, label = 'Discord user ID') {
    const value = String(id ?? '').trim();
    if (!DISCORD_ID_RE.test(value)) {
        throw new LicenseError('invalid_user', `${label} is not valid.`);
    }
    return value;
}

export class LicenseService {
    constructor(db, { ownerIds = [], now = () => Date.now() } = {}) {
        this.db = db;
        this.ownerIds = new Set(ownerIds.map(String));
        this.now = now;
    }

    isOwner(discordUserId) {
        return this.ownerIds.has(String(discordUserId));
    }

    nowMs() {
        return this.now();
    }

    rowByHash(keyHash) {
        return this.db.prepare('SELECT * FROM licenses WHERE key_hash = ?').get(keyHash);
    }

    rowById(id) {
        return this.db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
    }

    getRowByRef(ref) {
        if (typeof ref !== 'string' && typeof ref !== 'number') {
            throw new LicenseError('invalid_ref', 'Give a license ID like #12 or a full license key.');
        }
        const text = String(ref).trim();
        const idMatch = REF_RE.exec(text);
        if (idMatch) {
            const row = this.rowById(Number(idMatch[1]));
            if (!row) throw new LicenseError('not_found', 'No license matches that ID or key.', 404);
            return row;
        }
        const normalized = normalizeKey(text);
        if (!normalized) {
            throw new LicenseError('invalid_ref', 'Give a license ID like #12 or a full license key.');
        }
        const row = this.rowByHash(hashKey(normalized));
        if (!row) throw new LicenseError('not_found', 'No license matches that ID or key.', 404);
        return row;
    }

    getLicense(ref) {
        return rowToLicense(this.getRowByRef(ref), this.nowMs());
    }

    createLicenses({ amount = 1, duration, createdBy, discordUserId = null, discordUsername = null, note = null }) {
        const parsedDuration = typeof duration === 'string' ? parseDuration(duration) : duration;
        if (!parsedDuration) {
            throw new LicenseError('invalid_duration', 'Use a duration such as 1d, 2d, 7d, 30d or lifetime.');
        }
        const count = Number(amount);
        if (!Number.isInteger(count) || count < 1 || count > 25) {
            throw new LicenseError('invalid_amount', 'Amount must be a whole number from 1 to 25.');
        }
        if (discordUserId != null) {
            discordUserId = validateDiscordId(discordUserId);
            if (count > 1) {
                throw new LicenseError('invalid_user', 'Assign a Discord user only when generating one key.');
            }
        } else {
            discordUserId = null;
        }
        if (typeof createdBy !== 'string' || !createdBy.trim()) {
            throw new LicenseError('invalid_creator', 'The creator ID is missing.');
        }
        let cleanNote = null;
        if (note != null) {
            cleanNote = String(note).trim().slice(0, 100);
            if (!cleanNote) cleanNote = null;
        }
        const now = this.nowMs();
        const durationSeconds = parsedDuration.lifetime ? null : parsedDuration.seconds;
        const insert = this.db.prepare(`
            INSERT INTO licenses (
                key_hash, key_mask, duration_seconds, created_at, created_by, note,
                discord_user_id, discord_username, assigned_by, assigned_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const created = [];
        for (let i = 0; i < count; i += 1) {
            let key = null;
            let normalized = null;
            let hash = null;
            for (let attempt = 0; attempt < 8; attempt += 1) {
                key = generateKey();
                normalized = normalizeKey(key);
                hash = hashKey(normalized);
                if (!this.rowByHash(hash)) break;
                hash = null;
            }
            if (!hash) throw new Error('Could not generate a unique key.');
            const mask = maskKey(normalized);
            const assigned = discordUserId != null;
            const result = insert.run(
                hash,
                mask,
                durationSeconds,
                now,
                createdBy,
                cleanNote,
                discordUserId,
                assigned ? discordUsername ?? null : null,
                assigned ? createdBy : null,
                assigned ? now : null,
            );
            const row = this.rowById(Number(result.lastInsertRowid));
            created.push({ key, license: rowToLicense(row, now) });
        }
        return created;
    }

    redeemKey({ key, discordUserId, discordUsername = null }) {
        const userId = validateDiscordId(discordUserId);
        const normalized = normalizeKey(key);
        if (!normalized) {
            throw new LicenseError('invalid_key', 'That is not a valid Niche license key.');
        }
        const row = this.rowByHash(hashKey(normalized));
        if (!row) throw new LicenseError('not_found', 'That license key does not exist.', 404);
        const now = this.nowMs();
        const license = rowToLicense(row, now);
        if (license.status === 'revoked') {
            throw new LicenseError('revoked', 'This license key was revoked.', 403);
        }
        if (license.status === 'expired') {
            throw new LicenseError('expired', 'This license key has expired.', 403);
        }
        if (row.discord_user_id && row.discord_user_id !== userId) {
            throw new LicenseError('already_claimed', 'This license key is already claimed by another Discord account.', 409);
        }
        const startsAt = row.starts_at ?? now;
        const expiresAt = row.expires_at ?? (row.duration_seconds == null ? null : startsAt + Number(row.duration_seconds) * 1000);
        this.db.prepare(`
            UPDATE licenses
            SET discord_user_id = ?, discord_username = ?, assigned_at = COALESCE(assigned_at, ?),
                starts_at = ?, expires_at = ?
            WHERE id = ?
        `).run(userId, discordUsername ?? row.discord_username ?? null, now, startsAt, expiresAt, row.id);
        return rowToLicense(this.rowById(row.id), now);
    }

    activate({ key, hwid, discordUserId = null, discordUsername = null }) {
        const normalized = normalizeKey(key);
        if (!normalized) {
            throw new LicenseError('invalid_key', 'That is not a valid Niche license key.');
        }
        if (typeof hwid !== 'string' || !HWID_RE.test(hwid)) {
            throw new LicenseError('invalid_hwid', 'The machine ID is not valid.');
        }
        if (discordUserId != null) discordUserId = validateDiscordId(discordUserId);
        const row = this.rowByHash(hashKey(normalized));
        if (!row) throw new LicenseError('not_found', 'That license key does not exist.', 404);
        const now = this.nowMs();
        const license = rowToLicense(row, now);
        if (license.status === 'revoked') {
            throw new LicenseError('revoked', 'This license key was revoked.', 403);
        }
        if (license.status === 'expired') {
            throw new LicenseError('expired', 'This license key has expired.', 403);
        }
        const hwidHash = hashHwid(hwid);
        if (row.hwid_hash && row.hwid_hash === hwidHash) {
            // Already activated on this PC: keep it working even if Discord is not connected right now.
            const startsAt = row.starts_at ?? now;
            const expiresAt = row.expires_at ?? (row.duration_seconds == null ? null : startsAt + Number(row.duration_seconds) * 1000);
            this.db.prepare('UPDATE licenses SET starts_at = ?, expires_at = ?, last_used_at = ? WHERE id = ?')
                .run(startsAt, expiresAt, now, row.id);
            return rowToLicense(this.rowById(row.id), now);
        }
        if (row.hwid_hash) {
            throw new LicenseError('hwid_mismatch', 'This license key is already activated on another PC. Ask the owner to reset it.', 409);
        }
        if (row.discord_user_id) {
            if (!discordUserId) {
                throw new LicenseError('discord_required', 'This license key belongs to a Discord account. Connect that Discord account in NicheInjector first.', 403);
            }
            if (row.discord_user_id !== discordUserId) {
                throw new LicenseError('discord_mismatch', 'This license key belongs to a different Discord account.', 403);
            }
        }
        const bindDiscord = !row.discord_user_id && discordUserId != null;
        const boundDiscordId = row.discord_user_id ?? (bindDiscord ? discordUserId : null);
        const boundDiscordName = row.discord_username ?? (bindDiscord ? discordUsername ?? null : null);
        const startsAt = row.starts_at ?? now;
        const expiresAt = row.expires_at ?? (row.duration_seconds == null ? null : startsAt + Number(row.duration_seconds) * 1000);
        this.db.prepare(`
            UPDATE licenses
            SET discord_user_id = ?, discord_username = ?,
                assigned_at = CASE WHEN ? IS NOT NULL THEN COALESCE(assigned_at, ?) ELSE assigned_at END,
                hwid_hash = ?, hwid_bound_at = ?, starts_at = ?, expires_at = ?, last_used_at = ?
            WHERE id = ?
        `).run(boundDiscordId, boundDiscordName, boundDiscordId, now, hwidHash, now, startsAt, expiresAt, now, row.id);
        return rowToLicense(this.rowById(row.id), now);
    }

    validate({ key, hwid, client = false }) {
        const normalized = normalizeKey(key);
        if (!normalized) {
            throw new LicenseError('invalid_key', 'That is not a valid Niche license key.');
        }
        if (typeof hwid !== 'string' || !HWID_RE.test(hwid)) {
            throw new LicenseError('invalid_hwid', 'The machine ID is not valid.');
        }
        const row = this.rowByHash(hashKey(normalized));
        if (!row) throw new LicenseError('not_found', 'That license key does not exist.', 404);
        const now = this.nowMs();
        const license = rowToLicense(row, now);
        if (license.status === 'revoked') {
            throw new LicenseError('revoked', 'This license key was revoked.', 403);
        }
        if (license.status === 'expired') {
            throw new LicenseError('expired', 'This license key has expired.', 403);
        }
        if (!row.hwid_hash) {
            throw new LicenseError('not_activated', 'This license key is not activated on a PC yet.', 409);
        }
        if (row.hwid_hash !== hashHwid(hwid)) {
            throw new LicenseError('hwid_mismatch', 'This license key is activated on a different PC.', 409);
        }
        if (client === true) {
            // Called by the injected client. Mark it as in game and remember the last check.
            this.db.prepare('UPDATE licenses SET last_used_at = ?, client_last_seen_at = ? WHERE id = ?')
                .run(now, now, row.id);
        } else {
            this.db.prepare('UPDATE licenses SET last_used_at = ? WHERE id = ?').run(now, row.id);
        }
        return rowToLicense(this.rowById(row.id), now);
    }

    list({ status = 'all', discordUserId = null, page = 1, pageSize = 10 } = {}) {
        const now = this.nowMs();
        const cleanStatus = String(status ?? 'all').toLowerCase();
        if (!['all', 'active', 'unused', 'expired', 'revoked'].includes(cleanStatus)) {
            throw new LicenseError('invalid_status', 'Unknown license status.');
        }
        const pageNumber = Math.max(1, Math.floor(Number(page) || 1));
        const size = Math.max(1, Math.min(25, Math.floor(Number(pageSize) || 10)));
        const where = [];
        const params = [];
        if (discordUserId != null) {
            where.push('discord_user_id = ?');
            params.push(validateDiscordId(discordUserId));
        }
        if (cleanStatus === 'revoked') {
            where.push('revoked_at IS NOT NULL');
        } else if (cleanStatus === 'expired') {
            where.push('revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?');
            params.push(now);
        } else if (cleanStatus === 'active') {
            where.push('revoked_at IS NULL AND starts_at IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)');
            params.push(now);
        } else if (cleanStatus === 'unused') {
            where.push('revoked_at IS NULL AND starts_at IS NULL');
        }
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRow = this.db.prepare(`SELECT COUNT(*) AS total FROM licenses ${clause}`).get(...params);
        const total = Number(totalRow?.total ?? 0);
        const pages = Math.max(1, Math.ceil(total / size));
        const rows = this.db.prepare(`SELECT * FROM licenses ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
            .all(...params, size, (pageNumber - 1) * size);
        return {
            items: rows.map((row) => rowToLicense(row, now)),
            total,
            page: pageNumber,
            pageSize: size,
            pages,
        };
    }

    getUserLicenses(discordUserId, limit = 25) {
        const userId = validateDiscordId(discordUserId);
        const now = this.nowMs();
        const rows = this.db.prepare(`
            SELECT * FROM licenses WHERE discord_user_id = ?
            ORDER BY (revoked_at IS NULL AND starts_at IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)) DESC, id DESC
            LIMIT ?
        `).all(userId, now, Math.max(1, Math.min(50, Number(limit) || 25)));
        return rows.map((row) => rowToLicense(row, now));
    }

    revoke(ref, { actorId, reason = null }) {
        const row = this.getRowByRef(ref);
        const now = this.nowMs();
        if (row.revoked_at) throw new LicenseError('already_revoked', 'This license is already revoked.', 409);
        const cleanReason = reason == null ? null : String(reason).trim().slice(0, 200) || null;
        this.db.prepare('UPDATE licenses SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ?')
            .run(now, String(actorId), cleanReason, row.id);
        return rowToLicense(this.rowById(row.id), now);
    }

    restore(ref) {
        const row = this.getRowByRef(ref);
        if (!row.revoked_at) throw new LicenseError('not_revoked', 'This license is not revoked.', 409);
        this.db.prepare('UPDATE licenses SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE id = ?')
            .run(row.id);
        return rowToLicense(this.rowById(row.id), this.nowMs());
    }

    extend(ref, durationInput) {
        const duration = typeof durationInput === 'string' ? parseDuration(durationInput) : durationInput;
        if (!duration) throw new LicenseError('invalid_duration', 'Use a duration such as 1d, 2d, 7d, 30d or lifetime.');
        const row = this.getRowByRef(ref);
        if (row.duration_seconds == null) {
            throw new LicenseError('already_lifetime', 'This license is already lifetime.', 409);
        }
        const now = this.nowMs();
        let durationSeconds = Number(row.duration_seconds);
        let expiresAt = row.expires_at == null ? null : Number(row.expires_at);
        if (duration.lifetime) {
            durationSeconds = null;
            expiresAt = null;
        } else if (row.starts_at == null) {
            durationSeconds += duration.seconds;
        } else {
            const base = Math.max(now, expiresAt ?? now);
            expiresAt = base + duration.seconds * 1000;
        }
        this.db.prepare('UPDATE licenses SET duration_seconds = ?, expires_at = ? WHERE id = ?')
            .run(durationSeconds, expiresAt, row.id);
        return rowToLicense(this.rowById(row.id), now);
    }

    setDuration(ref, durationInput) {
        const duration = typeof durationInput === 'string' ? parseDuration(durationInput) : durationInput;
        if (!duration) throw new LicenseError('invalid_duration', 'Use a duration such as 1d, 2d, 7d, 30d or lifetime.');
        const row = this.getRowByRef(ref);
        const now = this.nowMs();
        let durationSeconds;
        let startsAt = row.starts_at;
        let expiresAt;
        if (duration.lifetime) {
            durationSeconds = null;
            expiresAt = null;
        } else {
            durationSeconds = duration.seconds;
            if (row.starts_at == null) {
                startsAt = null;
                expiresAt = null;
            } else {
                startsAt = now;
                expiresAt = now + duration.seconds * 1000;
            }
        }
        this.db.prepare('UPDATE licenses SET duration_seconds = ?, starts_at = ?, expires_at = ? WHERE id = ?')
            .run(durationSeconds, startsAt, expiresAt, row.id);
        return rowToLicense(this.rowById(row.id), now);
    }

    resetHwid(ref) {
        const row = this.getRowByRef(ref);
        const now = this.nowMs();
        if (!row.hwid_hash) {
            return { changed: false, license: rowToLicense(row, now) };
        }
        this.db.prepare('UPDATE licenses SET hwid_hash = NULL, hwid_bound_at = NULL WHERE id = ?').run(row.id);
        return { changed: true, license: rowToLicense(this.rowById(row.id), now) };
    }

    assign(ref, { discordUserId, discordUsername = null, actorId }) {
        const userId = validateDiscordId(discordUserId);
        const row = this.getRowByRef(ref);
        const now = this.nowMs();
        const previousUserId = row.discord_user_id ?? null;
        this.db.prepare(`
            UPDATE licenses
            SET discord_user_id = ?, discord_username = ?, assigned_by = ?, assigned_at = ?
            WHERE id = ?
        `).run(userId, discordUsername ?? null, String(actorId), now, row.id);
        return {
            license: rowToLicense(this.rowById(row.id), now),
            previousUserId,
            changed: previousUserId !== userId,
        };
    }

    unassign(ref) {
        const row = this.getRowByRef(ref);
        const now = this.nowMs();
        const previousUserId = row.discord_user_id ?? null;
        this.db.prepare(`
            UPDATE licenses
            SET discord_user_id = NULL, discord_username = NULL, assigned_by = NULL, assigned_at = NULL
            WHERE id = ?
        `).run(row.id);
        return { license: rowToLicense(this.rowById(row.id), now), previousUserId };
    }

    delete(ref) {
        const row = this.getRowByRef(ref);
        const license = rowToLicense(row, this.nowMs());
        this.db.prepare('DELETE FROM licenses WHERE id = ?').run(row.id);
        return license;
    }

    // Active licenses are the people who can use the client right now: started, not revoked, not expired.
    activeLicenses() {
        const now = this.nowMs();
        const rows = this.db.prepare(`
            SELECT * FROM licenses
            WHERE revoked_at IS NULL AND starts_at IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY COALESCE(last_used_at, starts_at) DESC, id DESC
        `).all(now);
        return rows.map((row) => rowToLicense(row, now));
    }

    stats() {
        const now = this.nowMs();
        const count = (sql, ...params) => Number(this.db.prepare(sql).get(...params)?.total ?? 0);
        return {
            total: count('SELECT COUNT(*) AS total FROM licenses'),
            active: count(
                'SELECT COUNT(*) AS total FROM licenses WHERE revoked_at IS NULL AND starts_at IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)',
                now,
            ),
            unused: count('SELECT COUNT(*) AS total FROM licenses WHERE revoked_at IS NULL AND starts_at IS NULL'),
            expired: count(
                'SELECT COUNT(*) AS total FROM licenses WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?',
                now,
            ),
            revoked: count('SELECT COUNT(*) AS total FROM licenses WHERE revoked_at IS NOT NULL'),
            lifetime: count('SELECT COUNT(*) AS total FROM licenses WHERE duration_seconds IS NULL'),
            assigned: count('SELECT COUNT(*) AS total FROM licenses WHERE discord_user_id IS NOT NULL'),
            activated: count('SELECT COUNT(*) AS total FROM licenses WHERE hwid_hash IS NOT NULL'),
            createdToday: count('SELECT COUNT(*) AS total FROM licenses WHERE created_at >= ?', now - 24 * 60 * 60 * 1000),
        };
    }
}
