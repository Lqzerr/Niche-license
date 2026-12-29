import fs from 'node:fs';
import path from 'node:path';

// The launcher profile on this PC belongs to laz909. Override with OWNER_ID or OWNER_IDS.
export const DEFAULT_OWNER_ID = '1176641286103650426';
// The owner's PC hardware ID. Owner access from the public launcher is locked to this PC.
// Change OWNER_HWID in the host settings when the owner moves to a new PC.
export const DEFAULT_OWNER_HWID = '5cm7vTh7x-ai3CkYAXAjLsaqky6Zb0gbA8iGKBLGnl4';
const DISCORD_ID_RE = /^\d{17,20}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{43}$/;

function loadEnvFile(file = '.env') {
    const full = path.resolve(file);
    if (!fs.existsSync(full)) return;
    const text = fs.readFileSync(full, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (!(key in process.env)) process.env[key] = value;
    }
}

export function parseOwnerIds(env = process.env) {
    const raw = (env.OWNER_IDS || env.OWNER_ID || '').trim();
    if (!raw) return [DEFAULT_OWNER_ID];
    const ids = raw.split(/[\s,]+/).filter(Boolean);
    if (ids.length === 0 || ids.some((id) => !DISCORD_ID_RE.test(id))) {
        throw new Error('OWNER_ID / OWNER_IDS must contain Discord user IDs (17 to 20 digits).');
    }
    return [...new Set(ids)];
}

// Node's listen() needs a bare IPv6 address. Accept the bracketed URL form (for example
// "[::]", which Railway users type for "all interfaces") and extra spaces, so a small
// typing mistake does not stop the API.
function normalizeHost(raw) {
    let host = String(raw ?? '').trim();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1).trim();
    return host || '127.0.0.1';
}

export function loadConfig(env = process.env) {
    if (env === process.env) loadEnvFile();
    const ownerIds = parseOwnerIds(env);
    const ownerHwid = (env.OWNER_HWID || '').trim() || DEFAULT_OWNER_HWID;
    if (!MACHINE_ID_RE.test(ownerHwid)) {
        throw new Error('OWNER_HWID must be the 43-character hardware ID from the owner launcher.');
    }
    const guildId = (env.GUILD_ID || '').trim();
    if (guildId && !DISCORD_ID_RE.test(guildId)) {
        throw new Error('GUILD_ID must be a Discord server ID (17 to 20 digits).');
    }
    const rawPort = env.PORT == null || env.PORT === '' ? '8787' : String(env.PORT).trim();
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('PORT must be a whole number from 0 to 65535.');
    }
    const rawRate = env.API_RATE_LIMIT == null || env.API_RATE_LIMIT === '' ? '120' : String(env.API_RATE_LIMIT).trim();
    const apiRateLimit = Number(rawRate);
    if (!Number.isInteger(apiRateLimit) || apiRateLimit < 1 || apiRateLimit > 100000) {
        throw new Error('API_RATE_LIMIT must be a whole number from 1 to 100000.');
    }
    const dbPath = path.resolve(env.LICENSE_DB_PATH || path.join('data', 'licenses.db'));
    // Pushed launcher updates live next to the database, so on Railway they land on the /data disk.
    const updatesDir = path.resolve(env.UPDATES_DIR || path.join(path.dirname(dbPath), 'updates'));
    return {
        discordToken: (env.DISCORD_TOKEN || '').trim(),
        ownerIds,
        ownerHwid,
        guildId: guildId || null,
        port,
        host: normalizeHost(env.HOST),
        dbPath,
        downloadsDir: path.resolve(env.DOWNLOADS_DIR || 'downloads'),
        updatesDir,
        ipLogPath: path.resolve(env.IP_LOG_PATH || path.join('data', 'ip-log.txt')),
        trustProxy: ['1', 'true', 'yes'].includes(String(env.TRUST_PROXY || '').toLowerCase()),
        apiRateLimit,
    };
}
