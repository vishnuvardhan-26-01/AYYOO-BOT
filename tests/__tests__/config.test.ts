import { describe, expect, it } from 'vitest';
import { APPROVED_OLLAMA_MODEL, DEFAULT_DATABASE_PATH, isLoopbackOllamaUrl, loadConfig } from '../../src/config/environment.js';
import { ConfigError } from '../../src/utils/errors.js';

function patchEnv(
  values: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  return {
    // Pin the environment so the suite does not depend on Vitest's NODE_ENV.
    NODE_ENV: 'development',
    ...values,
  };
}

it('returns valid defaults when the common required fields are supplied', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
      DISCORD_GUILD_ID: '12345678901234567891',
      DISCORD_OWNER_ID: '12345678901234567892',
      OLLAMA_URL: 'http://127.0.0.1:11434',
      OLLAMA_MODEL: 'gemma3:4b',
      OLLAMA_TIMEOUT_MS: '25000',
      DATABASE_PATH: 'C:\\AYYOO BOT\\data\\ayyoo.db',
      LOG_LEVEL: 'info',
    }),
  );

  expect(config.nodeEnv).toBe('development');
  expect(config.discord.token).toBe('test-token-placeholder');
  expect(config.discord.clientId).toBe('12345678901234567890');
  expect(config.discord.guildId).toBe('12345678901234567891');
  expect(config.discord.ownerId).toBe('12345678901234567892');
  expect(config.ollama.url).toBe('http://127.0.0.1:11434');
  expect(config.ollama.model).toBe('gemma3:4b');
  expect(config.ollama.timeoutMs).toBe(25000);
  expect(config.database.path).toBe('C:\\AYYOO BOT\\data\\ayyoo.db');
  expect(config.logLevel).toBe('info');
  expect('safety' in config).toBe(false);
});

it('applies library defaults for optional fields', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
    }),
  );

  expect(config.ollama.url).toBe('http://127.0.0.1:11434');
  expect(config.ollama.model).toBe('gemma3:4b');
  expect(config.ollama.model).toBe(APPROVED_OLLAMA_MODEL);
  expect(config.ollama.timeoutMs).toBe(25000);
  expect(config.database.path).toBe(DEFAULT_DATABASE_PATH);
  expect(config.logLevel).toBe('info');
});

it('keeps optional guild, owner and guild-id fields as undefined when omitted', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
    }),
  );

  expect(config.discord.guildId).toBeUndefined();
  expect(config.discord.ownerId).toBeUndefined();
});

it('accepts blank-string guild and owner ids as undefined', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
      DISCORD_GUILD_ID: '',
      DISCORD_OWNER_ID: '   ',
    }),
  );

  expect(config.discord.guildId).toBeUndefined();
  expect(config.discord.ownerId).toBeUndefined();
});

it('ignores legacy SAFETY_FILTER_ENABLED=false and exposes no runtime bypass', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
      SAFETY_FILTER_ENABLED: 'false',
      OLLAMA_URL: 'http://localhost:11434',
      OLLAMA_TIMEOUT_MS: '25000',
    }),
  );

  expect('safety' in config).toBe(false);
});

it('trims surrounding whitespace from the Ollama URL', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
      OLLAMA_URL: '  http://localhost:11434  ',
    }),
  );

  expect(config.ollama.url).toBe('http://localhost:11434');
});

it('strips a trailing slash from the Ollama URL', () => {
  const config = loadConfig(
    patchEnv({
      DISCORD_TOKEN: 'test-token-placeholder',
      DISCORD_CLIENT_ID: '12345678901234567890',
      OLLAMA_URL: 'http://localhost:11434///',
    }),
  );

  expect(config.ollama.url).toBe('http://localhost:11434');
});

it('rejects a bare hostname Ollama URL', () => {
  expect(() =>
    loadConfig(
      patchEnv({
        DISCORD_TOKEN: 'test-token-placeholder',
        DISCORD_CLIENT_ID: '12345678901234567890',
        OLLAMA_URL: 'localhost:11434',
      }),
    ),
  ).toThrow(ConfigError);
});

it('reports every problem it finds, not just the first', () => {
  let thrown: unknown;

  try {
    loadConfig(
      patchEnv({
        DISCORD_TOKEN: '',
        DISCORD_CLIENT_ID: 'bad',
        DISCORD_OWNER_ID: 'not a snowflake',
        OLLAMA_URL: 'nope',
        OLLAMA_TIMEOUT_MS: 'nope',
      }),
    );
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(ConfigError);

  const failure = thrown as ConfigError;
  const joined = failure.details.join('\n');

  expect(failure.details.length).toBeGreaterThanOrEqual(3);
  expect(joined).toContain('DISCORD_CLIENT_ID');
  expect(joined).toContain('DISCORD_OWNER_ID');
  expect(joined).toContain('OLLAMA_URL');
  expect(joined).toContain('OLLAMA_TIMEOUT_MS');
});

it('requires DISCORD_TOKEN and DISCORD_CLIENT_ID', () => {
  expect(() => loadConfig(patchEnv({}))).toThrow(ConfigError);
  expect(() => loadConfig(patchEnv({ DISCORD_TOKEN: '', DISCORD_CLIENT_ID: '12345678901234567890' }))).toThrow(
    ConfigError,
  );
});

describe('loopback-only Ollama enforcement', () => {
  it('accepts localhost, IPv4 loopback and IPv6 loopback', () => {
    for (const url of [
      'http://localhost:11434',
      'http://127.0.0.1:11434',
      'http://127.0.0.5:11434',
      'http://[::1]:11434',
      'https://localhost:11434',
    ]) {
      expect(isLoopbackOllamaUrl(url)).toBe(true);
      expect(() =>
        loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', OLLAMA_URL: url })),
      ).not.toThrow();
    }
  });

  it('rejects remote and non-loopback hosts', () => {
    for (const url of [
      'http://example.com:11434',
      'http://10.0.0.5:11434',
      'http://192.168.1.10:11434',
      'http://[::2]:11434',
      'ftp://localhost:11434',
    ]) {
      expect(isLoopbackOllamaUrl(url)).toBe(false);
      expect(() =>
        loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', OLLAMA_URL: url })),
      ).toThrow(ConfigError);
    }
  });
});

describe('absolute database path enforcement', () => {
  it('rejects relative production database paths', () => {
    expect(() =>
      loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', DATABASE_PATH: './data/ayyoo.db' })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', DATABASE_PATH: 'data/ayyoo.db' })),
    ).toThrow(ConfigError);
  });

  it('accepts absolute paths and :memory:', () => {
    expect(
      loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', DATABASE_PATH: 'C:\\AYYOO BOT\\data\\ayyoo.db' })).database.path,
    ).toBe('C:\\AYYOO BOT\\data\\ayyoo.db');
    expect(
      loadConfig(patchEnv({ DISCORD_TOKEN: 'test-token-placeholder', DISCORD_CLIENT_ID: '12345678901234567890', DATABASE_PATH: ':memory:' })).database.path,
    ).toBe(':memory:');
  });
});
