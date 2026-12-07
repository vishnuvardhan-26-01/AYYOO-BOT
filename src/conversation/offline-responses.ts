import type { TargetReplyLanguage } from './language-detector.js';

const OFFLINE_ENGLISH: readonly string[] = [
  'Local brain is offline right now — give me a minute to boot my thoughts back up.',
  'My local model took a power nap. Try pinging me again in a bit.',
  'Running on zero braincells right now while Ollama is down — rain check on that roast.',
];

const OFFLINE_TENGLISH: readonly string[] = [
  'Local brain offline poyindi ra mowa — konchem aagi malli ping chey.',
  'Ollama server padukundi ipudu, koncham tarvata raa roast cheddam.',
  'Braincells recharge lo unnai ipudu (local model offline) — konchem wait chey mowa.',
];

const BUSY_ENGLISH: readonly string[] = [
  'Too many requests in queue right now — give me a few seconds and ping again.',
  'Chat queue is packed at the moment, wait a couple seconds before the next one.',
];

const BUSY_TENGLISH: readonly string[] = [
  'Okate sari andaru ping chestunnaru ra — two seconds aagi malli kottu.',
  'Queue full ga undi ipudu, konchem aagi try chey mowa.',
];

/**
 * Fixed application-generated offline fallback catalog for direct mentions and explicit commands
 * when local Ollama is genuinely unavailable (never used for autonomous posts or queue saturation).
 */
export function getDeterministicOfflineResponse(language: TargetReplyLanguage, seed = 0): string {
  const pool = language === 'english' ? OFFLINE_ENGLISH : OFFLINE_TENGLISH;
  const idx = Math.abs(Math.trunc(seed)) % pool.length;
  return pool[idx] ?? OFFLINE_ENGLISH[0]!;
}

/**
 * Distinct deterministic busy notice when the Ollama priority queue is saturated,
 * ensuring queue saturation is never misreported as Ollama offline.
 */
export function getQueueSaturatedResponse(language: TargetReplyLanguage, seed = 0): string {
  const pool = language === 'english' ? BUSY_ENGLISH : BUSY_TENGLISH;
  const idx = Math.abs(Math.trunc(seed)) % pool.length;
  return pool[idx] ?? BUSY_ENGLISH[0]!;
}
