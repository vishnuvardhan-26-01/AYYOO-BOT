import { describe, expect, it } from 'vitest';
import { commandMap, commands } from '../../src/bot/commands/index.js';

interface JsonOption {
  name: string;
  type: number;
  required?: boolean;
  choices?: Array<{ name: string; value: string | number }>;
  options?: JsonOption[];
}

interface JsonCommand {
  name: string;
  description: string;
  default_member_permissions?: string | number;
  options?: JsonOption[];
}

function raw(name: string): JsonCommand {
  const command = commands.find((entry) => entry.data.name === name);
  if (!command) throw new Error(`command /${name} is not registered`);
  return command.data.toJSON() as unknown as JsonCommand;
}

function findOption(options: JsonOption[] | undefined, name: string): JsonOption {
  const option = options?.find((entry) => entry.name === name);
  if (!option) throw new Error(`option ${name} is missing`);
  return option;
}

it('registers all Phase 2A and M8 commands and excludes removed commands', () => {
  const names = commands.map((command) => command.data.name).sort();
  const expected = [
    'brutal-roast',
    'brutal-roast-config',
    'channels',
    'chaos',
    'help',
    'observe',
    'quiet',
    'quote',
    'rate',
    'report',
    'roast',
    'roast-level',
    'setup',
    'status',
    'verdict',
  ].sort();

  expect(names).toEqual(expected);
  expect(commandMap.size).toBe(15);
  expect(commandMap.has('emergency')).toBe(false);
  expect(commandMap.has('preferences')).toBe(false);
  expect(commandMap.has('owner-status')).toBe(false);
});

it('exposes a namespaced map keyed by command name', () => {
  for (const command of commands) {
    expect(commandMap.get(command.data.name)).toBe(command);
  }
});

it('each command has a unique name and a short description', () => {
  const seen = new Set<string>();

  for (const command of commands) {
    const json = raw(command.data.name);

    expect(typeof json.description).toBe('string');
    expect(json.description.length).toBeGreaterThan(0);
    expect(json.description.length).toBeLessThanOrEqual(100);
    expect(seen.has(json.name)).toBe(false);
    seen.add(json.name);
  }
});

it('leaves all guild commands unrestricted at Discord registration so DISCORD_OWNER_ID retains cross-guild visibility', () => {
  for (const command of commands) {
    const json = raw(command.data.name);
    expect(json.default_member_permissions).toBeUndefined();
  }
});

it('observe and quiet provide optional state choices on/off so members can query status', () => {
  for (const name of ['observe', 'quiet']) {
    const state = findOption(raw(name).options, 'state');

    expect(state.required ?? false).toBe(false);
    expect((state.choices ?? []).map((choice) => choice.value).sort()).toEqual(['off', 'on']);
  }
});

it('roast-level provides optional integer level choices 3, 4, 5 only (levels 1 and 2 removed)', () => {
  const level = findOption(raw('roast-level').options, 'level');

  expect(level.required ?? false).toBe(false);
  expect((level.choices ?? []).map((choice) => choice.value).sort()).toEqual([3, 4, 5]);
});

it('channels carries view, add, remove, and clear subcommands', () => {
  const subcommands = raw('channels').options ?? [];
  expect(subcommands.map((option) => option.name).sort()).toEqual(['add', 'clear', 'remove', 'view']);
});

it('brutal-roast-config exposes optional action choices enable/disable/status and verdict requires situation', () => {
  const action = findOption(raw('brutal-roast-config').options, 'action');
  expect(action.required ?? false).toBe(false);
  expect((action.choices ?? []).map((choice) => choice.value).sort()).toEqual(['disable', 'enable', 'status']);

  const situation = findOption(raw('verdict').options, 'situation');
  expect(situation.required).toBe(true);
});

it('every command is guild-scoped (no DM-only or user-install commands)', () => {
  for (const command of commands) {
    const json = command.data.toJSON() as unknown as {
      contexts?: number[];
      integration_types?: number[];
    };

    expect(json.contexts).toBeUndefined();
    expect(json.integration_types).toBeUndefined();
  }
});
