import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { verifyGuildServerOwner } from '../permissions.js';
import type { SlashCommand } from '../types.js';

/**
 * Intentionally unrestricted at Discord registration and enforced strictly against
 * `interaction.guild.ownerId` at runtime. Neither Manage Server admins nor `DISCORD_OWNER_ID`
 * may override the Discord server owner's control over brutal roasting.
 */
export const brutalRoastConfigCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('brutal-roast-config')
    .setDescription('Server-owner control to enable, disable, or inspect /brutal-roast')
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('enable, disable, or view current brutal-roast status')
        .setRequired(false)
        .addChoices(
          { name: 'enable', value: 'enable' },
          { name: 'disable', value: 'disable' },
          { name: 'status', value: 'status' },
        ),
    ),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.inGuild() || !interaction.guildId) {
      await interaction.reply({
        content: 'This command only works inside a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const isOwner = await verifyGuildServerOwner(interaction);
    if (!isOwner) {
      await interaction.reply({
        content:
          'Permission denied. Only the actual Discord server owner can configure or inspect `/brutal-roast-config`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guildId = interaction.guildId;
    const action = interaction.options.getString('action') ?? 'status';

    if (action === 'status') {
      const current = deps.guildSettings.peek(guildId);
      await interaction.reply({
        content: [
          `Brutal roast mode is currently **${current.brutalRoastEnabled ? 'ENABLED' : 'DISABLED'}** on this server.`,
          'Use `/brutal-roast-config action:enable` or `/brutal-roast-config action:disable` to change it.',
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const enable = action === 'enable';
    const updated = deps.db.transaction(() => {
      const next = deps.guildSettings.setBrutalRoastEnabled(guildId, enable, interaction.guild?.name);
      deps.audit.record({
        guildId,
        actorId: interaction.user.id,
        action: enable ? 'brutal_roast.enable' : 'brutal_roast.disable',
        actorAuthority: 'owner',
      });
      return next;
    })();

    deps.logger.info(
      { guildId, actorId: interaction.user.id, authority: 'owner', enabled: updated.brutalRoastEnabled },
      'brutal roast setting changed',
    );

    await interaction.reply({
      content: enable
        ? 'Brutal roast mode **ENABLED** for allowlisted channels on this server (10-minute server-wide cooldown applies).'
        : 'Brutal roast mode **DISABLED**. New `/brutal-roast` executions are immediately blocked.',
      flags: MessageFlags.Ephemeral,
    });
  },
};
