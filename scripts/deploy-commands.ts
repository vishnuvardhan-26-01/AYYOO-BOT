import { config as loadDotenv } from 'dotenv';
import { REST, Routes } from 'discord.js';
import { commands } from '../src/bot/commands/index.js';
import { loadConfig } from '../src/config/environment.js';
import { isAppError } from '../src/utils/errors.js';

loadDotenv({ quiet: true });

async function deploy(): Promise<void> {
  const config = loadConfig();
  const body = commands.map((command) => command.data.toJSON());
  const rest = new REST({ version: '10' }).setToken(config.discord.token);

  const route = config.discord.guildId
    ? Routes.applicationGuildCommands(config.discord.clientId, config.discord.guildId)
    : Routes.applicationCommands(config.discord.clientId);

  const registered = (await rest.put(route, { body })) as unknown[];

  const scope = config.discord.guildId ? `guild ${config.discord.guildId}` : 'globally (may take up to an hour)';
  process.stdout.write(`Registered ${registered.length} slash commands ${scope}:\n`);
  for (const command of commands) {
    process.stdout.write(`  /${command.data.name} — ${command.data.description}\n`);
  }
}

deploy().catch((error: unknown) => {
  if (isAppError(error)) {
    process.stderr.write(`\nCommand registration failed.\n\n${error.message}\n\n`);
  } else {
    process.stderr.write(
      `\nCommand registration failed: ${error instanceof Error ? error.message : String(error)}\n` +
        'Check DISCORD_TOKEN and DISCORD_CLIENT_ID, and make sure the bot is invited to the server.\n\n',
    );
  }
  process.exitCode = 1;
});
