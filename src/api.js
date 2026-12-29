import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDiscordTokenVerifier } from './discordAuth.js';
import { clientIp } from './iplog.js';
import { LicenseError, toApiLicense } from './licenses.js';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_DLL_BYTES = 64 * 1024 * 1024;
const MAX_UPDATE_BYTES = MAX_DLL_BYTES + 1024;
const MIN_DLL_BYTES = 64 * 1024;
const PACKAGE_HEADER_BYTES = 28;
const PACKAGE_TAG_BYTES = 16;
const realpathNative = promisify(fs.realpath.native);
const LAUNCHER_LOG_DEDUPE_MS = 30 * 60 * 1000;
const DOWNLOAD_LOG_DEDUPE_MS = 30 * 1000;
const PRIVACY_NOTE = 'This server records the IP address and time of each download and launcher license check.';

function sendJson(res, status, payload, extraHeaders = {}) {
    if (res.writableEnded) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
    });
    res.end(body);
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sendHtml(res, status, title, body, headOnly = false) {
    if (res.writableEnded) return;
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;background:#0b1020;color:#f3f7ff;font-family:Segoe UI,Arial,sans-serif}
main{max-width:640px;margin:56px auto;padding:0 20px}
h1{font-size:26px;margin:0 0 18px}
a{color:#7cc8ff}
ul{list-style:none;padding:0;margin:0 0 22px}
li{display:flex;justify-content:space-between;gap:16px;background:#121a2c;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:14px 16px;margin-bottom:10px}
li span{color:#8e9bba;white-space:nowrap}
.note{color:#8e9bba;font-size:14px;line-height:1.5;border-top:1px solid rgba(255,255,255,.08);padding-top:16px;margin-top:24px}
.meta{color:#8e9bba;margin:0 0 20px}
.button{display:inline-block;background:#5fd0ff;color:#071021;font-weight:600;text-decoration:none;padding:12px 22px;border-radius:10px}
.empty{color:#8e9bba}
</style>
</head>
<body>
<main>
${body}
<p class="note">${escapeHtml(PRIVACY_NOTE)}</p>
</main>
</body>
</html>
`;
    const buffer = Buffer.from(html, 'utf8');
    res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
    });
    res.end(headOnly ? undefined : buffer);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let tooLarge = false;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            if (!tooLarge) chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                reject(new LicenseError('body_too_large', 'The request body is too large.', 413));
                return;
            }
            if (chunks.length === 0) {
                reject(new LicenseError('invalid_json', 'Send JSON in the request body.', 400));
                return;
            }
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('not an object');
                }
                resolve(parsed);
            } catch {
                reject(new LicenseError('invalid_json', 'The request body is not valid JSON.', 400));
            }
        });
        req.on('error', () => reject(new LicenseError('invalid_request', 'The request could not be read.', 400)));
    });
}

function readBinaryBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let tooLarge = false;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            if (!tooLarge) chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                reject(new LicenseError('body_too_large', 'The request body is too large.', 413));
                return;
            }
            if (chunks.length === 0) {
                reject(new LicenseError('invalid_dll', 'Send a protected Niche.dll package in the request body.', 400));
                return;
            }
            resolve(Buffer.concat(chunks));
        });
        req.on('error', () => reject(new LicenseError('invalid_request', 'The request could not be read.', 400)));
    });
}

function writeFileAtomicSync(file, data) {
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temp, data);
        fs.renameSync(temp, file);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
}

// A protected package is "NCPK", version 1, reserved 3 bytes, the plaintext DLL size as a
// little-endian uint64, a 12-byte nonce, the ciphertext and a 16-byte GCM tag. The server
// stores and serves only this encrypted package, never a usable Niche.dll.
function isValidProtectedPackage(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < PACKAGE_HEADER_BYTES + PACKAGE_TAG_BYTES) return false;
    if (bytes[0] !== 0x4e || bytes[1] !== 0x43 || bytes[2] !== 0x50 || bytes[3] !== 0x4b) return false;
    if (bytes[4] !== 1) return false;
    const plainSize = bytes.readBigUInt64LE(8);
    if (plainSize < BigInt(MIN_DLL_BYTES) || plainSize > BigInt(MAX_DLL_BYTES)) return false;
    return BigInt(bytes.length) === BigInt(PACKAGE_HEADER_BYTES) + plainSize + BigInt(PACKAGE_TAG_BYTES);
}

function updatePaths(updatesDir) {
    const root = path.resolve(updatesDir);
    return {
        root,
        pkg: path.join(root, 'Niche.pkg'),
        meta: path.join(root, 'update.json'),
        legacyDll: path.join(root, 'Niche.dll'),
    };
}

// Returns { sha256, size, pushedAt } for the pushed protected package, or null when nothing is pushed yet.
function readUpdateMeta(updatesDir) {
    if (!updatesDir) return null;
    try {
        const files = updatePaths(updatesDir);
        const meta = JSON.parse(fs.readFileSync(files.meta, 'utf8'));
        const stat = fs.statSync(files.pkg);
        if (!meta || typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256)) return null;
        if (!stat.isFile() || stat.size === 0 || stat.size !== meta.size) return null;
        return {
            sha256: meta.sha256,
            size: stat.size,
            pushedAt: typeof meta.pushedAt === 'string' ? meta.pushedAt : null,
        };
    } catch {
        return null;
    }
}

function createRateLimiter({ windowMs, max, trustProxy, now }) {
    const buckets = new Map();
    return function checkRateLimit(req) {
        const ip = clientIp(req, trustProxy);
        const current = now();
        let bucket = buckets.get(ip);
        if (!bucket || bucket.resetAt <= current) {
            bucket = { count: 0, resetAt: current + windowMs };
            buckets.set(ip, bucket);
        }
        bucket.count += 1;
        if (buckets.size > 10000) {
            for (const [key, value] of buckets) {
                if (value.resetAt <= current) buckets.delete(key);
            }
        }
        return {
            allowed: bucket.count <= max,
            retryAfter: Math.max(1, Math.ceil((bucket.resetAt - current) / 1000)),
        };
    };
}

function bearerToken(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return match ? match[1].trim() : null;
}

function discordDisplayName(user) {
    return user?.globalName || user?.username || null;
}

function downloadContentType(name) {
    const ext = path.extname(name).toLowerCase();
    if (ext === '.zip') return 'application/zip';
    if (ext === '.txt' || ext === '.md' || ext === '.log') return 'text/plain; charset=utf-8';
    return 'application/octet-stream';
}

function contentDisposition(name) {
    const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function samePath(left, right) {
    const a = path.resolve(left);
    const b = path.resolve(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Files that must never be offered through /download, even if they are placed in DOWNLOADS_DIR.
// Launchers carry their own protected DLL, and owner vaults, source code and the private launcher
// are for the owner PC only.
function isPrivateDownloadName(name) {
    const lower = name.toLowerCase();
    return (
        lower.endsWith('.dll') ||
        lower.endsWith('.vault') ||
        lower.endsWith('.enc') ||
        lower.includes('source') ||
        lower.includes('private') ||
        lower.startsWith('niche-owner') ||
        lower.startsWith('nicheowner')
    );
}

// Maps /download/<name> to a real file inside downloadsDir. Returns null for bad names.
async function resolveDownloadFile(downloadsDir, rawName) {
    if (!downloadsDir) return null;
    let name;
    try {
        name = decodeURIComponent(rawName);
    } catch {
        return null;
    }
    if (
        !name ||
        name.startsWith('.') ||
        isPrivateDownloadName(name) ||
        name.includes('/') ||
        name.includes('\\') ||
        name.includes(':') ||
        name.includes('\0')
    ) {
        return null;
    }
    const root = path.resolve(downloadsDir);
    const full = path.resolve(root, name);
    if (path.dirname(full) !== root) return null;
    try {
        // Resolve Windows 8.3 short names and symlinks, then check the real file name and folder.
        // fs.realpath.native uses GetFinalPathNameByHandleW, which expands short names to long names.
        const realRoot = await realpathNative(root);
        const realFull = await realpathNative(full);
        if (!samePath(path.dirname(realFull), realRoot)) return null;
        const realName = path.basename(realFull);
        if (isPrivateDownloadName(realName)) return null;
        const stat = await fs.promises.stat(realFull);
        if (!stat.isFile()) return null;
        return { name: realName, full: realFull, size: stat.size };
    } catch {
        return null;
    }
}

async function listDownloadFiles(downloadsDir, excludePath = null) {
    if (!downloadsDir) return [];
    try {
        const entries = await fs.promises.readdir(path.resolve(downloadsDir), { withFileTypes: true });
        const files = [];
        for (const entry of entries) {
            if (!entry.isFile() || entry.name.startsWith('.') || isPrivateDownloadName(entry.name)) continue;
            const full = path.join(downloadsDir, entry.name);
            if (excludePath && samePath(full, excludePath)) continue;
            try {
                const stat = await fs.promises.stat(full);
                files.push({ name: entry.name, size: stat.size });
            } catch {
                // Skip files that disappeared while listing.
            }
        }
        files.sort((a, b) => a.name.localeCompare(b.name));
        return files;
    } catch {
        return [];
    }
}

function sendDownloadIndex(res, files, headOnly = false) {
    const items = files
        .map((file) => {
            const href = `/download/${encodeURIComponent(file.name)}`;
            return `<li><a href="${escapeHtml(href)}">${escapeHtml(file.name)}</a><span>${escapeHtml(formatBytes(file.size))}</span></li>`;
        })
        .join('\n');
    const body = [
        '<h1>Niche Client downloads</h1>',
        items ? `<ul>\n${items}\n</ul>` : '<p class="empty">No files are available yet.</p>',
    ].join('\n');
    sendHtml(res, 200, 'Niche Client downloads', body, headOnly);
}

function sendDownloadFilePage(res, file, headOnly = false) {
    const link = `/download/${encodeURIComponent(file.name)}?go=1`;
    const body = [
        `<h1>${escapeHtml(file.name)}</h1>`,
        `<p class="meta">${escapeHtml(formatBytes(file.size))}</p>`,
        `<p><a class="button" href="${escapeHtml(link)}">Download</a></p>`,
        '<p><a href="/download">Back to all files</a></p>',
    ].join('\n');
    sendHtml(res, 200, `${file.name} - Niche Client`, body, headOnly);
}

export function createApiServer({
    service,
    ownerIds,
    ownerHwid = '',
    verifyDiscordToken,
    rateLimit = { windowMs: 60_000, max: 120 },
    trustProxy = false,
    logger = console,
    now = () => Date.now(),
    ipLog = null,
    downloadsDir = null,
    updatesDir = null,
}) {
    if (!service) throw new Error('A license service is required.');
    const owners = new Set((ownerIds ?? [...service.ownerIds]).map(String));
    const verifyToken = verifyDiscordToken ?? createDiscordTokenVerifier({ now });
    const checkRateLimit = createRateLimiter({
        windowMs: rateLimit.windowMs ?? 60_000,
        max: rateLimit.max ?? 120,
        trustProxy,
        now,
    });

    function logLauncher(req, detail) {
        ipLog?.log({
            ip: clientIp(req, trustProxy),
            event: 'Launcher',
            detail,
            dedupeMs: LAUNCHER_LOG_DEDUPE_MS,
        });
    }

    async function serveDownload(req, res, rawName, url, headOnly) {
        const file = await resolveDownloadFile(downloadsDir, rawName);
        if (!file || (ipLog?.filePath && samePath(file.full, ipLog.filePath))) {
            sendJson(res, 404, { ok: false, code: 'not_found', error: 'File not found.' });
            return;
        }
        if (url.searchParams.get('go') !== '1') {
            sendDownloadFilePage(res, file, headOnly);
            return;
        }
        if (!headOnly) {
            ipLog?.log({
                ip: clientIp(req, trustProxy),
                event: 'Download',
                detail: file.name,
                dedupeMs: DOWNLOAD_LOG_DEDUPE_MS,
            });
        }
        res.writeHead(200, {
            'Content-Type': downloadContentType(file.name),
            'Content-Length': file.size,
            'Content-Disposition': contentDisposition(file.name),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        });
        if (headOnly || file.size === 0) {
            res.end();
            return;
        }
        const stream = fs.createReadStream(file.full);
        stream.on('error', (error) => {
            logger?.error?.(`[download] could not read ${file.full}: ${error?.message || error}`);
            res.destroy(error);
        });
        stream.pipe(res);
    }

    const server = http.createServer(async (req, res) => {
        let url;
        try {
            url = new URL(req.url || '/', 'http://localhost');
        } catch {
            sendJson(res, 400, { ok: false, code: 'invalid_request', error: 'Bad request URL.' });
            return;
        }
        const path = url.pathname;

        try {
            if (req.method === 'GET' && path === '/health') {
                sendJson(res, 200, { ok: true, service: 'niche-license', time: new Date(now()).toISOString() });
                return;
            }

            // Some hosts check the root path during deploy health checks.
            if (req.method === 'GET' && path === '/') {
                sendJson(res, 200, { ok: true, service: 'niche-license', health: '/health' });
                return;
            }

            if (!checkRateLimit(req).allowed) {
                sendJson(
                    res,
                    429,
                    { ok: false, code: 'rate_limited', error: 'Too many requests. Try again in a minute.' },
                    { 'Retry-After': '60' },
                );
                return;
            }

            if (path === '/download' || path === '/download/' || path.startsWith('/download/')) {
                if (!downloadsDir) {
                    sendJson(res, 404, { ok: false, code: 'not_found', error: 'Unknown endpoint.' });
                    return;
                }
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: 'Use GET for downloads.' });
                    return;
                }
                const headOnly = req.method === 'HEAD';
                if (path === '/download' || path === '/download/') {
                    sendDownloadIndex(res, await listDownloadFiles(downloadsDir, ipLog?.filePath), headOnly);
                    return;
                }
                await serveDownload(req, res, path.slice('/download/'.length), url, headOnly);
                return;
            }

            if (req.method === 'GET' && path === '/api/v1/update') {
                sendJson(res, 200, { ok: true, update: readUpdateMeta(updatesDir) });
                return;
            }

            if (req.method === 'POST' && path === '/api/v1/update') {
                if (!updatesDir) {
                    throw new LicenseError('updates_unavailable', 'This server has no update folder configured.', 500);
                }
                const token = bearerToken(req);
                if (!token) {
                    throw new LicenseError('discord_token_required', 'Connect Discord to use owner access.', 401);
                }
                const user = await verifyToken(token);
                if (!owners.has(user.id)) {
                    throw new LicenseError('not_owner', 'This Discord account is not the Niche owner.', 403);
                }
                const bytes = await readBinaryBody(req, MAX_UPDATE_BYTES);
                if (!isValidProtectedPackage(bytes)) {
                    throw new LicenseError('invalid_dll', 'Send a protected Niche.dll package in the request body.', 400);
                }
                const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
                const pushedAt = new Date(now()).toISOString();
                const files = updatePaths(updatesDir);
                fs.mkdirSync(files.root, { recursive: true });
                writeFileAtomicSync(files.pkg, bytes);
                writeFileAtomicSync(files.meta, JSON.stringify({ sha256, size: bytes.length, pushedAt, pushedBy: user.id }));
                // Remove a plain DLL stored by an older server so it cannot be downloaded.
                fs.rmSync(files.legacyDll, { force: true });
                logger?.log?.(`[update] pushed protected Niche package (${bytes.length} bytes, sha256 ${sha256.slice(0, 12)})`);
                sendJson(res, 200, { ok: true, update: { sha256, size: bytes.length, pushedAt } });
                return;
            }

            if ((req.method === 'GET' || req.method === 'HEAD') && path === '/api/v1/update/package') {
                const meta = readUpdateMeta(updatesDir);
                if (!meta) {
                    sendJson(res, 404, { ok: false, code: 'no_update', error: 'No update has been pushed yet.' });
                    return;
                }
                const files = updatePaths(updatesDir);
                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': meta.size,
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                });
                if (req.method === 'HEAD') {
                    res.end();
                    return;
                }
                const stream = fs.createReadStream(files.pkg);
                stream.on('error', (error) => {
                    logger?.error?.(`[update] could not read ${files.pkg}: ${error?.message || error}`);
                    res.destroy(error);
                });
                stream.pipe(res);
                return;
            }

            // Old launchers used this endpoint for a plain Niche.dll. Keep it closed now.
            if (path === '/api/v1/update/dll') {
                sendJson(res, 404, {
                    ok: false,
                    code: 'no_update',
                    error: 'The update endpoint moved to /api/v1/update/package.',
                });
                return;
            }

            if (path === '/api/v1/update' || path === '/api/v1/update/package') {
                sendJson(res, 405, {
                    ok: false,
                    code: 'method_not_allowed',
                    error: path.endsWith('/package') ? 'Use GET for this endpoint.' : 'Use GET or POST for this endpoint.',
                });
                return;
            }

            if (req.method === 'POST' && path === '/api/v1/activate') {
                logLauncher(req, 'Activated a license');
                const body = await readJsonBody(req);
                let discordUser = null;
                if (body.discordToken != null && body.discordToken !== '') {
                    if (typeof body.discordToken !== 'string') {
                        throw new LicenseError('discord_token_invalid', 'The Discord sign-in is not valid.', 401);
                    }
                    discordUser = await verifyToken(body.discordToken);
                }
                const license = service.activate({
                    key: body.key,
                    hwid: body.hwid,
                    discordUserId: discordUser?.id ?? null,
                    discordUsername: discordDisplayName(discordUser),
                });
                sendJson(res, 200, { ok: true, license: toApiLicense(license) });
                return;
            }

            if (req.method === 'POST' && path === '/api/v1/validate') {
                const body = await readJsonBody(req);
                const fromClient = body.client === true;
                if (!fromClient) logLauncher(req, 'License check');
                const license = service.validate({ key: body.key, hwid: body.hwid, client: fromClient });
                sendJson(res, 200, { ok: true, license: toApiLicense(license) });
                return;
            }

            if (req.method === 'GET' && path === '/api/v1/owner/access') {
                const token = bearerToken(req);
                if (!token) {
                    throw new LicenseError('discord_token_required', 'Connect Discord to use owner access.', 401);
                }
                const user = await verifyToken(token);
                if (!owners.has(user.id)) {
                    throw new LicenseError('not_owner', 'This Discord account is not the Niche owner.', 403);
                }
                const serverNow = service.nowMs();
                const members = service.activeLicenses().map((license) => ({
                    id: license.id,
                    name: license.discordUsername || license.note || 'Member',
                    discordUserId: license.discordUserId,
                    discordUsername: license.discordUsername,
                    note: license.note,
                    keyMask: license.keyMask,
                    lifetime: license.lifetime,
                    startsAt: license.startsAt,
                    expiresAt: license.expiresAt,
                    hwidBound: license.hwidBound,
                    hwidBoundAt: license.hwidBoundAt,
                    lastUsedAt: license.lastUsedAt,
                    inGame: license.inGame,
                    clientLastSeenAt: license.clientLastSeenAt,
                    // Relative age uses the server clock, so the launcher clock does not matter.
                    clientLastSeenSecondsAgo:
                        license.clientLastSeenAt == null
                            ? null
                            : Math.max(0, Math.floor((serverNow - license.clientLastSeenAt) / 1000)),
                }));
                sendJson(res, 200, { ok: true, members });
                return;
            }

            if (path === '/api/v1/owner/access') {
                sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: 'Use GET for this endpoint.' });
                return;
            }

            if (req.method === 'POST' && path === '/api/v1/owner') {
                logLauncher(req, 'Owner check');
                const token = bearerToken(req);
                if (!token) {
                    throw new LicenseError('discord_token_required', 'Connect Discord to use owner access.', 401);
                }
                const user = await verifyToken(token);
                if (!owners.has(user.id)) {
                    throw new LicenseError('not_owner', 'This Discord account is not the Niche owner.', 403);
                }
                if (ownerHwid) {
                    const body = await readJsonBody(req);
                    const hwid = typeof body.hwid === 'string' ? body.hwid.trim() : '';
                    if (!hwid) {
                        throw new LicenseError('owner_hwid_required', 'Owner access needs this PC hardware ID.', 400);
                    }
                    if (hwid !== ownerHwid) {
                        throw new LicenseError('owner_hwid_mismatch', 'Owner access is locked to the owner PC.', 403);
                    }
                }
                sendJson(res, 200, {
                    ok: true,
                    owner: true,
                    user,
                    license: {
                        type: 'owner',
                        status: 'active',
                        durationLabel: 'Owner',
                        lifetime: true,
                        expiresAt: null,
                        keyMask: null,
                        id: null,
                    },
                });
                return;
            }

            if (['/api/v1/activate', '/api/v1/validate', '/api/v1/owner'].includes(path)) {
                sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: 'Use POST for this endpoint.' });
                return;
            }
            sendJson(res, 404, { ok: false, code: 'not_found', error: 'Unknown endpoint.' });
        } catch (error) {
            if (res.headersSent) {
                logger.error('[api] request failed after headers:', error?.message || error);
                res.destroy(error);
                return;
            }
            if (error instanceof LicenseError) {
                sendJson(res, error.httpStatus ?? 400, { ok: false, code: error.code, error: error.message });
                return;
            }
            logger.error('[api] request failed:', error?.message || error);
            sendJson(res, 500, { ok: false, code: 'server_error', error: 'Something went wrong on the license server.' });
        }
    });
    server.requestTimeout = 120_000;
    server.headersTimeout = 15_000;
    return server;
}
