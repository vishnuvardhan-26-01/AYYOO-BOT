import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

export const quietCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('quiet')
    .setDescription('View or toggle quiet mode for this server')
    .addStringOption((option) =>
      option
        .setName('state')
        .setDescription('on = suppress autonomous output and voice, off = allow normal operation')
        .setRequired(false)
        .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }),
    ),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guildId = interaction.guildId;
    const authority = resolveAdminAuthority(interaction, deps.config);
    const requested = interaction.options.getString('state');

    if (authority === 'none') {
      const current = deps.guildSettings.peek(guildId);
      await interaction.reply({
        content: [
          `Quiet mode is currently **${current.quietMode ? 'ON' : 'OFF'}** for this server.`,
          'Only server administrators (Manage Server) can change quiet mode. Contact a server administrator to request a change.',
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (requested === null) {
      const current = deps.guildSettings.peek(guildId);
      await interaction.reply({
        content: `Quiet mode is currently **${current.quietMode ? 'ON' : 'OFF'}**. Use \`/quiet state:on\` or \`/quiet state:off\` to change it.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const quiet = requested === 'on';
    deps.db.transaction(() => {
      deps.guildSettings.setQuietMode(guildId, quiet, interaction.guild?.name);
      deps.audit.record({
        guildId,
        actorId: interaction.user.id,
        action: quiet ? 'quiet.enable' : 'quiet.disable',
        actorAuthority: authority,
      });
    })();

    if (quiet) {
      deps.conversationHooks?.onQuietModeEnabled(guildId);
    }

    await interaction.reply({
      content: quiet
        ? 'Quiet mode **ON**. Autonomous participation and voice initiation are suppressed (explicit entertainment text commands remain permitted once available).'
        : 'Quiet mode **OFF**. Autonomous participation may operate where enabled (voice never auto-reconnects).',
      flags: MessageFlags.Ephemeral,
    });
  },
};
