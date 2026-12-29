import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { LicenseService } from './licenses.js';
import { createDiscordTokenVerifier } from './discordAuth.js';
import { createApiServer } from './api.js';
import { createIpLog } from './iplog.js';
import { createIpLogNotifier, startBot } from './bot.js';

async function main() {
    const config = loadConfig();
    const db = openDatabase(config.dbPath);
    let notifyOwner = null;
    const ipLog = createIpLog({ filePath: config.ipLogPath, onEntry: (entry) => notifyOwner?.(entry) });
    const service = new LicenseService(db, { ownerIds: config.ownerIds });
    const verifyDiscordToken = createDiscordTokenVerifier();
    const server = createApiServer({
        service,
        ownerIds: config.ownerIds,
        ownerHwid: config.ownerHwid,
        verifyDiscordToken,
        rateLimit: { windowMs: 60_000, max: config.apiRateLimit },
        trustProxy: config.trustProxy,
        ipLog,
        downloadsDir: config.downloadsDir,
        updatesDir: config.updatesDir,
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
            server.off('error', reject);
            resolve();
        });
    }).catch((error) => {
        console.error(`[api] could not start on ${config.host}:${config.port}: ${error.message}`);
        db.close();
        process.exit(1);
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : config.port;
    console.log(`[api] Niche license API listening on http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${actualPort}`);
    console.log(`[api] health: http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${actualPort}/health`);
    console.log(`[db] ${config.dbPath}`);
    console.log(`[downloads] ${config.downloadsDir} -> /download`);
    console.log(`[updates] ${config.updatesDir} -> /api/v1/update`);
    console.log(`[iplog] ${config.ipLogPath}`);
    console.log(`[owner] ${config.ownerIds.join(', ')} (default owner: 1176641286103650426)`);
    console.log('[owner] public-launcher owner access is locked to OWNER_HWID');

    let botClient = null;
    if (config.discordToken) {
        try {
            botClient = await startBot({
                token: config.discordToken,
                config: { ...config, ownerIds: new Set(config.ownerIds) },
                service,
                ipLog,
            });
            notifyOwner = createIpLogNotifier({ client: botClient, ipLog, ownerIds: config.ownerIds }).notify;
        } catch (error) {
            console.error(`[bot] login failed: ${error?.message || error}`);
            console.error('[bot] The license API is still running, but Discord commands are offline. Check DISCORD_TOKEN and try again.');
        }
    } else {
        console.warn('[bot] DISCORD_TOKEN is not set. The license API is running without Discord commands.');
    }
    // The client set in config is only used to know if a bot is configured; avoid an unused warning.
    void botClient;

    let closing = false;
    async function shutdown(signal) {
        if (closing) return;
        closing = true;
        console.log(`[app] shutting down (${signal})`);
        try {
            if (botClient) botClient.destroy();
        } catch {
            // Ignore Discord close errors during shutdown.
        }
        const closed = new Promise((resolve) => server.close(() => resolve()));
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        await closed;
        try {
            db.close();
        } catch {
            // Ignore database close errors during shutdown.
        }
        process.exit(0);
    }
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
    console.error(`[app] failed to start: ${error?.message || error}`);
    process.exit(1);
});
