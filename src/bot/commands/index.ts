import { brutalRoastConfigCommand } from './brutal-roast-config.js';
import { channelsCommand } from './channels.js';
import {
  brutalRoastCommand,
  chaosCommand,
  quoteCommand,
  rateCommand,
  roastCommand,
  verdictCommand,
} from './entertainment.js';
import { helpCommand } from './help.js';
import { observeCommand } from './observe.js';
import { quietCommand } from './quiet.js';
import { reportCommand } from './report.js';
import { roastLevelCommand } from './roast-level.js';
import { setupCommand } from './setup.js';
import { statusCommand } from './status.js';
import type { SlashCommand } from '../types.js';

export const commands: readonly SlashCommand[] = [
  setupCommand,
  observeCommand,
  channelsCommand,
  quietCommand,
  roastLevelCommand,
  statusCommand,
  helpCommand,
  reportCommand,
  roastCommand,
  brutalRoastCommand,
  brutalRoastConfigCommand,
  chaosCommand,
  quoteCommand,
  verdictCommand,
  rateCommand,
];

export const commandMap: ReadonlyMap<string, SlashCommand> = new Map(
  commands.map((command) => [command.data.name, command]),
);
