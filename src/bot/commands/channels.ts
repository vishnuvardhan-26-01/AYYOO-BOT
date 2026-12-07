import { ChannelType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { AllowedChannel } from '../../memory/channel-allowlist.js';
import { resolveAdminAuthority } from '../permissions.js';
import type { SlashCommand } from '../types.js';

function formatChannelList(channels: readonly AllowedChannel[]): string {
  if (channels.length === 0) {
    return 'Allowlisted channels: **none** (passive observation is inactive in every channel).';
  }
  return `Allowlisted channels (**${channels.length}**): ${channels.map((ch) => `<#${ch.channelId}>`).join(', ')}`;
}

export const channelsCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('channels')
    .setDescription('View or manage allowlisted channels for passive observation')
    .addSubcommand((sub) => sub.setName('view').setDescription('Show channels allowlisted for passive observation'))
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Add a channel to the observation allowlist (admin only)')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Text or voice channel to allowlist')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a channel from the observation allowlist (admin only)')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Channel to remove from the allowlist')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) => sub.setName('clear').setDescription('Remove all allowlisted channels for this server (admin only)')),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guildId = interaction.guildId;
    const subcommand = interaction.options.getSubcommand(true);
    const authority = resolveAdminAuthority(interaction, deps.config);

    if (subcommand === 'view' || authority === 'none') {
      const current = deps.channelAllowlist.list(guildId);
      const lines = [formatChannelList(current)];
      if (authority === 'none') {
        lines.push(
          'Only server administrators (Manage Server) can modify channel allowlists. Contact a server administrator to request a change.',
        );
      }
      await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
      return;
    }

    if (subcommand === 'add') {
      const target = interaction.options.getChannel('channel', true);
      const targetGuildId = 'guildId' in target ? target.guildId : undefined;
      const inGuildCache = interaction.guild?.channels?.cache ? interaction.guild.channels.cache.has(target.id) : true;

      if ((targetGuildId !== undefined && targetGuildId !== guildId) || (targetGuildId === undefined && !inGuildCache)) {
        await interaction.reply({
          content: 'You can only allowlist channels belonging to this server.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const result = deps.db.transaction(() => {
        const res = deps.channelAllowlist.add(
          guildId,
          target.id,
          interaction.user.id,
          interaction.guild?.name,
        );

        if (res.added) {
          deps.audit.record({
            guildId,
            actorId: interaction.user.id,
            action: 'channels.add',
            detail: target.id,
            actorAuthority: authority,
          });
        }

        return res;
      })();

      await interaction.reply({
        content: [
          result.added ? `Added <#${target.id}> to the observation allowlist.` : `<#${target.id}> is already allowlisted.`,
          formatChannelList(result.channels),
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (subcommand === 'remove') {
      const target = interaction.options.getChannel('channel', true);
      const result = deps.db.transaction(() => {
        const res = deps.channelAllowlist.remove(guildId, target.id);
        if (res.removed) {
          deps.audit.record({
            guildId,
            actorId: interaction.user.id,
            action: 'channels.remove',
            detail: target.id,
            actorAuthority: authority,
          });
        }
        return res;
      })();

      if (result.removed) {
        deps.conversationHooks?.onChannelRemoved(guildId, target.id);
      }

      await interaction.reply({
        content: [
          result.removed ? `Removed <#${target.id}> from the observation allowlist.` : `<#${target.id}> was not in the allowlist.`,
          formatChannelList(result.channels),
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const cleared = deps.db.transaction(() => {
      const count = deps.channelAllowlist.clear(guildId);
      if (count > 0) {
        deps.audit.record({
          guildId,
          actorId: interaction.user.id,
          action: 'channels.clear',
          detail: String(count),
          actorAuthority: authority,
        });
      }
      return count;
    })();

    if (cleared > 0) {
      deps.conversationHooks?.onChannelsCleared(guildId);
    }

    await interaction.reply({
      content: `Cleared **${cleared}** allowlisted channel(s). Passive observation is now inactive in every channel.`,
      flags: MessageFlags.Ephemeral,
    });
  },
};
