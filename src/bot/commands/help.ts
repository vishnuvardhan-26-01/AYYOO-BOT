import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import type { ButtonInteraction } from 'discord.js';
import { PHASE2A_DEFAULTS, ROAST_LEVEL_LABELS } from '../../config/defaults.js';
import { resolveMemberAuditAuthority } from '../permissions.js';
import type { BotDependencies, SlashCommand } from '../types.js';

export const HELP_PRIVACY_PREFIX = 'help_privacy:';

const MAX_DEBOUNCE_ENTRIES = 256;
const mutationDebounce = new Map<string, number>();

function pruneMutationDebounce(now: number): void {
  if (mutationDebounce.size <= MAX_DEBOUNCE_ENTRIES) return;
  for (const [key, timestamp] of mutationDebounce.entries()) {
    if (now - timestamp >= PHASE2A_DEFAULTS.helpButtonDebounceMs) {
      mutationDebounce.delete(key);
    }
  }
}

function buildHelpView(guildId: string, userId: string, deps: BotDependencies): {
  readonly content: string;
  readonly components: ActionRowBuilder<ButtonBuilder>[];
} {
  const settings = deps.guildSettings.peek(guildId);
  const channelCount = deps.channelAllowlist.count(guildId);
  const privacy = deps.memberPrivacy.get(guildId, userId);
  const stop = deps.emergencyStop.status();

  const lines = [
    '**AYYOO BOT — Help & Personal Privacy Control**',
    `Server observation: **${settings.observationEnabled ? 'ON' : 'OFF'}** (${channelCount} allowlisted channel(s)) · Quiet mode: **${settings.quietMode ? 'ON' : 'OFF'}**`,
    `Roast level: **Level ${settings.roastLevel} — ${ROAST_LEVEL_LABELS[settings.roastLevel]}** · Global status: **${stop.active ? 'Paused' : 'Operational'}**`,
    '',
    `Your personal memory setting in this server: **${privacy.memoryOptOut ? 'OPTED OUT' : 'Active (opted in)'}**`,
    '• Opting out deletes all personal memories stored for you in this server (automatic and manual) and blocks future personal extraction, storage, retrieval, and manual saves.',
    '• Use `/status`, `/observe`, `/channels`, `/quiet`, or `/roast-level` to inspect current server settings.',
  ];

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    privacy.memoryOptOut
      ? new ButtonBuilder()
          .setCustomId(`${HELP_PRIVACY_PREFIX}opt_in:${userId}`)
          .setLabel('Opt In to Personal Memory')
          .setStyle(ButtonStyle.Success)
      : new ButtonBuilder()
          .setCustomId(`${HELP_PRIVACY_PREFIX}opt_out_prompt:${userId}`)
          .setLabel('Opt Out & Delete My Personal Memory')
          .setStyle(ButtonStyle.Danger),
  );

  return { content: lines.join('\n'), components: [row] };
}

export const helpCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show how AYYOO works and manage your personal-memory privacy in this server'),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    const view = buildHelpView(interaction.guildId, interaction.user.id, deps);
    await interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
  },
};

export async function handleHelpPrivacyButton(interaction: ButtonInteraction, deps: BotDependencies): Promise<void> {
  if (!interaction.guildId) return;

  const rest = interaction.customId.slice(HELP_PRIVACY_PREFIX.length);
  const [action, targetUserId] = rest.split(':');
  if (!action || !targetUserId) return;

  if (interaction.user.id !== targetUserId) {
    await interaction.reply({
      content: 'Use `/help` yourself to manage your own personal-memory privacy settings.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guildId = interaction.guildId;

  // Step 1 prompt and cancel are always immediate so Step 2 confirmation never blocks on Step 1.
  if (action === 'opt_out_prompt') {
    const confirmRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${HELP_PRIVACY_PREFIX}opt_out_confirm:${interaction.user.id}`)
        .setLabel('Confirm Permanent Delete & Opt Out')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`${HELP_PRIVACY_PREFIX}cancel:${interaction.user.id}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary),
    );

    await interaction.update({
      content: [
        '**Confirm Personal-Memory Opt-Out**',
        'This will permanently delete ALL personal memories belonging to you in this server (automatic and manual) and block all future personal extraction, storage, retrieval, and manual saves.',
        'Are you sure you want to opt out in this server?',
      ].join('\n'),
      components: [confirmRow],
    });
    return;
  }

  if (action === 'cancel') {
    const view = buildHelpView(guildId, interaction.user.id, deps);
    await interaction.update(view);
    return;
  }

  if (action !== 'opt_out_confirm' && action !== 'opt_in') {
    return;
  }

  const debounceKey = `${guildId}:${interaction.user.id}`;
  const now = Date.now();
  const lastMutation = mutationDebounce.get(debounceKey) ?? 0;
  if (now - lastMutation < PHASE2A_DEFAULTS.helpButtonDebounceMs) {
    await interaction.reply({
      content: 'Please wait a few seconds before toggling privacy controls again.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const hasManageGuild = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) === true;
  const authority = resolveMemberAuditAuthority(hasManageGuild, interaction.user.id, deps.config);

  if (action === 'opt_out_confirm') {
    deps.db.transaction(() => {
      deps.memberPrivacy.optOut(guildId, interaction.user.id, interaction.guild?.name);
      deps.audit.record({
        guildId,
        actorId: interaction.user.id,
        action: 'memory.opt_out',
        actorAuthority: authority,
      });
    })();

    deps.conversationHooks?.onMemberOptOut(guildId, interaction.user.id);

    mutationDebounce.set(debounceKey, now);
    pruneMutationDebounce(now);

    const view = buildHelpView(guildId, interaction.user.id, deps);
    await interaction.update({
      content: `**Opt-out confirmed.** Future personal memory extraction, storage, retrieval, and manual saves are now blocked for you in this server.\n\n${view.content}`,
      components: view.components,
    });
    return;
  }

  deps.db.transaction(() => {
    deps.memberPrivacy.optIn(guildId, interaction.user.id, interaction.guild?.name);
    deps.audit.record({
      guildId,
      actorId: interaction.user.id,
      action: 'memory.opt_in',
      actorAuthority: authority,
    });
  })();

  mutationDebounce.set(debounceKey, now);
  pruneMutationDebounce(now);

  const view = buildHelpView(guildId, interaction.user.id, deps);
  await interaction.update({
    content: `**Opt-in confirmed.** Personal memory is re-enabled going forward (any previously deleted memories cannot be restored).\n\n${view.content}`,
    components: view.components,
  });
}

export function resetHelpButtonDebounceForTests(): void {
  mutationDebounce.clear();
}
