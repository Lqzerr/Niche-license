import {
    Client,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    MessageFlags,
    SlashCommandBuilder,
} from 'discord.js';
import { DURATION_CHOICES, parseDuration } from './keys.js';
import { buildIpLogAttachment, ipLogEntries } from './iplog.js';
import { LicenseError } from './licenses.js';

const BRAND_COLOR = 0x8c7bff;
const STATUS_LABEL = {
    active: 'Active',
    unused: 'Unused',
    expired: 'Expired',
    revoked: 'Revoked',
};
const STATUS_COLOR = {
    active: 0x4ade80,
    unused: 0x5fd0ff,
    expired: 0xfbbf24,
    revoked: 0xf87171,
};
const EPHEMERAL = MessageFlags.Ephemeral;
const MANAGER_ONLY_COMMANDS = new Set([
    'generate',
    'list',
    'keyinfo',
    'revoke',
    'restore',
    'extend',
    'set-duration',
    'reset-hwid',
    'assign',
    'unassign',
    'delete',
    'stats',
    'ips',
]);

function timestamp(ms, style = 'f') {
    return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

function ownerText(license) {
    return license.discordUserId ? `<@${license.discordUserId}>` : 'Unassigned';
}

function expiryText(license) {
    if (license.lifetime) return 'Lifetime (never expires)';
    if (license.expiresAt == null) {
        return license.startsAt == null ? 'Starts on first redeem or activation' : 'Not set';
    }
    return `${timestamp(license.expiresAt, 'f')} (${timestamp(license.expiresAt, 'R')})`;
}

function expiryShort(license) {
    if (license.lifetime) return 'Lifetime';
    if (license.expiresAt == null) return license.startsAt == null ? 'Not started' : 'No expiry';
    return timestamp(license.expiresAt, 'R');
}

function statusLabel(license) {
    return STATUS_LABEL[license.status] ?? license.status;
}

function summaryLines(license) {
    const lines = [
        `**License #${license.id}** — \`${license.keyMask}\``,
        `Status: **${statusLabel(license)}**`,
        `Duration: **${license.durationLabel}**`,
        `Discord owner: ${ownerText(license)}`,
        `Expires: ${expiryText(license)}`,
        `PC binding: ${license.hwidBound ? `Activated ${license.hwidBoundAt ? timestamp(license.hwidBoundAt, 'R') : ''}`.trim() : 'Not activated'}`,
    ];
    if (license.note) lines.push(`Note: ${license.note}`);
    if (license.revokedAt) {
        lines.push(`Revoked ${timestamp(license.revokedAt, 'R')}${license.revokeReason ? ` — ${license.revokeReason}` : ''}`);
    }
    return lines.join('\n');
}

function baseEmbed(license, title) {
    return new EmbedBuilder()
        .setColor(STATUS_COLOR[license.status] ?? BRAND_COLOR)
        .setTitle(title)
        .setDescription(summaryLines(license))
        .setFooter({ text: 'Niche Client • License system' });
}

async function tryDm(client, userId, content) {
    if (!userId) return false;
    try {
        const user = await client.users.fetch(userId);
        await user.send(content);
        return true;
    } catch {
        return false;
    }
}

function dmNote(sent, userId) {
    return sent ? `DM sent to <@${userId}>.` : `Could not DM <@${userId}> (their DMs may be closed).`;
}

function buildCommands() {
    const durationOption = (option, required = true) =>
        option
            .setName('duration')
            .setDescription('Length such as 1d, 2d, 7d, 30d or lifetime')
            .setRequired(required)
            .setAutocomplete(true);
    const keyOption = (option) =>
        option
            .setName('key')
            .setDescription('License ID (#12) or full license key')
            .setRequired(true)
            .setMaxLength(64)
            .setAutocomplete(true);

    return [
        new SlashCommandBuilder().setName('help').setDescription('Show Niche license bot commands'),

        new SlashCommandBuilder()
            .setName('redeem')
            .setDescription('Claim a Niche Client license key to your Discord account')
            .addStringOption((option) =>
                option.setName('key').setDescription('Your Niche license key').setRequired(true).setMaxLength(64),
            ),

        new SlashCommandBuilder()
            .setName('license')
            .setDescription('Show your Niche Client licenses')
            .addUserOption((option) =>
                option.setName('user').setDescription('Owner only: view another member\'s licenses').setRequired(false),
            ),

        new SlashCommandBuilder()
            .setName('generate')
            .setDescription('Owner only: generate one or more license keys')
            .addStringOption((option) => durationOption(option))
            .addIntegerOption((option) =>
                option.setName('amount').setDescription('How many keys to generate (1 to 25)').setMinValue(1).setMaxValue(25),
            )
            .addUserOption((option) =>
                option.setName('user').setDescription('Assign the key to a Discord member (one key only)').setRequired(false),
            )
            .addStringOption((option) =>
                option.setName('note').setDescription('Private note for this key').setRequired(false).setMaxLength(100),
            ),

        new SlashCommandBuilder()
            .setName('list')
            .setDescription('Owner only: list licenses')
            .addStringOption((option) =>
                option
                    .setName('status')
                    .setDescription('Filter by status')
                    .addChoices(
                        { name: 'All', value: 'all' },
                        { name: 'Active', value: 'active' },
                        { name: 'Unused', value: 'unused' },
                        { name: 'Expired', value: 'expired' },
                        { name: 'Revoked', value: 'revoked' },
                    ),
            )
            .addUserOption((option) => option.setName('user').setDescription('Filter by Discord member'))
            .addIntegerOption((option) =>
                option.setName('page').setDescription('Page number (10 per page)').setMinValue(1),
            ),

        new SlashCommandBuilder()
            .setName('keyinfo')
            .setDescription('Owner only: show everything about a license')
            .addStringOption((option) => keyOption(option)),

        new SlashCommandBuilder()
            .setName('revoke')
            .setDescription('Owner only: revoke a license key')
            .addStringOption((option) => keyOption(option))
            .addStringOption((option) =>
                option.setName('reason').setDescription('Reason shown to the owner').setRequired(false).setMaxLength(200),
            ),

        new SlashCommandBuilder()
            .setName('restore')
            .setDescription('Owner only: restore a revoked license key')
            .addStringOption((option) => keyOption(option)),

        new SlashCommandBuilder()
            .setName('extend')
            .setDescription('Owner only: add time to a license (or upgrade it to lifetime)')
            .addStringOption((option) => keyOption(option))
            .addStringOption((option) => durationOption(option)),

        new SlashCommandBuilder()
            .setName('set-duration')
            .setDescription('Owner only: set a license duration starting now')
            .addStringOption((option) => keyOption(option))
            .addStringOption((option) => durationOption(option)),

        new SlashCommandBuilder()
            .setName('reset-hwid')
            .setDescription('Owner only: unbind a license from its activated PC')
            .addStringOption((option) => keyOption(option)),

        new SlashCommandBuilder()
            .setName('assign')
            .setDescription('Owner only: link a license to a Discord member')
            .addStringOption((option) => keyOption(option))
            .addUserOption((option) => option.setName('user').setDescription('Discord member').setRequired(true)),

        new SlashCommandBuilder()
            .setName('unassign')
            .setDescription('Owner only: remove the Discord member from a license')
            .addStringOption((option) => keyOption(option)),

        new SlashCommandBuilder()
            .setName('delete')
            .setDescription('Owner only: permanently delete a license')
            .addStringOption((option) => keyOption(option))
            .addBooleanOption((option) =>
                option.setName('confirm').setDescription('Set to True to permanently delete the license').setRequired(true),
            ),

        new SlashCommandBuilder().setName('stats').setDescription('Owner only: show license totals'),

        new SlashCommandBuilder()
            .setName('ips')
            .setDescription('Owner only: get the launcher IP log as a text file'),
    ];
}

const handlers = {
    async help(interaction, { service }) {
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle('Niche Client License Bot')
            .setDescription(
                [
                    '**Everyone**',
                    '`/redeem key` — claim a license key to your Discord account.',
                    '`/license [user]` — view your licenses and their expiry.',
                    '`/help` — show this message.',
                    '',
                    '**Owner only**',
                    '`/generate duration [amount] [user] [note]` — create keys.',
                    '`/list [status] [user] [page]` — list licenses.',
                    '`/keyinfo key` — show all details for a license.',
                    '`/revoke key [reason]` / `/restore key` — block or unblock a key.',
                    '`/extend key duration` — add time or make it lifetime.',
                    '`/set-duration key duration` — set the duration starting now.',
                    '`/reset-hwid key` — allow a key to activate on a new PC.',
                    '`/assign key user` / `/unassign key` — link or unlink a Discord member.',
                    '`/delete key confirm` — permanently remove a license.',
                    '`/stats` — show totals.',
                    '`/ips` — get the launcher IP log as a text file.',
                    '',
                    'Durations: `1d`, `2d`, `3d`, `7d`, `14d`, `30d`, `90d`, `180d`, `365d`, `lifetime`. You can also type `12h` or `30m` for tests.',
                    'The timer starts the first time a key is redeemed in Discord or activated in NicheInjector.',
                    'Enter a key on the License page in NicheInjector and press Activate: the launcher signs in with your Discord account and links the key to it.',
                    'Keys are stored hashed. The full key is shown only when it is generated.',
                    'The license server records the IP address and time of each launcher download and license check.',
                ].join('\n'),
            )
            .setFooter({ text: 'Niche Client • License system' });
        await interaction.editReply({ embeds: [embed] });
    },

    async redeem(interaction, { service }) {
        const key = interaction.options.getString('key', true);
        const license = service.redeemKey({
            key,
            discordUserId: interaction.user.id,
            discordUsername: interaction.user.globalName || interaction.user.username,
        });
        const embed = baseEmbed(license, 'License key redeemed').addFields({
            name: 'Next step',
            value: 'Open NicheInjector, enter the key on the **License** page and press **Activate**. NicheInjector signs in with this Discord account automatically.',
        });
        await interaction.editReply({ embeds: [embed] });
    },

    async license(interaction, { service }) {
        const target = interaction.options.getUser('user') ?? interaction.user;
        if (target.id !== interaction.user.id && !service.isOwner(interaction.user.id)) {
            throw new LicenseError('forbidden', 'Only the Niche owner can view another member\'s licenses.', 403);
        }
        const licenses = service.getUserLicenses(target.id);
        if (licenses.length === 0) {
            const hint =
                target.id === interaction.user.id
                    ? 'You have no licenses linked to your Discord account. Get a key from the owner, then use `/redeem key`.'
                    : `<@${target.id}> has no licenses linked to their Discord account.`;
            await interaction.editReply({ content: hint });
            return;
        }
        const shown = licenses.slice(0, 10);
        const lines = [];
        for (const license of shown) {
            lines.push(`**#${license.id}** \`${license.keyMask}\` — **${statusLabel(license)}**`);
            lines.push(
                `${license.durationLabel} • ${expiryShort(license)}${license.hwidBound ? ' • PC bound' : ' • PC not activated'}${license.startsAt == null ? ' • Not started' : ''}`,
            );
        }
        if (licenses.length > shown.length) lines.push(`…and ${licenses.length - shown.length} more.`);
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle(target.id === interaction.user.id ? 'Your Niche licenses' : `Licenses for ${target.username}`)
            .setDescription(lines.join('\n'))
            .setFooter({ text: 'Niche Client • License system' });
        await interaction.editReply({ embeds: [embed] });
    },

    async generate(interaction, { service }) {
        const duration = interaction.options.getString('duration', true);
        const amount = interaction.options.getInteger('amount') ?? 1;
        const target = interaction.options.getUser('user');
        const note = interaction.options.getString('note');
        if (target?.bot) {
            throw new LicenseError('invalid_user', 'Bots cannot own licenses.');
        }
        const created = service.createLicenses({
            amount,
            duration,
            createdBy: interaction.user.id,
            discordUserId: target?.id ?? null,
            discordUsername: target ? target.globalName || target.username : null,
            note,
        });
        const first = created[0].license;
        let dmSent = false;
        if (target) {
            const { key, license } = created[0];
            dmSent = await tryDm(
                interaction.client,
                target.id,
                [
                    'You received a Niche Client license key:',
                    `\`${key}\``,
                    `Duration: **${license.durationLabel}**`,
                    `Redeem it with \`/redeem\` or enter it on the **License** page in NicheInjector and press **Activate**. The launcher signs in with your Discord account automatically.`,
                ].join('\n'),
            );
        }
        const header = [
            `Duration: **${first.durationLabel}**`,
            first.note ? `Note: ${first.note}` : null,
            target ? `Assigned to <@${target.id}>. ${dmNote(dmSent, target.id)}` : null,
            created.length > 1 ? 'Timer starts when each key is first redeemed or activated.' : 'Timer starts when the key is first redeemed or activated.',
            '',
        ].filter(Boolean);
        const keyLines = created.map(({ key, license }) => `#${license.id}  ${key}`);
        const description = `${header.join('\n')}\n\`\`\`\n${keyLines.join('\n')}\n\`\`\``;
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle(created.length === 1 ? 'Generated 1 license key' : `Generated ${created.length} license keys`)
            .setDescription(description)
            .setFooter({ text: 'Full keys are shown only once. Save or send them now.' });
        await interaction.editReply({ embeds: [embed] });
    },

    async list(interaction, { service }) {
        const status = interaction.options.getString('status') ?? 'all';
        const user = interaction.options.getUser('user');
        const page = interaction.options.getInteger('page') ?? 1;
        let result = service.list({ status, discordUserId: user?.id ?? null, page, pageSize: 10 });
        if (result.items.length === 0 && result.total > 0) {
            result = service.list({ status, discordUserId: user?.id ?? null, page: result.pages, pageSize: 10 });
        }
        if (result.total === 0) {
            await interaction.editReply({ content: 'No licenses match that filter.' });
            return;
        }
        const lines = result.items.map((license) => {
            const bits = [
                `#${license.id} \`${license.keyMask}\``,
                `**${statusLabel(license)}**`,
                ownerText(license),
                expiryShort(license),
            ];
            if (license.hwidBound) bits.push('PC bound');
            return bits.join(' • ');
        });
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle(`Licenses (page ${result.page}/${result.pages})`)
            .setDescription(lines.join('\n'))
            .setFooter({ text: `${result.total} license${result.total === 1 ? '' : 's'} • Niche Client` });
        await interaction.editReply({ embeds: [embed] });
    },

    async keyinfo(interaction, { service }) {
        const license = service.getLicense(interaction.options.getString('key', true));
        const embed = baseEmbed(license, `License #${license.id}`);
        embed.addFields(
            { name: 'Key', value: `\`${license.keyMask}\``, inline: true },
            { name: 'Status', value: `**${statusLabel(license)}**`, inline: true },
            { name: 'Duration', value: license.durationLabel, inline: true },
            { name: 'Created', value: `${timestamp(license.createdAt, 'f')} (${timestamp(license.createdAt, 'R')})`, inline: false },
            { name: 'Started', value: license.startsAt ? timestamp(license.startsAt, 'f') : 'Not started', inline: true },
            { name: 'Expires', value: expiryText(license), inline: true },
            {
                name: 'PC binding',
                value: license.hwidBound
                    ? `Yes${license.hwidBoundAt ? ` — ${timestamp(license.hwidBoundAt, 'f')}` : ''}`
                    : 'No',
                inline: true,
            },
        );
        if (license.lastUsedAt) {
            embed.addFields({ name: 'Last used', value: timestamp(license.lastUsedAt, 'f'), inline: true });
        }
        await interaction.editReply({ embeds: [embed] });
    },

    async revoke(interaction, { service }) {
        const license = service.revoke(interaction.options.getString('key', true), {
            actorId: interaction.user.id,
            reason: interaction.options.getString('reason'),
        });
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(
                interaction.client,
                license.discordUserId,
                `Your Niche Client license #${license.id} was revoked.${license.revokeReason ? ` Reason: ${license.revokeReason}` : ''}`,
            );
            note = `\n${dmNote(sent, license.discordUserId)}`;
        }
        const embed = baseEmbed(license, 'License revoked');
        if (note.trim()) embed.addFields({ name: 'Notification', value: note.trim() });
        await interaction.editReply({ embeds: [embed] });
    },

    async restore(interaction, { service }) {
        const license = service.restore(interaction.options.getString('key', true));
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(interaction.client, license.discordUserId, `Your Niche Client license #${license.id} was restored.`);
            note = dmNote(sent, license.discordUserId);
        }
        const embed = baseEmbed(license, 'License restored');
        if (note) embed.addFields({ name: 'Notification', value: note });
        await interaction.editReply({ embeds: [embed] });
    },

    async extend(interaction, { service }) {
        const durationInput = interaction.options.getString('duration', true);
        const parsed = parseDuration(durationInput);
        const license = service.extend(interaction.options.getString('key', true), parsed);
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(
                interaction.client,
                license.discordUserId,
                `Your Niche Client license #${license.id} was extended. New expiry: ${license.lifetime ? 'Lifetime' : timestamp(license.expiresAt, 'f')}.`,
            );
            note = dmNote(sent, license.discordUserId);
        }
        const title = parsed?.lifetime ? 'License upgraded to lifetime' : 'License extended';
        const embed = baseEmbed(license, title);
        if (note) embed.addFields({ name: 'Notification', value: note });
        await interaction.editReply({ embeds: [embed] });
    },

    async 'set-duration'(interaction, { service }) {
        const license = service.setDuration(interaction.options.getString('key', true), interaction.options.getString('duration', true));
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(
                interaction.client,
                license.discordUserId,
                `Your Niche Client license #${license.id} duration was changed. New expiry: ${license.lifetime ? 'Lifetime' : timestamp(license.expiresAt, 'f')}.`,
            );
            note = dmNote(sent, license.discordUserId);
        }
        const embed = baseEmbed(license, 'License duration updated');
        if (note) embed.addFields({ name: 'Notification', value: note });
        await interaction.editReply({ embeds: [embed] });
    },

    async 'reset-hwid'(interaction, { service }) {
        const { changed, license } = service.resetHwid(interaction.options.getString('key', true));
        if (!changed) {
            await interaction.editReply({ content: `License #${license.id} is not bound to a PC.` });
            return;
        }
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(
                interaction.client,
                license.discordUserId,
                `The PC binding for your Niche Client license #${license.id} was reset. You can activate it on a new PC in NicheInjector.`,
            );
            note = dmNote(sent, license.discordUserId);
        }
        const embed = baseEmbed(license, 'PC binding reset');
        if (note) embed.addFields({ name: 'Notification', value: note });
        await interaction.editReply({ embeds: [embed] });
    },

    async assign(interaction, { service }) {
        const target = interaction.options.getUser('user', true);
        if (target.bot) throw new LicenseError('invalid_user', 'Bots cannot own licenses.');
        const result = service.assign(interaction.options.getString('key', true), {
            discordUserId: target.id,
            discordUsername: target.globalName || target.username,
            actorId: interaction.user.id,
        });
        const sent = await tryDm(
            interaction.client,
            target.id,
            `A Niche Client license (#${result.license.id}, ${result.license.durationLabel}) was assigned to your Discord account. Run \`/license\` to view it.`,
        );
        if (result.changed && result.previousUserId && result.previousUserId !== target.id) {
            await tryDm(
                interaction.client,
                result.previousUserId,
                `Niche Client license #${result.license.id} was transferred to another Discord account.`,
            );
        }
        const embed = baseEmbed(result.license, 'License assigned');
        const notes = [dmNote(sent, target.id)];
        if (result.license.hwidBound) {
            notes.push('This license is still bound to a PC. Use `/reset-hwid` so the new owner can activate it.');
        }
        embed.addFields({ name: 'Notes', value: notes.join('\n') });
        await interaction.editReply({ embeds: [embed] });
    },

    async unassign(interaction, { service }) {
        const result = service.unassign(interaction.options.getString('key', true));
        if (!result.previousUserId) {
            await interaction.editReply({ content: `License #${result.license.id} is already unassigned.` });
            return;
        }
        await tryDm(
            interaction.client,
            result.previousUserId,
            `Niche Client license #${result.license.id} was removed from your Discord account.`,
        );
        const embed = baseEmbed(result.license, 'License unassigned');
        await interaction.editReply({ embeds: [embed] });
    },

    async delete(interaction, { service }) {
        const ref = interaction.options.getString('key', true);
        const confirm = interaction.options.getBoolean('confirm', true);
        if (!confirm) {
            await interaction.editReply({ content: 'Deletion cancelled. Run the command again with `confirm: True` to delete the license.' });
            return;
        }
        const license = service.delete(ref);
        let note = '';
        if (license.discordUserId) {
            const sent = await tryDm(
                interaction.client,
                license.discordUserId,
                `Niche Client license #${license.id} was permanently deleted.`,
            );
            note = dmNote(sent, license.discordUserId);
        }
        const embed = new EmbedBuilder()
            .setColor(0xf87171)
            .setTitle('License deleted')
            .setDescription(`License #${license.id} (\`${license.keyMask}\`) was permanently deleted.`)
            .setFooter({ text: 'Niche Client • License system' });
        if (note) embed.addFields({ name: 'Notification', value: note });
        await interaction.editReply({ embeds: [embed] });
    },

    async stats(interaction, { service }) {
        const stats = service.stats();
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle('License totals')
            .addFields(
                { name: 'Total', value: String(stats.total), inline: true },
                { name: 'Active', value: String(stats.active), inline: true },
                { name: 'Unused', value: String(stats.unused), inline: true },
                { name: 'Expired', value: String(stats.expired), inline: true },
                { name: 'Revoked', value: String(stats.revoked), inline: true },
                { name: 'Lifetime', value: String(stats.lifetime), inline: true },
                { name: 'Assigned', value: String(stats.assigned), inline: true },
                { name: 'PC activated', value: String(stats.activated), inline: true },
                { name: 'Created last 24h', value: String(stats.createdToday), inline: true },
            )
            .setFooter({ text: 'Niche Client • License system' });
        await interaction.editReply({ embeds: [embed] });
    },

    async ips(interaction, { ipLog }) {
        if (!ipLog) {
            throw new LicenseError('ip_log_unavailable', 'The IP log is not available on this server.');
        }
        const text = ipLog.read();
        const entries = ipLogEntries(text);
        if (entries.length === 0) {
            await interaction.editReply({ content: 'No downloads or launcher checks have been logged yet.' });
            return;
        }
        const attachment = buildIpLogAttachment(text);
        const latest = entries
            .slice(-10)
            .map((line) => `> ${line.replace(/`/g, "'")}`)
            .join('\n');
        const embed = new EmbedBuilder()
            .setColor(BRAND_COLOR)
            .setTitle('Launcher IP log')
            .setDescription(
                [
                    `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}. Open the attached \`ip-log.txt\` in Notepad to see the IP addresses.`,
                    attachment.truncated
                        ? `The file is too large for Discord, so the attachment has the newest ${entries.length - attachment.omitted} entries.`
                        : null,
                    '',
                    '**Latest**',
                    latest,
                ]
                    .filter((part) => part !== null)
                    .join('\n'),
            )
            .setFooter({ text: 'Niche Client • Owner only' });
        await interaction.editReply({
            embeds: [embed],
            files: [{ attachment: attachment.buffer, name: 'ip-log.txt' }],
        });
    },
};

const IP_NOTIFY_BATCH_MS = 30_000;
const IP_NOTIFY_MAX_PENDING = 200;

// Sends the owner a Discord DM with the updated ip-log.txt when there is new launcher
// activity. Events are batched so a burst of downloads sends one message.
export function createIpLogNotifier({
    client,
    ipLog,
    ownerIds,
    batchMs = IP_NOTIFY_BATCH_MS,
    schedule = setTimeout,
    cancel = clearTimeout,
    logger = console,
}) {
    const owners = [...new Set((ownerIds ?? []).map(String))];
    let pending = [];
    let timer = null;
    let sending = false;

    function arm() {
        if (timer) return;
        timer = schedule(() => {
            timer = null;
            void flush();
        }, batchMs);
        timer?.unref?.();
    }

    async function flush() {
        if (sending || pending.length === 0 || owners.length === 0) return;
        if (!client?.isReady?.()) {
            pending = pending.slice(-IP_NOTIFY_MAX_PENDING);
            arm();
            return;
        }
        sending = true;
        const entries = pending;
        pending = [];
        try {
            const attachment = buildIpLogAttachment(ipLog.read());
            const lines = entries.slice(-15).map((entry) => `> ${String(entry.line ?? '').replace(/`/g, "'")}`);
            const content = [
                entries.length === 1 ? 'New Niche launcher activity:' : `${entries.length} new Niche launcher events:`,
                ...lines,
                entries.length > lines.length
                    ? `...and ${entries.length - lines.length} more in the attached ip-log.txt.`
                    : 'The full log is attached as ip-log.txt.',
                attachment.truncated ? 'The attached file has the newest entries only.' : null,
            ]
                .filter((part) => part !== null)
                .join('\n');
            for (const ownerId of owners) {
                try {
                    const user = await client.users.fetch(ownerId);
                    await user.send({ content, files: [{ attachment: attachment.buffer, name: 'ip-log.txt' }] });
                } catch (error) {
                    logger?.warn?.(`[iplog] could not DM owner ${ownerId}: ${error?.message || error}`);
                }
            }
        } catch (error) {
            logger?.error?.('[iplog] owner notification failed:', error?.message || error);
        } finally {
            sending = false;
            if (pending.length > 0) arm();
        }
    }

    function notify(entry) {
        if (!entry || owners.length === 0) return;
        pending.push(entry);
        if (pending.length > IP_NOTIFY_MAX_PENDING) pending = pending.slice(-IP_NOTIFY_MAX_PENDING);
        arm();
    }

    return { notify, cancel: () => { if (timer) cancel(timer); timer = null; } };
}

async function handleAutocomplete(interaction, service) {
    const focused = interaction.options.getFocused(true);
    if (MANAGER_ONLY_COMMANDS.has(interaction.commandName) && !service.isOwner(interaction.user.id)) {
        await interaction.respond([]);
        return;
    }
    const query = String(focused.value ?? '').trim().toLowerCase();
    if (focused.name === 'duration') {
        const choices = DURATION_CHOICES.filter(
            (choice) => choice.name.toLowerCase().includes(query) || choice.value.toLowerCase().includes(query),
        ).slice(0, 25);
        await interaction.respond(choices);
        return;
    }
    if (focused.name === 'key') {
        const result = service.list({ page: 1, pageSize: 25 });
        const choices = result.items
            .filter((license) => {
                if (!query) return true;
                return (
                    `#${license.id}`.includes(query) ||
                    String(license.id) === query ||
                    license.keyMask.toLowerCase().includes(query) ||
                    (license.discordUsername ?? '').toLowerCase().includes(query) ||
                    license.status.includes(query)
                );
            })
            .slice(0, 25)
            .map((license) => {
                const name = `#${license.id} ${license.keyMask} · ${statusLabel(license)}${license.discordUserId ? ` · ${license.discordUsername ?? license.discordUserId}` : ''}`;
                return { name: name.slice(0, 100), value: `#${license.id}` };
            });
        await interaction.respond(choices);
        return;
    }
    await interaction.respond([]);
}

export function createBot({ token, config, service, ipLog = null, logger = console }) {
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });

    client.on(Events.Error, (error) => {
        logger.error('[bot] client error:', error?.message || error);
    });

    client.once(Events.ClientReady, async (readyClient) => {
        logger.log(`[bot] logged in as ${readyClient.user.tag}`);
        try {
            const body = buildCommands().map((command) => command.toJSON());
            if (config.guildId) {
                const guild = await readyClient.guilds.fetch(config.guildId);
                await guild.commands.set(body);
                logger.log(`[bot] registered ${body.length} commands in server ${guild.name} (${config.guildId})`);
            } else {
                await readyClient.application.commands.set(body);
                logger.log(`[bot] registered ${body.length} global commands (may take up to an hour to appear; set GUILD_ID for instant commands)`);
            }
        } catch (error) {
            logger.error('[bot] command registration failed:', error?.message || error);
            if (config.guildId) {
                logger.error('[bot] Check GUILD_ID and make sure the bot was invited to that server.');
            }
        }
    });

    client.on(Events.InteractionCreate, async (interaction) => {
        try {
            if (interaction.isAutocomplete()) {
                await handleAutocomplete(interaction, service);
                return;
            }
            if (!interaction.isChatInputCommand()) return;
            const handler = handlers[interaction.commandName];
            if (!handler) return;
            if (MANAGER_ONLY_COMMANDS.has(interaction.commandName) && !service.isOwner(interaction.user.id)) {
                await interaction.reply({
                    content: 'Only the Niche owner can use this command.',
                    flags: EPHEMERAL,
                });
                return;
            }
            await interaction.deferReply({ flags: EPHEMERAL });
            await handler(interaction, { service, config, logger, ipLog });
        } catch (error) {
            const isExpected = error instanceof LicenseError;
            if (!isExpected) {
                logger.error(`[bot] command /${interaction.commandName ?? 'unknown'} failed:`, error?.stack || error);
            }
            const payload = {
                content: isExpected ? `❌ ${error.message}` : '❌ Something went wrong. Check the bot console for details.',
            };
            try {
                if (interaction.isAutocomplete()) {
                    await interaction.respond([]);
                } else if (interaction.deferred || interaction.replied) {
                    await interaction.editReply(payload);
                } else {
                    await interaction.reply({ ...payload, flags: EPHEMERAL });
                }
            } catch {
                // The interaction may have expired; nothing else to do.
            }
        }
    });

    return client;
}

export async function startBot({ token, config, service, ipLog = null, logger = console }) {
    const client = createBot({ token, config, service, ipLog, logger });
    await client.login(token);
    return client;
}

export { buildCommands, MANAGER_ONLY_COMMANDS, handlers };
