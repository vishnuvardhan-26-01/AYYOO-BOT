import { PermissionFlagsBits } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import type { AppConfig } from '../config/environment.js';
import type { AuditAuthority } from '../memory/audit-log.js';

export type AdminAuthority = 'guild_admin' | 'owner_override' | 'none';

export function isBotOwner(userId: string, config: AppConfig): boolean {
  return Boolean(config.discord.ownerId && userId === config.discord.ownerId);
}

/**
 * Strictly verifies the actual Discord server owner (`guild.ownerId`) at runtime.
 * Never grants authority via Manage Server or `DISCORD_OWNER_ID` override, and fails closed
 * when guild ownership cannot be verified.
 */
export async function verifyGuildServerOwner(interaction: ChatInputCommandInteraction): Promise<boolean> {
  if (!interaction.inGuild() || !interaction.guildId) {
    return false;
  }

  let ownerId = interaction.guild?.ownerId;
  if (!ownerId && interaction.client?.guilds && typeof interaction.client.guilds.fetch === 'function') {
    try {
      const fetched = await interaction.client.guilds.fetch(interaction.guildId);
      ownerId = fetched?.ownerId;
    } catch {
      return false;
    }
  }

  return typeof ownerId === 'string' && ownerId.length > 0 && interaction.user.id === ownerId;
}

/** Verifies whether the caller holds Discord Manage Server permission in the current guild. */
export function isGuildAdmin(interaction: ChatInputCommandInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) === true;
}

/**
 * Resolves administrative authority for AYYOO bot configuration.
 * All privileged commands enforce this at execution time rather than hiding via
 * Discord default_member_permissions so DISCORD_OWNER_ID retains cross-guild access.
 */
export function resolveAdminAuthority(
  interaction: ChatInputCommandInteraction,
  config: AppConfig,
): AdminAuthority {
  if (isGuildAdmin(interaction)) {
    return 'guild_admin';
  }
  if (isBotOwner(interaction.user.id, config)) {
    return 'owner_override';
  }
  return 'none';
}

export function resolveMemberAuditAuthority(
  hasManageGuild: boolean,
  userId: string,
  config: AppConfig,
): AuditAuthority {
  if (hasManageGuild) return 'guild_admin';
  if (isBotOwner(userId, config)) return 'owner_override';
  return 'member';
}
