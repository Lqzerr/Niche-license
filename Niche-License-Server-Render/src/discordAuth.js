import { createHash } from 'node:crypto';
import { LicenseError } from './licenses.js';

const DISCORD_ID_RE = /^\d{17,20}$/;

export function createDiscordTokenVerifier({
    fetchImpl = globalThis.fetch,
    cacheMs = 60_000,
    timeoutMs = 8_000,
    now = () => Date.now(),
    apiBase = 'https://discord.com/api/v10',
} = {}) {
    const cache = new Map();

    return async function verifyDiscordToken(token) {
        if (typeof token !== 'string' || token.length < 20 || token.length > 256 || /\s/.test(token)) {
            throw new LicenseError('discord_token_invalid', 'The Discord sign-in is not valid. Refresh your Discord connection.', 401);
        }
        const nowMs = now();
        const cacheKey = createHash('sha256').update(token).digest('hex');
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > nowMs) return cached.user;

        let response;
        try {
            response = await fetchImpl(`${apiBase}/users/@me`, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: 'application/json',
                    'User-Agent': 'NicheLicenseBot/1.0',
                },
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch {
            throw new LicenseError('discord_unavailable', 'Discord could not be reached to check the account. Try again in a moment.', 503);
        }
        if (response.status === 401 || response.status === 403) {
            throw new LicenseError('discord_token_invalid', 'The Discord sign-in expired. Refresh your Discord connection and try again.', 401);
        }
        if (!response.ok) {
            throw new LicenseError('discord_unavailable', 'Discord could not check the account right now. Try again in a moment.', 503);
        }
        let body;
        try {
            body = await response.json();
        } catch {
            throw new LicenseError('discord_unavailable', 'Discord sent an invalid account reply. Try again in a moment.', 503);
        }
        if (!body || typeof body.id !== 'string' || !DISCORD_ID_RE.test(body.id)) {
            throw new LicenseError('discord_unavailable', 'Discord sent an invalid account reply. Try again in a moment.', 503);
        }
        const user = {
            id: body.id,
            username: typeof body.username === 'string' ? body.username : '',
            globalName: typeof body.global_name === 'string' ? body.global_name : '',
        };
        if (cache.size > 5000) cache.clear();
        cache.set(cacheKey, { user, expiresAt: nowMs + cacheMs });
        return user;
    };
}
