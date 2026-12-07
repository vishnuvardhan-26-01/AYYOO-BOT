import type {
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import type { OllamaClient } from '../ai/ollama.js';
import type { AppConfig } from '../config/environment.js';
import type { ConversationLifecycleHooks } from '../conversation/types.js';
import type { AuditLog } from '../memory/audit-log.js';
import type { BotStateStore } from '../memory/bot-state.js';
import type { ChannelAllowlistStore } from '../memory/channel-allowlist.js';
import type { DatabaseConnection } from '../memory/database.js';
import type { GuildSettingsStore } from '../memory/guild-settings.js';
import type { MemberPrivacyStore } from '../memory/member-privacy.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { Logger } from '../utils/logger.js';
import type { EntertainmentCommandService } from './entertainment-service.js';

/** Everything a slash command or interactive control may touch. Discord code never imports AI internals directly. */
export interface BotDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly db: DatabaseConnection;
  readonly guildSettings: GuildSettingsStore;
  readonly channelAllowlist: ChannelAllowlistStore;
  readonly memberPrivacy: MemberPrivacyStore;
  readonly botState: BotStateStore;
  readonly audit: AuditLog;
  readonly emergencyStop: EmergencyStopService;
  readonly ollama: OllamaClient;
  readonly conversationHooks?: ConversationLifecycleHooks;
  readonly entertainmentService?: EntertainmentCommandService;
  readonly startedAt: number;
}

export interface CommandContext {
  readonly interaction: ChatInputCommandInteraction;
  readonly deps: BotDependencies;
}

/**
 * Every builder shape discord.js produces once `.addSubcommand()` or
 * `.addStringOption()` narrows the fluent type.
 */
export type SlashCommandData =
  | SlashCommandBuilder
  | SlashCommandOptionsOnlyBuilder
  | SlashCommandSubcommandsOnlyBuilder;

export interface SlashCommand {
  readonly data: SlashCommandData;
  execute(context: CommandContext): Promise<void>;
}
