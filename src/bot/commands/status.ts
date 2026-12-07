import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { OllamaHealth } from '../../ai/ollama.js';
import { ROAST_LEVEL_LABELS } from '../../config/defaults.js';
import type { SlashCommand } from '../types.js';

function formatAiEngineStatus(health: OllamaHealth): string {
  if (health.available) {
    return health.modelPresent ? 'Available' : 'Model Unavailable';
  }
  return health.busy ? 'Busy' : 'Offline';
}

/**
 * Public, sanitized bot status command for all server members.
 * Defers before checking Ollama and uses cachedHealth() so public /status
 * never times out Discord's 3s window or floods the single-flight queue.
 * Never exposes actor IDs, internal paths, schema versions, or owner configuration.
 */
export const statusCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('View sanitized AYYOO BOT operational status for this server'),

  async execute({ interaction, deps }): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'This command only works inside a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const settings = deps.guildSettings.peek(interaction.guildId);
    const allowedCount = deps.channelAllowlist.count(interaction.guildId);
    const stop = deps.emergencyStop.status();
    const health = await deps.ollama.cachedHealth();

    const lines = [
      '**AYYOO BOT — Server Status**',
      `Global status: **${stop.active ? 'Paused (Emergency Stop Active)' : 'Operational'}**`,
      `Observation: **${settings.observationEnabled ? 'ON' : 'OFF'}** · Allowlisted channels: **${allowedCount}**`,
      `Quiet mode: **${settings.quietMode ? 'ON' : 'OFF'}**`,
      `Roast level: **Level ${settings.roastLevel} — ${ROAST_LEVEL_LABELS[settings.roastLevel]}**`,
      `Brutal roast: **${settings.brutalRoastEnabled ? 'Enabled' : 'Disabled'}**`,
      `AI engine: **${formatAiEngineStatus(health)}**`,
      `Safety filter: **Active**`,
    ];

    await interaction.editReply({ content: lines.join('\n') });
  },
};
