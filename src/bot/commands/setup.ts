import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { ROAST_LEVEL_LABELS } from '../../config/defaults.js';
import { resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

/**
 * Intentionally unrestricted at Discord registration so DISCORD_OWNER_ID retains
 * cross-guild access even without Manage Server. Enforces admin/owner at runtime.
 */
export const setupCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Server onboarding, permission audit, and AYYOO configuration summary'),

  async execute({ interaction, deps }): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const authority = resolveAdminAuthority(interaction, deps.config);
    if (authority === 'none') {
      await interaction.editReply({
        content: 'Permission denied. Only server administrators (Manage Server) or the configured bot owner can run `/setup`.',
      });
      return;
    }

    if (!interaction.guildId) {
      await interaction.editReply({ content: 'This command only works inside a server.' });
      return;
    }

    // Read-only peek avoids mutating SQLite during pure setup inspection.
    const settings = deps.guildSettings.peek(interaction.guildId);
    const allowedCount = deps.channelAllowlist.count(interaction.guildId);
    const stop = deps.emergencyStop.status();

    if (authority === 'owner_override') {
      deps.audit.record({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        action: 'setup.inspect',
        actorAuthority: authority,
      });
    }

    const mePerms = interaction.guild?.members?.me?.permissions;
    const permStatus = mePerms
      ? [
          `ViewChannel=${mePerms.has(PermissionFlagsBits.ViewChannel) ? 'OK' : 'MISSING'}`,
          `SendMessages=${mePerms.has(PermissionFlagsBits.SendMessages) ? 'OK' : 'MISSING'}`,
          `Connect=${mePerms.has(PermissionFlagsBits.Connect) ? 'OK' : 'MISSING'}`,
          `Speak=${mePerms.has(PermissionFlagsBits.Speak) ? 'OK' : 'MISSING'}`,
        ].join(' · ')
      : 'not inspected in test context';

    const warnings: string[] = [];
    if (settings.observationEnabled && allowedCount === 0) {
      warnings.push('Observation is ON, but 0 channels are allowlisted — add channels via `/channels add`.');
    }

    const lines = [
      '**AYYOO BOT — Setup & Configuration**',
      `Observation: **${settings.observationEnabled ? 'ON' : 'OFF'}** · Allowlisted channels: **${allowedCount}** (allowlist-only)`,
      `Quiet mode: **${settings.quietMode ? 'ON' : 'OFF'}**`,
      `Roast level: **Level ${settings.roastLevel} — ${ROAST_LEVEL_LABELS[settings.roastLevel]}**`,
      `Brutal roast: **${settings.brutalRoastEnabled ? 'ENABLED' : 'DISABLED'}** (server owner only via \`/brutal-roast-config\`)`,
      `Global emergency stop: **${stop.active ? 'ACTIVE' : 'inactive'}**`,
      `Safety filter: **Always active** (deterministic pre-LLM gate; no bypass option)`,
      `Discord bot permissions: ${permStatus}`,
      `Model: \`${deps.ollama.model}\` at ${deps.config.ollama.url}`,
      ...(warnings.length > 0 ? ['', ...warnings.map((w) => `Warning: ${w}`)] : []),
      '',
      'Controls: `/observe`, `/channels`, `/quiet`, `/roast-level`, `/brutal-roast-config`, `/status`, `/help`, `/report`.',
      'Entertainment (allowlisted channels): `/roast`, `/brutal-roast`, `/chaos`, `/quote`, `/verdict`, `/rate`.',
    ];

    await interaction.editReply({ content: lines.join('\n') });
  },
};
