import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaClient } from '../../src/ai/ollama.js';
import { ContextManager } from '../../src/conversation/context-manager.js';
import { ConversationResponseGenerator } from '../../src/conversation/response-generator.js';
import { USER_COOLDOWN_DEFAULTS } from '../../src/conversation/types.js';
import { ActivityStatsStore } from '../../src/memory/activity-stats.js';
import { AuditLog } from '../../src/memory/audit-log.js';
import { BotStateStore } from '../../src/memory/bot-state.js';
import { ChannelAllowlistStore } from '../../src/memory/channel-allowlist.js';
import { CooldownStore } from '../../src/memory/cooldowns.js';
import { openDatabase } from '../../src/memory/database.js';
import { GuildSettingsStore } from '../../src/memory/guild-settings.js';
import { MemberPrivacyStore } from '../../src/memory/member-privacy.js';
import {
  RequestLifecycleManager,
  isTerminalLifecycleState,
  toLifecycleTerminalState,
} from '../../src/orchestration/request-lifecycle.js';
import {
  CONVERSATION_RESPONSE_SOURCES,
  CONVERSATION_TERMINAL_OUTCOMES,
  ORCHESTRATION_COOLDOWN_DEFAULTS,
  isDeliverableOutcome,
  resolveCooldownConfig,
} from '../../src/orchestration/types.js';
import type {
  AutonomousConversationRequest,
  CommandConversationRequest,
  ConversationDependencies,
  ConversationOutcome,
  ConversationRequest,
  IsolatedTurnInput,
  MentionConversationRequest,
} from '../../src/orchestration/types.js';
import { EmergencyStopService } from '../../src/services/emergency-stop.js';
import { createSilentLogger } from '../../src/utils/logger.js';

describe('Phase 2B M5-A: Orchestration Contracts & Cooldown Configuration', () => {
  const closables: Array<{ close: () => void }> = [];

  afterEach(() => {
    while (closables.length > 0) {
      closables.pop()?.close();
    }
  });

  it('preserves M3 RAM defaults, leaves channel durations uninvented, and rejects sub-millisecond fractional truncation to zero', () => {
    expect(ORCHESTRATION_COOLDOWN_DEFAULTS.mentionUserMs).toBe(USER_COOLDOWN_DEFAULTS.mentionUserMs);
    expect(ORCHESTRATION_COOLDOWN_DEFAULTS.cmdUserMs).toBe(USER_COOLDOWN_DEFAULTS.cmdUserMs);

    const defaults = resolveCooldownConfig();
    expect(defaults).toEqual({
      mentionUserMs: 3_000,
      cmdUserMs: 20_000,
      channelCooldownsMs: {
        mentionChannelMs: null,
        cmdChannelMs: null,
        safetyChannelMs: null,
        autoChannelMs: null,
        autoCheckMs: null,
      },
    });

    const configured = resolveCooldownConfig({
      mentionUserMs: 5_000,
      cmdUserMs: 15_000,
      channelCooldownsMs: {
        mentionChannelMs: 3_000,
        safetyChannelMs: 60_000,
        autoChannelMs: 0,
      },
    });
    expect(configured).toEqual({
      mentionUserMs: 5_000,
      cmdUserMs: 15_000,
      channelCooldownsMs: {
        mentionChannelMs: 3_000,
        cmdChannelMs: null,
        safetyChannelMs: 60_000,
        autoChannelMs: null,
        autoCheckMs: null,
      },
    });

    // Reject zero, negative, non-finite, and fractional values truncating to 0ms.
    expect(() => resolveCooldownConfig({ mentionUserMs: 0 })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ mentionUserMs: 0.5 })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ cmdUserMs: 0.9 })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ cmdUserMs: -100 })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ mentionUserMs: Number.NaN })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ mentionUserMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ channelCooldownsMs: { safetyChannelMs: -1 } })).toThrow(RangeError);
    expect(() => resolveCooldownConfig({ channelCooldownsMs: { mentionChannelMs: 0.5 } })).toThrow(RangeError);
  });

  it('enforces Decision 6 and Decision 8 outcome/response union contracts across all sources', () => {
    for (const source of CONVERSATION_RESPONSE_SOURCES) {
      const deliverable: ConversationOutcome = {
        outcome: 'completed',
        response: {
          text: 'Validated output text',
          source,
          language: 'tenglish',
        },
        requestId: 'req-1',
        coalesced: false,
      };
      expect(isDeliverableOutcome(deliverable)).toBe(true);
    }

    const nonCompletedKinds = CONVERSATION_TERMINAL_OUTCOMES.filter((k) => k !== 'completed');
    for (const kind of nonCompletedKinds) {
      const outcome: ConversationOutcome = {
        outcome: kind,
        response: null,
        requestId: 'req-2',
        coalesced: false,
        reason: `reason_${kind}`,
      };
      expect(isDeliverableOutcome(outcome)).toBe(false);
    }
  });

  it('aligns ConversationDependencies (without direct OllamaClient) and discriminated ConversationRequest invariants', () => {
    const db = openDatabase({ path: ':memory:' });
    closables.push(db);

    const guildSettings = new GuildSettingsStore(db);
    const channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    const memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    const cooldowns = new CooldownStore(db, guildSettings);
    const activityStats = new ActivityStatsStore(db, guildSettings);
    const emergencyStop = new EmergencyStopService(new BotStateStore(db), new AuditLog(db));
    const ollama = new OllamaClient({ url: 'http://127.0.0.1:11434', model: 'qwen3:4b', timeoutMs: 10_000 });

    const contextManager = new ContextManager({
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      emergencyStop,
    });
    const responseGenerator = new ConversationResponseGenerator({ ollama, emergencyStop });

    const deps: ConversationDependencies = {
      contextManager,
      responseGenerator,
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      cooldowns,
      activityStats,
      emergencyStop,
      logger: createSilentLogger(),
    };

    const invalidDeps: ConversationDependencies = {
      ...deps,
      // @ts-expect-error ConversationResponseGenerator must remain the sole M5-facing generation dependency.
      ollama,
    };
    void invalidDeps;

    const isolatedTurn: IsolatedTurnInput = {
      displayName: 'Ravi',
      content: 'pinging AYYOO privately',
      safeNonOptedOutReply: {
        messageId: '9001',
        authorId: '111222333444555666',
        authorLabel: 'Teja',
        snippet: 'earlier safe reply',
      },
    };

    const mentionReq: MentionConversationRequest = {
      requestId: 'req-mention-1',
      eventId: 'evt-9002',
      guildId: '777888999000111222',
      channelId: '333444555666777888',
      requestType: 'mention',
      triggerUserId: '222333444555666777',
      triggerMessageId: '9002',
      priority: 'interactive',
      createdAtMs: 1_700_000_000_000,
      isolatedTurn,
    };

    const autoReq: AutonomousConversationRequest = {
      requestId: 'req-auto-1',
      eventId: 'evt-9003',
      guildId: '777888999000111222',
      channelId: '333444555666777888',
      requestType: 'autonomous',
      triggerUserId: '111222333444555666',
      priority: 'autonomous',
      createdAtMs: 1_700_000_000_100,
    };

    const cmdReq: CommandConversationRequest = {
      requestId: 'req-cmd-1',
      eventId: 'evt-9004',
      guildId: '777888999000111222',
      channelId: '333444555666777888',
      requestType: 'command',
      triggerUserId: '111222333444555666',
      priority: 'interactive',
      createdAtMs: 1_700_000_000_200,
    };

    const validRequests: ConversationRequest[] = [mentionReq, autoReq, cmdReq];
    expect(validRequests).toHaveLength(3);
    expect(deps.responseGenerator).toBe(responseGenerator);
    expect(mentionReq.isolatedTurn?.safeNonOptedOutReply?.authorLabel).toBe('Teja');

    // Compile-time invariants verifying invalid requestType / priority / isolatedTurn combinations are rejected:
    // @ts-expect-error autonomous requests require autonomous priority.
    const badAutoPriority: ConversationRequest = {
      requestId: 'bad-1',
      eventId: 'e1',
      guildId: 'g1',
      channelId: 'c1',
      requestType: 'autonomous',
      triggerUserId: 'u1',
      priority: 'interactive',
      createdAtMs: 1,
    };
    // @ts-expect-error autonomous requests cannot contain isolatedTurn.
    const badAutoIsolated: ConversationRequest = {
      requestId: 'bad-2',
      eventId: 'e2',
      guildId: 'g1',
      channelId: 'c1',
      requestType: 'autonomous',
      triggerUserId: 'u1',
      priority: 'autonomous',
      createdAtMs: 1,
      isolatedTurn,
    };
    // @ts-expect-error command requests cannot contain isolatedTurn.
    const badCmdIsolated: ConversationRequest = {
      requestId: 'bad-3',
      eventId: 'e3',
      guildId: 'g1',
      channelId: 'c1',
      requestType: 'command',
      triggerUserId: 'u1',
      priority: 'interactive',
      createdAtMs: 1,
      isolatedTurn,
    };
    // @ts-expect-error direct mentions require interactive priority.
    const badMentionPriority: ConversationRequest = {
      requestId: 'bad-4',
      eventId: 'e4',
      guildId: 'g1',
      channelId: 'c1',
      requestType: 'mention',
      triggerUserId: 'u1',
      priority: 'autonomous',
      createdAtMs: 1,
    };
    void [badAutoPriority, badAutoIsolated, badCmdIsolated, badMentionPriority];
  });
});

describe('Phase 2B M5-A: RequestLifecycleManager', () => {
  it('enforces valid full and short-circuit monotonic active progressions up to COMPLETED', () => {
    let clock = 1_000;
    const manager = new RequestLifecycleManager({ now: () => clock });

    const initial = manager.begin({
      requestId: 'req-1',
      eventId: 'evt-1',
      guildId: 'g-1',
      channelId: 'c-1',
      requestType: 'mention',
      priority: 'interactive',
    });
    expect(initial.state).toBe('RECEIVED');
    expect(initial.terminal).toBe(false);
    expect(manager.activeCount()).toBe(1);

    clock = 1_010;
    expect(manager.transition('req-1', 'VALIDATING')).toEqual({
      ok: true,
      requestId: 'req-1',
      previousState: 'RECEIVED',
      state: 'VALIDATING',
    });

    clock = 1_020;
    expect(manager.transition('req-1', 'POLICY_CHECKING').ok).toBe(true);
    clock = 1_030;
    expect(manager.transition('req-1', 'CONTEXT_READY').ok).toBe(true);
    clock = 1_040;
    expect(manager.transition('req-1', 'GENERATING').ok).toBe(true);
    clock = 1_100;
    expect(manager.transition('req-1', 'VALIDATING_RESPONSE').ok).toBe(true);
    clock = 1_120;
    expect(manager.finish('req-1', 'completed', { reason: 'generated' })).toEqual({
      ok: true,
      requestId: 'req-1',
      previousState: 'VALIDATING_RESPONSE',
      state: 'COMPLETED',
    });

    const snap = manager.get('req-1');
    expect(snap?.terminal).toBe(true);
    expect(snap?.completedAtMs).toBe(1_120);
    expect(snap?.history.map((h) => h.state)).toEqual([
      'RECEIVED',
      'VALIDATING',
      'POLICY_CHECKING',
      'CONTEXT_READY',
      'GENERATING',
      'VALIDATING_RESPONSE',
      'COMPLETED',
    ]);
    expect(manager.activeCount()).toBe(0);

    // Valid short-circuit progression: RECEIVED -> VALIDATING -> CONTEXT_READY -> GENERATING -> COMPLETED
    manager.begin({
      requestId: 'req-short',
      eventId: 'evt-short',
      guildId: 'g-1',
      channelId: 'c-1',
      requestType: 'mention',
      priority: 'interactive',
    });
    expect(manager.transition('req-short', 'VALIDATING').ok).toBe(true);
    expect(manager.transition('req-short', 'CONTEXT_READY').ok).toBe(true);
    expect(manager.transition('req-short', 'GENERATING').ok).toBe(true);
    expect(manager.finish('req-short', 'COMPLETED')).toEqual({
      ok: true,
      requestId: 'req-short',
      previousState: 'GENERATING',
      state: 'COMPLETED',
    });
    expect(manager.get('req-short')?.history.map((h) => h.state)).toEqual([
      'RECEIVED',
      'VALIDATING',
      'CONTEXT_READY',
      'GENERATING',
      'COMPLETED',
    ]);
  });

  it('rejects duplicate requestId, backward transitions, skips, premature COMPLETED, and post-terminal changes', () => {
    const manager = new RequestLifecycleManager({ now: () => 5_000 });

    expect(() =>
      manager.begin({
        requestId: ' ',
        eventId: 'evt',
        guildId: 'g',
        channelId: 'c',
        requestType: 'mention',
        priority: 'interactive',
      }),
    ).toThrow(RangeError);

    manager.begin({
      requestId: 'req-dup',
      eventId: 'evt-dup',
      guildId: 'g-1',
      channelId: 'c-1',
      requestType: 'mention',
      priority: 'interactive',
    });
    expect(() =>
      manager.begin({
        requestId: 'req-dup',
        eventId: 'evt-dup-2',
        guildId: 'g-1',
        channelId: 'c-1',
        requestType: 'mention',
        priority: 'interactive',
      }),
    ).toThrow(RangeError);

    expect(manager.transition('req-dup', 'GENERATING')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'RECEIVED',
    });
    expect(manager.finish('req-dup', 'COMPLETED')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'RECEIVED',
    });

    expect(manager.transition('req-dup', 'VALIDATING').ok).toBe(true);
    expect(manager.finish('req-dup', 'COMPLETED')).toMatchObject({ ok: false, reason: 'invalid_transition' });

    expect(manager.transition('req-dup', 'POLICY_CHECKING').ok).toBe(true);
    expect(manager.transition('req-dup', 'VALIDATING')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'POLICY_CHECKING',
    });
    expect(manager.finish('req-dup', 'COMPLETED')).toMatchObject({ ok: false, reason: 'invalid_transition' });

    expect(manager.transition('req-dup', 'CONTEXT_READY').ok).toBe(true);
    expect(manager.transition('req-dup', 'POLICY_CHECKING')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'CONTEXT_READY',
    });

    expect(manager.transition('req-dup', 'GENERATING').ok).toBe(true);
    expect(manager.transition('req-dup', 'CONTEXT_READY')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'GENERATING',
    });

    expect(manager.transition('req-dup', 'VALIDATING_RESPONSE').ok).toBe(true);
    expect(manager.transition('req-dup', 'GENERATING')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'invalid_transition',
      currentState: 'VALIDATING_RESPONSE',
    });

    expect(manager.finish('req-dup', 'REJECTED', { reason: 'safety' })).toEqual({
      ok: true,
      requestId: 'req-dup',
      previousState: 'VALIDATING_RESPONSE',
      state: 'REJECTED',
    });

    expect(manager.registerCleanup('req-dup', () => undefined)).toBe(false);
    expect(manager.transition('req-dup', 'CONTEXT_READY')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'already_terminal',
      currentState: 'REJECTED',
    });
    expect(manager.finish('req-dup', 'CANCELLED')).toEqual({
      ok: false,
      requestId: 'req-dup',
      reason: 'already_terminal',
      currentState: 'REJECTED',
    });

    expect(manager.transition('missing', 'VALIDATING')).toEqual({
      ok: false,
      requestId: 'missing',
      reason: 'not_found',
    });
  });

  it('isolates async and sync cleanup errors in LIFO order, handles concurrent/sequential release, and enforces retainRecord + forget', async () => {
    const manager = new RequestLifecycleManager({ now: () => 10_000 });
    manager.begin({
      requestId: 'req-clean',
      eventId: 'evt-clean',
      guildId: 'g-1',
      channelId: 'c-1',
      requestType: 'mention',
      priority: 'interactive',
    });

    const callOrder: string[] = [];
    const contextRelease = vi.fn(() => {
      callOrder.push('context.release');
    });
    const asyncRejectCleanup = vi.fn(async () => {
      callOrder.push('asyncReject.start');
      await Promise.resolve();
      callOrder.push('asyncReject.throw');
      throw new Error('async cleanup rejection');
    });
    const syncThrowCleanup = vi.fn(() => {
      callOrder.push('syncThrow');
      throw new Error('sync cleanup throw');
    });

    expect(manager.registerCleanup('req-clean', contextRelease)).toBe(true);
    expect(manager.registerCleanup('req-clean', asyncRejectCleanup)).toBe(true);
    expect(manager.registerCleanup('req-clean', syncThrowCleanup)).toBe(true);

    // forget() cannot delete an active record.
    expect(manager.forget('req-clean')).toBe(false);

    manager.finish('req-clean', 'cancelled', { reason: 'caller_cancelled' });
    expect(manager.listActiveRequestIds()).toEqual([]);
    // Cannot register additional cleanups once terminal.
    expect(manager.registerCleanup('req-clean', () => undefined)).toBe(false);

    const [resA, resB] = await Promise.all([
      manager.release('req-clean', { retainRecord: true }),
      manager.release('req-clean', { retainRecord: true }),
    ]);

    expect(resA.ran).toBe(true);
    expect(resA.callbackCount).toBe(3);
    expect(resA.errors).toHaveLength(2);
    expect(resB).toEqual(resA);
    expect(callOrder).toEqual(['syncThrow', 'asyncReject.start', 'asyncReject.throw', 'context.release']);
    expect(contextRelease).toHaveBeenCalledTimes(1);

    // Record retained cleanly when retainRecord: true, and refuses late cleanup registration.
    expect(manager.size()).toBe(1);
    expect(manager.get('req-clean')?.state).toBe('CANCELLED');
    expect(manager.registerCleanup('req-clean', () => undefined)).toBe(false);

    // forget() removes retained terminal record; subsequent release() reports ran: false cleanly.
    expect(manager.forget('req-clean')).toBe(true);
    expect(manager.forget('req-clean')).toBe(false);
    expect(manager.size()).toBe(0);
    expect(await manager.release('req-clean')).toEqual({ ran: false, callbackCount: 0, errors: [] });
  });

  it('finalizes active record to FAILED when released prematurely so no active/retained inconsistency occurs', async () => {
    let clock = 20_000;
    const manager = new RequestLifecycleManager({ now: () => clock });
    manager.begin({
      requestId: 'req-premature',
      eventId: 'evt-p1',
      guildId: 'g-1',
      channelId: 'c-1',
      requestType: 'mention',
      priority: 'interactive',
    });
    manager.transition('req-premature', 'VALIDATING');

    const cleanupSpy = vi.fn();
    expect(manager.registerCleanup('req-premature', cleanupSpy)).toBe(true);

    clock = 20_500;
    const retainedRes = await manager.release('req-premature', { retainRecord: true });
    expect(retainedRes).toEqual({ ran: true, callbackCount: 1, errors: [] });
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    const retainedSnap = manager.get('req-premature');
    expect(retainedSnap?.state).toBe('FAILED');
    expect(retainedSnap?.terminal).toBe(true);
    expect(retainedSnap?.terminalReason).toBe('released_before_finish');
    expect(retainedSnap?.completedAtMs).toBe(20_500);
    expect(manager.activeCount()).toBe(0);
    expect(manager.registerCleanup('req-premature', () => undefined)).toBe(false);
    expect(manager.finish('req-premature', 'COMPLETED')).toMatchObject({
      ok: false,
      reason: 'already_terminal',
      currentState: 'FAILED',
    });

    // Releasing without retainRecord clears it without re-running cleanup hooks.
    const evictedRes = await manager.release('req-premature');
    expect(evictedRes).toEqual({ ran: true, callbackCount: 1, errors: [] });
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(manager.size()).toBe(0);
    expect(await manager.release('req-premature')).toEqual({ ran: false, callbackCount: 0, errors: [] });
  });

  it('maps every ConversationOutcomeKind to its corresponding terminal lifecycle state', () => {
    for (const kind of CONVERSATION_TERMINAL_OUTCOMES) {
      const terminal = toLifecycleTerminalState(kind);
      expect(isTerminalLifecycleState(terminal)).toBe(true);
    }
  });
});
