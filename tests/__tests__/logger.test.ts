import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/utils/logger.js';

function capture(): { output: () => string; destination: { write(message: string): void } } {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: unknown, _encoding: unknown, callback: () => void) {
      chunks.push(String(chunk));
      callback();
    },
  });

  return { output: () => chunks.join(''), destination };
}

describe('logger redaction', () => {
  it('redacts a bare token field', () => {
    const { output, destination } = capture();
    const logger = createLogger('info', { destination });

    logger.info({ token: 'super-secret-token' }, 'login attempt');

    expect(output()).not.toContain('super-secret-token');
    expect(output()).toContain('[redacted]');
  });

  it('redacts discord tokens nested under config and discord', () => {
    const { output, destination } = capture();
    const logger = createLogger('info', { destination });

    logger.info(
      { config: { discord: { token: 'nested-secret' } }, discord: { token: 'short-secret' } },
      'boot',
    );

    const written = output();
    expect(written).not.toContain('nested-secret');
    expect(written).not.toContain('short-secret');
  });

  it('redacts authorization headers and DISCORD_TOKEN keys', () => {
    const { output, destination } = capture();
    const logger = createLogger('info', { destination });

    logger.error(
      {
        headers: { authorization: 'Bearer abc123' },
        authorization: 'Bearer def456',
        DISCORD_TOKEN: 'env-secret-value',
      },
      'request failed',
    );

    const written = output();
    expect(written).not.toContain('Bearer abc123');
    expect(written).not.toContain('Bearer def456');
    expect(written).not.toContain('env-secret-value');
  });

  it('still writes the non-secret parts of the log record', () => {
    const { output, destination } = capture();
    const logger = createLogger('info', { destination });

    logger.info({ guildId: '12345678901234567890', command: '/setup' }, 'command ran');

    const written = output();
    expect(written).toContain('12345678901234567890');
    expect(written).toContain('/setup');
    expect(written).toContain('command ran');
  });
});
