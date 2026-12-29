import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const HEADER = [
    'Niche Client - IP log',
    'Times are UTC. Each line shows the time, IP address, event and detail.',
    '',
    '',
].join('\r\n');

const ENTRY_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC \| /;
const MAX_EVENT_LENGTH = 40;
const MAX_DETAIL_LENGTH = 120;
const MAX_RECENT_KEYS = 5000;
const RECENT_PRUNE_MS = 24 * 60 * 60 * 1000;
// Discord's base upload limit is 10 MB. Keep the text attachment safely below it.
const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;

function cleanText(value, maxLength) {
    return String(value ?? '')
        .replace(/[\r\n|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

export function ipLogEntries(text) {
    return String(text ?? '')
        .split(/\r?\n/)
        .filter((line) => ENTRY_RE.test(line));
}

function formatIpTime(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return 'unknown time';
    return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

export function normalizeIp(value) {
    if (typeof value !== 'string') return 'unknown';
    let ip = value.trim();
    if (!ip) return 'unknown';
    if (ip.startsWith('[')) {
        const end = ip.indexOf(']');
        if (end > 1) ip = ip.slice(1, end);
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
        ip = ip.slice(0, ip.lastIndexOf(':'));
    }
    ip = ip.split('%')[0];
    if (/^::ffff:/i.test(ip)) {
        const mapped = ip.slice(7);
        if (net.isIP(mapped) === 4) ip = mapped;
    }
    if (net.isIP(ip) === 0) return 'unknown';
    return ip.toLowerCase();
}

// Returns the IP address of the caller.
// With trustProxy on (a hosted service behind a trusted proxy), the socket address is
// the proxy, so read the headers that the proxy sets. Cloudflare's CF-Connecting-IP and
// True-Client-IP (Render) and Railway's X-Real-IP are overwritten by the proxy and cannot
// be forged by the caller. X-Forwarded-For can keep a forged value on the left, so its
// rightmost entry is used only as the last fallback.
export function clientIp(req, trustProxy = false) {
    const remote = normalizeIp(req.socket?.remoteAddress || '');
    if (!trustProxy) return remote;
    for (const name of ['cf-connecting-ip', 'true-client-ip', 'x-real-ip']) {
        const raw = req.headers[name];
        if (typeof raw === 'string') {
            const ip = normalizeIp(raw);
            if (ip !== 'unknown') return ip;
        }
    }
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        const parts = forwarded
            .split(',')
            .map((part) => normalizeIp(part))
            .filter((ip) => ip !== 'unknown');
        if (parts.length > 0) return parts[parts.length - 1];
    }
    return remote;
}

// Returns the log as a Buffer for a Discord attachment. When the file is larger than
// maxBytes, only the newest complete entries are kept and a note says how many are missing.
export function buildIpLogAttachment(text, maxBytes = MAX_ATTACHMENT_BYTES) {
    const content = String(text ?? '');
    const full = Buffer.from(content, 'utf8');
    if (full.length <= maxBytes) return { buffer: full, truncated: false, omitted: 0 };
    const entries = ipLogEntries(content);
    const kept = [];
    let size = Buffer.byteLength(HEADER, 'utf8') + 96;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const lineBytes = Buffer.byteLength(`${entries[i]}\r\n`, 'utf8');
        if (size + lineBytes > maxBytes && kept.length > 0) break;
        kept.push(entries[i]);
        size += lineBytes;
        if (size >= maxBytes) break;
    }
    kept.reverse();
    const omitted = entries.length - kept.length;
    const note = `... ${omitted} older entr${omitted === 1 ? 'y is' : 'ies are'} not included in this file.`;
    const out = `${HEADER}${note}\r\n${kept.join('\r\n')}${kept.length ? '\r\n' : ''}`;
    return { buffer: Buffer.from(out, 'utf8'), truncated: true, omitted };
}

export function createIpLog({ filePath, now = () => Date.now(), logger = console, onEntry = null } = {}) {
    if (!filePath) throw new Error('An IP log file path is required.');
    const resolved = path.resolve(filePath);
    const dir = path.dirname(resolved);
    const recent = new Map();

    function ensureFile() {
        fs.mkdirSync(dir, { recursive: true });
        if (!fs.existsSync(resolved)) fs.writeFileSync(resolved, HEADER, 'utf8');
    }

    function noteRecent(key, current) {
        if (recent.size >= MAX_RECENT_KEYS) {
            for (const [stampKey, stamp] of recent) {
                if (current - stamp > RECENT_PRUNE_MS) recent.delete(stampKey);
            }
            if (recent.size >= MAX_RECENT_KEYS) recent.clear();
        }
        recent.set(key, current);
    }

    // Adds one line to the text log. Returns true when a line was written.
    // dedupeMs skips repeats of the same IP + event + detail within that window.
    function log({ ip, event, detail = '', dedupeMs = 0 }) {
        const address = normalizeIp(ip);
        const label = cleanText(event, MAX_EVENT_LENGTH) || 'Event';
        const info = cleanText(detail, MAX_DETAIL_LENGTH);
        const current = now();
        const key = `${label}\u0000${info}\u0000${address}`;
        if (dedupeMs > 0) {
            const last = recent.get(key);
            if (last != null && current - last < dedupeMs) return false;
        }
        const line = `${formatIpTime(current)} | ${address} | ${label}${info ? ` | ${info}` : ''}`;
        try {
            ensureFile();
            fs.appendFileSync(resolved, `${line}\r\n`, 'utf8');
        } catch (error) {
            logger?.error?.(`[iplog] could not write ${resolved}: ${error?.message || error}`);
            return false;
        }
        noteRecent(key, current);
        try {
            onEntry?.({ ip: address, event: label, detail: info, at: current, line });
        } catch (error) {
            logger?.error?.(`[iplog] entry handler failed: ${error?.message || error}`);
        }
        return true;
    }

    function read() {
        try {
            return fs.readFileSync(resolved, 'utf8');
        } catch (error) {
            if (error?.code === 'ENOENT') return HEADER;
            throw error;
        }
    }

    return { filePath: resolved, log, read };
}
