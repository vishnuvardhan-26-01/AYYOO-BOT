import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ROAST_LEVEL_LABELS } from '../../config/defaults.js';
import { currentSchemaVersion } from '../../memory/database.js';
import { isBotOwner, resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

/**
 * Intentionally unrestricted at Discord registration so DISCORD_OWNER_ID retains
 * cross-guild access even without Manage Server. Enforces admin/owner at runtime.
 */
export const reportCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('report')
    .setDescription('Administrative health and diagnostics report for this server'),

  async execute({ interaction, deps }): Promise<void> {
    const authority = resolveAdminAuthority(interaction, deps.config);
    if (authority === 'none') {
      await interaction.reply({
        content: 'Permission denied. Only server administrators (Manage Server) or the configured bot owner can view `/report`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (authority === 'owner_override') {
      deps.audit.record({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: 'report.inspect',
        actorAuthority: authority,
      });
    }

    const settings = deps.guildSettings.peek(interaction.guildId);
    const allowedCount = deps.channelAllowlist.count(interaction.guildId);
    const stop = deps.emergencyStop.status();
    const health = await deps.ollama.health();
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - deps.startedAt) / 1000));
    const ownerView = authority === 'owner_override' || isBotOwner(interaction.user.id, deps.config);

    const aiLine = health.available
      ? `Ollama **up** (v${health.version}) · model \`${health.model}\` ${health.modelPresent ? 'present' : '**missing**'}`
      : `Ollama **unavailable** — text features stay silent. (${health.error})`;

    const auditAndScopeLines = ownerView
      ? [
          `Emergency stop: **${stop.active ? `ACTIVE (${stop.since ?? 'unknown'})` : 'inactive'}**`,
          `Schema version: **${currentSchemaVersion(deps.db)}** · Servers tracked: **${deps.guildSettings.count()}**`,
          `Audited control changes (guild / global): **${deps.audit.countForGuild(interaction.guildId)}** / **${deps.audit.count()}**`,
        ]
      : [
          `Emergency stop: **${stop.active ? 'ACTIVE' : 'inactive'}**`,
          `Schema version: **${currentSchemaVersion(deps.db)}** · Guild audited changes: **${deps.audit.countForGuild(interaction.guildId)}**`,
        ];

    const lines = [
      '**AYYOO BOT — Administrative Report**',
      `Observation: **${settings.observationEnabled ? 'ON' : 'OFF'}** · Allowlisted channels: **${allowedCount}** · Quiet: **${settings.quietMode ? 'ON' : 'OFF'}**`,
      `Roast level: **Level ${settings.roastLevel} — ${ROAST_LEVEL_LABELS[settings.roastLevel]}** · Brutal roast: **${settings.brutalRoastEnabled ? 'Enabled' : 'Disabled'}**`,
      ...auditAndScopeLines,
      `Safety filter: **Always active** (deterministic pre-LLM gate)`,
      aiLine,
      `Uptime: **${Math.floor(uptimeSeconds / 60)}m ${uptimeSeconds % 60}s**`,
      `Phase: **2B M8 (controls, commentary, autonomous participation & entertainment commands)** — voice arrives in Phase 4.`,
    ];

    await interaction.editReply({ content: lines.join('\n') });
  },
};
