import type { OllamaClient } from '../ai/ollama.js';
import type { RoastLevel } from '../config/defaults.js';
import { assessMessages } from '../safety/topic-filter.js';
import type { SafetyCategory } from '../safety/topic-filter.js';
import type { EmergencyStopService } from '../services/emergency-stop.js';
import type { EntertainmentCommandMode } from './command-profiles.js';
import type { LanguageAnalysis } from './language-detector.js';
import { getDeterministicOfflineResponse, getQueueSaturatedResponse } from './offline-responses.js';
import { buildGenerationPrompt } from './prompt-builder.js';
import { validateModelResponse } from './response-validator.js';
import type { ResponseRejectionReason } from './response-validator.js';
import type { RetrievedConversationContext } from './types.js';

export interface ResponseGeneratorDeps {
  readonly ollama: OllamaClient;
  readonly emergencyStop: EmergencyStopService;
  readonly ownerId?: string;
  readonly forbiddenSecrets?: readonly string[];
}

export interface GenerateResponseInput {
  readonly context: RetrievedConversationContext;
  readonly roastLevel: RoastLevel;
  readonly priority: 'interactive' | 'autonomous';
  readonly isManifestValid: (manifestId: string) => boolean;
  readonly commandMode?: EntertainmentCommandMode;
  readonly allowOfflineFallback?: boolean;
  readonly recentBotOutputs?: readonly string[];
  readonly maxOutputChars?: number;
  readonly extraTaskDirective?: string;
  readonly signal?: AbortSignal;
  readonly fallbackSeed?: number;
}

export type GenerateResponseResult =
  | {
      readonly ok: true;
      readonly outcome: 'generated';
      readonly text: string;
      readonly language: LanguageAnalysis;
      readonly latencyMs: number;
      readonly queueWaitMs: number;
    }
  | {
      readonly ok: true;
      readonly outcome: 'offline_fallback' | 'queue_saturated';
      readonly text: string;
      readonly language: LanguageAnalysis;
    }
  | {
      readonly ok: false;
      readonly outcome:
        | 'suppressed_emergency_stop'
        | 'stale_context'
        | 'safety_blocked'
        | 'validation_rejected'
        | 'ollama_unavailable'
        | 'queue_saturated'
        | 'aborted';
      readonly reason?: string;
      readonly validationReason?: ResponseRejectionReason;
      readonly safetyCategory?: SafetyCategory;
    };

/**
 * Single-turn M4 model-generation adapter connecting M3 untrusted contexts, M2 Ollama priority queue,
 * Emergency Stop gating, deterministic safety, prompt hardening, offline fallbacks, and validation.
 */
export class ConversationResponseGenerator {
  public constructor(private readonly deps: ResponseGeneratorDeps) {}

  public async generate(input: GenerateResponseInput): Promise<GenerateResponseResult> {
    if (this.deps.emergencyStop.isActive()) {
      return { ok: false, outcome: 'suppressed_emergency_stop' };
    }

    const manifestId = input.context.manifest.id;
    if (!input.isManifestValid(manifestId)) {
      return { ok: false, outcome: 'stale_context' };
    }

    // Defense-in-depth safety check even if caller obtained context externally.
    const safetyTexts = input.context.messages.flatMap((m) =>
      m.replyTo ? [m.content, m.replyTo.snippet] : [m.content],
    );
    const contextSafety = assessMessages(safetyTexts);
    if (!contextSafety.allowed) {
      return {
        ok: false,
        outcome: 'safety_blocked',
        safetyCategory: contextSafety.category,
        reason: `input safety gate: ${contextSafety.category}`,
      };
    }

    const built = buildGenerationPrompt({
      messages: input.context.messages,
      memorySnippets: input.context.memorySnippets,
      contextMode: input.context.mode,
      roastLevel: input.roastLevel,
      ...(input.commandMode ? { commandMode: input.commandMode } : {}),
      ...(input.context.manifest.triggerMessageId
        ? { triggerMessageId: input.context.manifest.triggerMessageId }
        : {}),
      ...(input.extraTaskDirective ? { extraTaskDirective: input.extraTaskDirective } : {}),
      ...(this.deps.ownerId ? { ownerIdToRedact: this.deps.ownerId } : {}),
      ...(this.deps.forbiddenSecrets ? { additionalSecretsToRedact: this.deps.forbiddenSecrets } : {}),
    });

    const chatResult = await this.deps.ollama.chat(built.request, {
      priority: input.priority,
      ...(input.signal ? { signal: input.signal } : {}),
      isStale: () => this.deps.emergencyStop.isActive() || !input.isManifestValid(manifestId),
    });

    if (this.deps.emergencyStop.isActive()) {
      return { ok: false, outcome: 'suppressed_emergency_stop' };
    }

    if (!input.isManifestValid(manifestId)) {
      return { ok: false, outcome: 'stale_context' };
    }

    const validationOptions = {
      ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
      ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
      ...(input.recentBotOutputs ? { recentBotOutputs: input.recentBotOutputs } : {}),
      ...(input.maxOutputChars !== undefined ? { maxChars: input.maxOutputChars } : {}),
      ...(input.commandMode === 'rate' ? { requireNumericRating: true } : {}),
      ...(chatResult.ok && chatResult.doneReason !== undefined ? { doneReason: chatResult.doneReason } : {}),
    };

    if (chatResult.ok) {
      const validated = validateModelResponse(chatResult.content, validationOptions);
      if (!validated.ok) {
        return {
          ok: false,
          outcome: 'validation_rejected',
          validationReason: validated.reason,
          reason: validated.detail,
          ...(validated.safetyCategory ? { safetyCategory: validated.safetyCategory } : {}),
        };
      }

      return {
        ok: true,
        outcome: 'generated',
        text: validated.text,
        language: built.language,
        latencyMs: chatResult.latencyMs,
        queueWaitMs: chatResult.queueWaitMs,
      };
    }

    if (chatResult.outcome === 'aborted') {
      if (this.deps.emergencyStop.isActive() || chatResult.reason === 'emergency_stop') {
        return { ok: false, outcome: 'suppressed_emergency_stop', reason: chatResult.error };
      }
      return { ok: false, outcome: 'aborted', reason: chatResult.error };
    }

    if (chatResult.outcome === 'stale') {
      return { ok: false, outcome: 'stale_context', reason: chatResult.error };
    }

    const canEmitFallback = input.priority === 'interactive' && input.allowOfflineFallback !== false;

    if (chatResult.outcome === 'queue_saturated') {
      if (!canEmitFallback) {
        return { ok: false, outcome: 'queue_saturated', reason: chatResult.reason };
      }
      const busyText = getQueueSaturatedResponse(built.language.replyTarget, input.fallbackSeed);
      const checked = validateModelResponse(busyText, {
        ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
        ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
      });
      if (!checked.ok || this.deps.emergencyStop.isActive()) {
        return { ok: false, outcome: 'queue_saturated', reason: 'fallback suppressed by final gate' };
      }
      return {
        ok: true,
        outcome: 'queue_saturated',
        text: checked.text,
        language: built.language,
      };
    }

    // Genuine ollama_unavailable
    if (!canEmitFallback) {
      return { ok: false, outcome: 'ollama_unavailable', reason: chatResult.reason };
    }

    const offlineText = getDeterministicOfflineResponse(built.language.replyTarget, input.fallbackSeed);
    const checked = validateModelResponse(offlineText, {
      ...(this.deps.ownerId ? { ownerId: this.deps.ownerId } : {}),
      ...(this.deps.forbiddenSecrets ? { forbiddenSecrets: this.deps.forbiddenSecrets } : {}),
    });
    if (!checked.ok || this.deps.emergencyStop.isActive()) {
      return { ok: false, outcome: 'ollama_unavailable', reason: 'offline fallback suppressed by final gate' };
    }

    return {
      ok: true,
      outcome: 'offline_fallback',
      text: checked.text,
      language: built.language,
    };
  }
}
