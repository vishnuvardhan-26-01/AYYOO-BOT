import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

export const observeCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('observe')
    .setDescription('View or change AYYOO passive observation for this server')
    .addStringOption((option) =>
      option
        .setName('state')
        .setDescription('on = allow observation in allowlisted channels, off = stop passive observation')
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
      const channelCount = deps.channelAllowlist.count(guildId);
      await interaction.reply({
        content: [
          `Observation is currently **${current.observationEnabled ? 'ON' : 'OFF'}** for this server (allowlisted channels: **${channelCount}**).`,
          'Only server administrators (Manage Server) can change observation settings. Contact a server administrator to request a change.',
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (requested === null) {
      const current = deps.guildSettings.peek(guildId);
      const channelCount = deps.channelAllowlist.count(guildId);
      await interaction.reply({
        content: `Observation is currently **${current.observationEnabled ? 'ON' : 'OFF'}** (allowlisted channels: **${channelCount}**). Use \`/observe state:on\` or \`/observe state:off\` to change it.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const enable = requested === 'on';
    const settings = deps.db.transaction(() => {
      const updated = deps.guildSettings.setObservation(guildId, enable, interaction.guild?.name);
      deps.audit.record({
        guildId,
        actorId: interaction.user.id,
        action: enable ? 'observation.enable' : 'observation.disable',
        actorAuthority: authority,
      });
      return updated;
    })();

    if (!settings.observationEnabled) {
      deps.conversationHooks?.onObservationDisabled(guildId);
    }

    const channelCount = deps.channelAllowlist.count(guildId);

    deps.logger.info(
      { guildId, actorId: interaction.user.id, authority, enabled: settings.observationEnabled },
      'observation setting changed',
    );

    const content = enable
      ? `Observation is **ON** for this server (allowlisted channels: **${channelCount}**). Passive observation uses allowlisted channels only (\`/channels add\`) and does not activate server memory.`
      : 'Observation is **OFF**. AYYOO will not passively observe or autonomously comment in this server.';

    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  },
};
