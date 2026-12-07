import { MessageFlags } from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction, Interaction } from 'discord.js';
import { commandMap } from './commands/index.js';
import { HELP_PRIVACY_PREFIX, handleHelpPrivacyButton } from './commands/help.js';
import {
  DM_EMERGENCY_CANCEL_PREFIX,
  DM_EMERGENCY_CONFIRM_PREFIX,
  handleDmEmergencyButton,
} from './dm-emergency-handler.js';
import type { BotDependencies } from './types.js';

function getInteractionAgeMs(interaction: Interaction): number | undefined {
  const ts = (interaction as { readonly createdTimestamp?: unknown }).createdTimestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return undefined;
  }
  return Math.max(0, Date.now() - ts);
}

function logInteractionReceived(
  interaction: Interaction,
  deps: BotDependencies,
  details: { readonly interactionType: 'button' | 'chat_input'; readonly command?: string },
): void {
  const interactionAgeMs = getInteractionAgeMs(interaction);
  deps.logger.info(
    {
      event: 'discord.interaction.received',
      interactionType: details.interactionType,
      ...(details.command !== undefined ? { command: details.command } : {}),
      guildId: interaction.guildId ?? null,
      ...(interactionAgeMs !== undefined ? { interactionAgeMs } : {}),
    },
    details.interactionType === 'chat_input'
      ? 'received Discord slash interaction'
      : 'received Discord interaction',
  );
}

/**
 * Central interaction entry point. Every failure is logged and answered —
 * an unhandled interaction would leave the user staring at "thinking…".
 */
export async function handleInteraction(interaction: Interaction, deps: BotDependencies): Promise<void> {
  if (interaction.isButton()) {
    logInteractionReceived(interaction, deps, { interactionType: 'button' });
    await routeButton(interaction, deps);
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  logInteractionReceived(interaction, deps, {
    interactionType: 'chat_input',
    command: interaction.commandName,
  });

  const command = commandMap.get(interaction.commandName);
  if (!command) {
    deps.logger.warn({ command: interaction.commandName }, 'received unknown command');
    await safeReply(interaction, 'That command is not registered with this bot version.');
    return;
  }

  if (!interaction.inGuild()) {
    await safeReply(interaction, 'AYYOO slash commands only work inside a server.');
    return;
  }

  try {
    await command.execute({ interaction, deps });
  } catch (error) {
    deps.logger.error(
      { err: error, command: interaction.commandName, guildId: interaction.guildId },
      'command execution failed',
    );

    await safeCommandErrorReply(interaction);
  }
}

async function routeButton(interaction: ButtonInteraction, deps: BotDependencies): Promise<void> {
  const customId = interaction.customId;

  if (!interaction.inGuild()) {
    if (customId.startsWith(DM_EMERGENCY_CONFIRM_PREFIX) || customId.startsWith(DM_EMERGENCY_CANCEL_PREFIX)) {
      try {
        await handleDmEmergencyButton(interaction, deps);
      } catch (error) {
        deps.logger.error({ err: error, customId }, 'DM button interaction failed');
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: 'That failed on my side. Check local logs.' }).catch(() => undefined);
        }
      }
    }
    return;
  }

  if (customId.startsWith(HELP_PRIVACY_PREFIX)) {
    try {
      await handleHelpPrivacyButton(interaction, deps);
    } catch (error) {
      deps.logger.error({ err: error, customId, guildId: interaction.guildId }, 'help privacy button failed');
      await safeCommandErrorReply(interaction);
    }
  }
}

async function safeCommandErrorReply(interaction: ChatInputCommandInteraction | ButtonInteraction): Promise<void> {
  const content = 'That failed on my side. The error is logged — nothing was silently skipped.';

  if (interaction.deferred) {
    await interaction.editReply({ content }).catch(() => undefined);
  } else if (interaction.replied) {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }
}

async function safeReply(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
}
