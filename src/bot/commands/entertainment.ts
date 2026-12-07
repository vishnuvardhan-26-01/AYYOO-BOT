import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import type { EntertainmentCommandMode } from '../../conversation/command-profiles.js';
import type { BotDependencies, SlashCommand } from '../types.js';

async function runEntertainmentCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDependencies,
  mode: EntertainmentCommandMode,
): Promise<void> {
  if (!deps.entertainmentService) {
    await interaction
      .reply({
        content: 'Entertainment commands are not initialized yet on this runtime.',
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => undefined);
    return;
  }

  await deps.entertainmentService.executeSlashCommand(interaction, mode);
}

export const roastCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('roast')
    .setDescription('Roast a server member or supplied subject (5-minute server-wide cooldown)')
    .addUserOption((option) =>
      option.setName('target').setDescription('Server member to roast').setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('subject')
        .setDescription('Subject, bad take, or extra roast angle')
        .setMaxLength(300)
        .setRequired(false),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'roast');
  },
};

export const brutalRoastCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('brutal-roast')
    .setDescription('Harsher comedic roast mode when enabled by server owner (10m server cooldown)')
    .addUserOption((option) =>
      option.setName('target').setDescription('Server member to roast').setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('subject')
        .setDescription('Subject or bad take to dismantle')
        .setMaxLength(300)
        .setRequired(false),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'brutal_roast');
  },
};

export const chaosCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('chaos')
    .setDescription('Generate an unpredictable, funny, and chaotic AYYOO hot take')
    .addStringOption((option) =>
      option
        .setName('theme')
        .setDescription('Optional theme or prompt seed')
        .setMaxLength(300)
        .setRequired(false),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'chaos');
  },
};

export const quoteCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('quote')
    .setDescription('Generate an original funny or memorable AYYOO quote')
    .addStringOption((option) =>
      option
        .setName('topic')
        .setDescription('Optional topic for the quote')
        .setMaxLength(300)
        .setRequired(false),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'quote');
  },
};

export const verdictCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('verdict')
    .setDescription('Get a humorous judge verdict on a situation or bad decision')
    .addStringOption((option) =>
      option
        .setName('situation')
        .setDescription('Situation, statement, or dispute to judge')
        .setMaxLength(400)
        .setRequired(true),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'verdict');
  },
};

export const rateCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('rate')
    .setDescription('Rate a member or subject out of 10 with AYYOO commentary')
    .addUserOption((option) =>
      option.setName('target').setDescription('Server member to rate').setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('subject')
        .setDescription('Subject, object, or situation to rate')
        .setMaxLength(300)
        .setRequired(false),
    ),

  async execute({ interaction, deps }): Promise<void> {
    await runEntertainmentCommand(interaction, deps, 'rate');
  },
};
