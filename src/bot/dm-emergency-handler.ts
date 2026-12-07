import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { ButtonInteraction, Message } from 'discord.js';
import type { BotDependencies } from './types.js';

export const DM_EMERGENCY_CONFIRM_PREFIX = 'emergency_resume_confirm:';
export const DM_EMERGENCY_CANCEL_PREFIX = 'emergency_resume_cancel:';

type ParsedDmCommand =
  | { readonly action: 'stop'; readonly reason?: string }
  | { readonly action: 'status' }
  | { readonly action: 'resume' }
  | { readonly action: 'confirm'; readonly code: string }
  | { readonly action: 'cancel' };

export function parseDmEmergencyCommand(rawContent: string): ParsedDmCommand | null {
  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();

  if (lower === 'status' || lower === 'emergency status') {
    return { action: 'status' };
  }

  if (lower === 'resume' || lower === 'emergency resume') {
    return { action: 'resume' };
  }

  if (lower === 'cancel' || lower === 'emergency cancel') {
    return { action: 'cancel' };
  }

  const confirmMatch = trimmed.match(/^(?:emergency\s+)?confirm\s+([a-z0-9]{4,16})$/i);
  if (confirmMatch?.[1]) {
    return { action: 'confirm', code: confirmMatch[1].toUpperCase() };
  }

  if (lower === 'stop' || lower === 'emergency stop') {
    return { action: 'stop' };
  }

  const stopWithReason = trimmed.match(/^(?:emergency\s+)?stop\s+(.+)$/is);
  if (stopWithReason?.[1]) {
    return { action: 'stop', reason: stopWithReason[1].trim() };
  }

  return null;
}

/**
 * Handles owner-authenticated Discord DM emergency controls.
 * Note: Standard DM messages and DM component updates are private 1:1 messages;
 * Discord's MessageFlags.Ephemeral is never used in DMs.
 */
export async function handleDmMessage(message: Message, deps: BotDependencies): Promise<void> {
  if (message.inGuild() || message.author.bot || message.author.system) return;

  const parsed = parseDmEmergencyCommand(message.content);
  const ownerId = deps.config.discord.ownerId;

  if (!ownerId || message.author.id !== ownerId) {
    if (parsed) {
      deps.logger.warn(
        { actorId: message.author.id, attemptedAction: parsed.action },
        'unauthorized DM emergency attempt rejected',
      );
      await message.reply({ content: 'You are not authorized to use emergency controls.' }).catch(() => undefined);
    }
    return;
  }

  if (!parsed) {
    await message.reply({
      content:
        'Emergency DM commands: `stop [reason]`, `status`, `resume`, `confirm <CODE>`, `cancel`.',
    });
    return;
  }

  if (parsed.action === 'stop') {
    const result = deps.emergencyStop.activate(message.author.id, parsed.reason, null, 'dm', 'owner');
    deps.logger.warn(
      { actorId: message.author.id, reason: result.state.reason, persistedToDb: result.persistedToDb },
      'global emergency stop activated via owner DM',
    );
    const dbNote = result.persistedToDb
      ? ''
      : '\nWarning: SQLite persistence failed — live in-memory halt and lock sentinel are ACTIVE.';
    await message.reply({
      content:
        `Emergency stop is **ACTIVE** as of ${result.state.since ?? 'now'}.` +
        (result.state.reason ? `\nReason: ${result.state.reason}` : '') +
        `\nAll non-essential bot output and active queues are halted.${dbNote}`,
    });
    return;
  }

  if (parsed.action === 'status') {
    const stop = deps.emergencyStop.status();
    const health = await deps.ollama.health();
    const lines = [
      '**AYYOO BOT — Owner Emergency Status**',
      `Emergency stop: **${stop.active ? 'ACTIVE' : 'inactive'}**`,
      ...(stop.active
        ? [
            `Since: ${stop.since ?? 'unknown'}`,
            `Actor: ${stop.actorId ?? 'unknown'}`,
            `Reason: ${stop.reason ?? '(none)'}`,
          ]
        : []),
      `Tracked guilds: **${deps.guildSettings.count()}**`,
      `Ollama: **${health.available ? `up (${health.model})` : `unavailable (${health.error})`}**`,
    ];
    await message.reply({ content: lines.join('\n') });
    return;
  }

  if (parsed.action === 'cancel') {
    deps.emergencyStop.cancelChallenge(message.author.id, 'dm');
    await message.reply({ content: 'Pending resume confirmation cancelled. Emergency stop status unchanged.' });
    return;
  }

  if (parsed.action === 'resume') {
    const request = deps.emergencyStop.requestResume(message.author.id, 'dm');
    if (!request.ok) {
      await message.reply({ content: request.error });
      return;
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${DM_EMERGENCY_CONFIRM_PREFIX}${request.challenge.id}`)
        .setLabel('Confirm Global Resume')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${DM_EMERGENCY_CANCEL_PREFIX}${request.challenge.id}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary),
    );

    const lines = [
      '**Two-Step Global Resume Confirmation**',
      `Stopped since: ${request.state.since ?? 'unknown'}`,
      `Stopped by: ${request.state.actorId ?? 'unknown'}`,
      `Reason: ${request.state.reason ?? '(none)'}`,
      '',
      'Resuming lifts ONLY the global emergency stop. Guild observation, quiet mode, channel allowlists, and roast levels remain unchanged.',
      `Click **Confirm Global Resume** below or reply \`confirm ${request.challenge.code}\` within 60 seconds.`,
    ];

    await message.reply({ content: lines.join('\n'), components: [row] });
    return;
  }

  // parsed.action === 'confirm'
  const confirmed = deps.emergencyStop.confirmResume(message.author.id, parsed.code, 'dm', null, 'owner');
  if (!confirmed.ok) {
    await message.reply({ content: confirmed.error });
    return;
  }

  deps.logger.info({ actorId: message.author.id, source: 'dm' }, 'global emergency stop cleared via owner DM');
  await message.reply({
    content:
      'Emergency stop **CLEARED**. Global operation may resume; existing guild observation, quiet mode, channel allowlists, and roast levels remain unchanged.',
  });
}

export async function handleDmEmergencyButton(interaction: ButtonInteraction, deps: BotDependencies): Promise<void> {
  const ownerId = deps.config.discord.ownerId;
  if (!ownerId || interaction.user.id !== ownerId) {
    deps.logger.warn({ actorId: interaction.user.id }, 'unauthorized DM emergency button click rejected');
    await interaction.reply({ content: 'You are not authorized to use emergency controls.' });
    return;
  }

  const customId = interaction.customId;

  if (customId.startsWith(DM_EMERGENCY_CANCEL_PREFIX)) {
    const id = customId.slice(DM_EMERGENCY_CANCEL_PREFIX.length);
    deps.emergencyStop.cancelChallenge(id, 'dm');
    await interaction.update({
      content: 'Global resume cancelled. Emergency stop remains **ACTIVE**.',
      components: [],
    });
    return;
  }

  if (customId.startsWith(DM_EMERGENCY_CONFIRM_PREFIX)) {
    const id = customId.slice(DM_EMERGENCY_CONFIRM_PREFIX.length);
    const confirmed = deps.emergencyStop.confirmResume(interaction.user.id, id, 'dm', null, 'owner');
    if (!confirmed.ok) {
      await interaction.update({ content: confirmed.error, components: [] });
      return;
    }

    deps.logger.info({ actorId: interaction.user.id, source: 'dm' }, 'global emergency stop cleared via DM button');
    await interaction.update({
      content:
        'Emergency stop **CLEARED**. Global operation may resume; existing guild observation, quiet mode, channel allowlists, and roast levels remain unchanged.',
      components: [],
    });
  }
}
