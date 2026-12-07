import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ROAST_LEVEL_LABELS, isRoastLevel } from '../../config/defaults.js';
import { resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

export const roastLevelCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('roast-level')
    .setDescription('View or set the server-wide roast intensity level (3=Savage, 4=Brutal, 5=Unhinged)')
    .addIntegerOption((option) =>
      option
        .setName('level')
        .setDescription('Server-wide roast level (admin only)')
        .setRequired(false)
        .addChoices(
          { name: 'Level 3 — Savage', value: 3 },
          { name: 'Level 4 — Brutal', value: 4 },
          { name: 'Level 5 — Unhinged (Default)', value: 5 },
        ),
    ),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guildId = interaction.guildId;
    const authority = resolveAdminAuthority(interaction, deps.config);
    const requested = interaction.options.getInteger('level');

    if (authority === 'none' || requested === null) {
      const current = deps.guildSettings.peek(guildId);
      const lines = [`Current server roast level: **Level ${current.roastLevel} — ${ROAST_LEVEL_LABELS[current.roastLevel]}**.`];
      if (authority === 'none') {
        lines.push(
          'Only server administrators (Manage Server) can change the roast level. Contact a server administrator to request a change.',
        );
      } else {
        lines.push('Use `/roast-level level:<3|4|5>` to change it.');
      }
      await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
      return;
    }

    if (!isRoastLevel(requested)) {
      await interaction.reply({
        content: 'Invalid roast level. Valid levels are **3 (Savage)**, **4 (Brutal)**, or **5 (Unhinged)**.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const updated = deps.db.transaction(() => {
      const next = deps.guildSettings.setRoastLevel(guildId, requested, interaction.guild?.name);
      deps.audit.record({
        guildId,
        actorId: interaction.user.id,
        action: 'roast_level.set',
        detail: String(next.roastLevel),
        actorAuthority: authority,
      });
      return next;
    })();

    await interaction.reply({
      content: `Server roast level set to **Level ${updated.roastLevel} — ${ROAST_LEVEL_LABELS[updated.roastLevel]}**.`,
      flags: MessageFlags.Ephemeral,
    });
  },
};
