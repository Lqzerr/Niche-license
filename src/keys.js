import { createHash, randomInt } from 'node:crypto';

export const KEY_PREFIX = 'NICHE';
// No I, O, 0 or 1, so keys are easy to read and type.
export const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const KEY_BODY_LENGTH = 16;

export const DURATION_CHOICES = [
    { name: '1 day', value: '1d' },
    { name: '2 days', value: '2d' },
    { name: '3 days', value: '3d' },
    { name: '7 days', value: '7d' },
    { name: '14 days', value: '14d' },
    { name: '30 days', value: '30d' },
    { name: '90 days', value: '90d' },
    { name: '180 days', value: '180d' },
    { name: '1 year', value: '365d' },
    { name: 'Lifetime', value: 'lifetime' },
];

export function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function generateKey() {
    let body = '';
    for (let i = 0; i < KEY_BODY_LENGTH; i += 1) {
        body += KEY_ALPHABET[randomInt(KEY_ALPHABET.length)];
    }
    return `${KEY_PREFIX}-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`;
}

// Accepts keys with or without dashes, spaces or the NICHE prefix.
export function normalizeKey(input) {
    if (typeof input !== 'string') return null;
    let cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, '');
    if (cleaned.startsWith(KEY_PREFIX)) cleaned = cleaned.slice(KEY_PREFIX.length);
    if (cleaned.length !== KEY_BODY_LENGTH) return null;
    for (const char of cleaned) {
        if (!KEY_ALPHABET.includes(char)) return null;
    }
    return `${KEY_PREFIX}-${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}-${cleaned.slice(8, 12)}-${cleaned.slice(12, 16)}`;
}

export function hashKey(normalizedKey) {
    return sha256Hex(`niche-license-key:${normalizedKey}`);
}

export function hashHwid(hwid) {
    return sha256Hex(`niche-license-hwid:${hwid}`);
}

export function maskKey(normalizedKey) {
    const body = normalizedKey.slice(KEY_PREFIX.length + 1).replace(/-/g, '');
    return `${KEY_PREFIX}-${body.slice(0, 4)}-****-****-${body.slice(12, 16)}`;
}

const UNITS = {
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
    w: 7 * 24 * 60 * 60,
    y: 365 * 24 * 60 * 60,
};
const MAX_DURATION_SECONDS = 100 * UNITS.y;

export function parseDuration(input) {
    if (typeof input !== 'string') return null;
    const text = input.trim().toLowerCase();
    if (!text) return null;
    if (['lifetime', 'life', 'forever', 'permanent'].includes(text)) {
        return { lifetime: true, seconds: null, label: 'Lifetime' };
    }
    const match = /^(\d+)\s*([a-z]+)$/.exec(text);
    if (!match) return null;
    const amount = Number(match[1]);
    const words = match[2];
    let unit = null;
    if (words === 'm' || words === 'min' || words === 'mins' || words === 'minute' || words === 'minutes') unit = 'm';
    else if (words === 'h' || words === 'hr' || words === 'hrs' || words === 'hour' || words === 'hours') unit = 'h';
    else if (words === 'd' || words === 'day' || words === 'days') unit = 'd';
    else if (words === 'w' || words === 'wk' || words === 'wks' || words === 'week' || words === 'weeks') unit = 'w';
    else if (words === 'y' || words === 'yr' || words === 'yrs' || words === 'year' || words === 'years') unit = 'y';
    if (!unit || !Number.isSafeInteger(amount) || amount <= 0) return null;
    const seconds = amount * UNITS[unit];
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_DURATION_SECONDS) return null;
    return { lifetime: false, seconds, label: formatDuration(seconds) };
}

export function formatDuration(seconds) {
    if (seconds == null) return 'Lifetime';
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return 'Lifetime';
    if (value % UNITS.y === 0) {
        const years = value / UNITS.y;
        return `${years} year${years === 1 ? '' : 's'}`;
    }
    if (value % UNITS.d === 0) {
        const days = value / UNITS.d;
        return `${days} day${days === 1 ? '' : 's'}`;
    }
    if (value % UNITS.h === 0) {
        const hours = value / UNITS.h;
        return `${hours} hour${hours === 1 ? '' : 's'}`;
    }
    const minutes = Math.max(1, Math.round(value / UNITS.m));
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export function licenseStatus(license, now = Date.now()) {
    if (license.revokedAt) return 'revoked';
    if (license.expiresAt != null && license.expiresAt <= now) return 'expired';
    if (license.startsAt != null) return 'active';
    return 'unused';
}
