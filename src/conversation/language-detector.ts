export type DetectedConversationLanguage =
  | 'english'
  | 'tenglish'
  | 'telugu_script'
  | 'mixed';

export type TargetReplyLanguage = 'english' | 'tenglish' | 'telugu_script_or_tenglish';

export interface LanguageAnalysis {
  readonly detected: DetectedConversationLanguage;
  readonly replyTarget: TargetReplyLanguage;
  readonly allowCodeSwitching: boolean;
  readonly teluguScriptChars: number;
  readonly tenglishScore: number;
  readonly englishWordCount: number;
}

export type ScriptQualityFailureReason =
  | 'replacement_char'
  | 'foreign_script_bleed'
  | 'corrupted_telugu_script';

export type OutputLanguageQualityResult =
  | { readonly ok: true; readonly script: 'latin' | 'telugu' | 'mixed' }
  | { readonly ok: false; readonly reason: ScriptQualityFailureReason };

const TELUGU_SCRIPT_CHAR = /[\u0C00-\u0C7F]/g;

// Disallowed foreign scripts that indicate 4B token corruption/language hallucination (Cyrillic, Arabic,
// Devanagari/Tamil/Kannada/Malayalam/other Indic blocks, CJK, Hangul, Hiragana/Katakana).
const FOREIGN_SCRIPT_BLEED =
  /[\u0400-\u04FF\u0600-\u06FF\u0900-\u0BFF\u0C80-\u0DFF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;

// Strip invisible zero-width, bidi-override, and non-whitespace ASCII control characters before script validation.
const INVISIBLE_FORMAT_AND_CONTROL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

// Detect malformed Telugu combining clusters (consecutive marks, doubled virama, or orphaned leading marks).
const CONSECUTIVE_TELUGU_MARKS = /[\u0C3E-\u0C4D\u0C55\u0C56]{3,}/;
const REPEATED_TELUGU_VIRAMA = /\u0C4D{2,}/;
const ORPHAN_LEADING_TELUGU_MARK = /(?:^|[\s.,!?'"()[\]])[\u0C01-\u0C03\u0C3E-\u0C4D\u0C55-\u0C56\u0C62-\u0C63]/;

// Strong Telugu-in-Latin stems/words unlikely to collide with standard English prose.
const STRONG_TENGLISH_WORDS = new Set([
  'ayyo',
  'ayyoo',
  'mowa',
  'mava',
  'mama',
  'orey',
  'arey',
  'bhayya',
  'anna',
  'tammudu',
  'akka',
  'enti',
  'enduku',
  'endira',
  'emiti',
  'emito',
  'ela',
  'kadha',
  'kada',
  'nenu',
  'nuvvu',
  'meeru',
  'manam',
  'vaadu',
  'veedu',
  'cheppu',
  'cheppav',
  'cheppadu',
  'chesthunnav',
  'chestunnav',
  'chestundi',
  'chesav',
  'chesadu',
  'chesaru',
  'odipoya',
  'odipoyav',
  'gelustam',
  'gelichav',
  'pothundi',
  'poyindi',
  'poyav',
  'ledhu',
  'ledu',
  'kadu',
  'kadhu',
  'bagundi',
  'baagundi',
  'chala',
  'chaala',
  'pichha',
  'picha',
  'matrame',
  'kavali',
  'vellipoyav',
  'vachava',
  'vachadu',
  'avuna',
  'avunu',
  'aunu',
  'abba',
  'gurinchi',
  'kosam',
  'idhi',
  'adi',
  'ekkada',
  'eppudu',
  'evaru',
  'anduke',
  'aithe',
  'ayithe',
  'ante',
  'anta',
  'overaction',
  'vintunte',
  'chudaledhu',
  'aadutunnav',
  'raaledu',
  'raaledhu',
  'unnav',
  'undi',
  'undhi',
  'unna',
  'meeda',
  'ippudu',
  'ipudu',
  'avthundi',
  'ayindi',
  'ra',
  'raa',
  'rey',
]);

// Light Tenglish particles (only counted alongside stronger Tenglish hits or multiple occurrences).
const LIGHT_TENGLISH_PARTICLES = new Set(['le', 'ley', 'em', 'lo', 'ki', 'ni', 'ga', 'gaa', 'naa']);

const DISCORD_TAG_STRIP = /<[@#][!&]?\d+>/g;

/**
 * Deterministically analyzes conversation language/code-switching from recent messages.
 * Weights newer messages higher so AYYOO adapts naturally when chat switches registers.
 */
export function detectConversationLanguage(messages: readonly string[]): LanguageAnalysis {
  let teluguScriptChars = 0;
  let weightedTenglishScore = 0;
  let weightedEnglishWords = 0;
  let recentTeluguScriptChars = 0;
  let recentTenglishScore = 0;
  let recentEnglishWords = 0;

  const startIdx = Math.max(0, messages.length - 8);
  const windowSlice = messages.slice(startIdx);
  const recentStart = Math.max(0, windowSlice.length - 2);

  for (let i = 0; i < windowSlice.length; i += 1) {
    const raw = windowSlice[i] ?? '';
    const isRecent = i >= recentStart;
    const recencyWeight = isRecent ? 2 : 1;
    const stripped = raw.replace(DISCORD_TAG_STRIP, ' ').toLowerCase();

    const teMatches = stripped.match(TELUGU_SCRIPT_CHAR);
    const teCount = teMatches?.length ?? 0;
    if (teCount > 0) {
      teluguScriptChars += teCount * recencyWeight;
      if (isRecent) recentTeluguScriptChars += teCount;
    }

    const tokens = stripped.match(/[a-z']+/g) ?? [];
    let msgStrongHits = 0;
    let msgLightHits = 0;
    let msgEnglish = 0;

    for (const token of tokens) {
      if (STRONG_TENGLISH_WORDS.has(token)) {
        msgStrongHits += 1;
      } else if (LIGHT_TENGLISH_PARTICLES.has(token)) {
        msgLightHits += 1;
      } else if (token.length >= 2) {
        msgEnglish += 1;
      }
    }

    const msgTenglishScore = msgStrongHits * 2 + (msgStrongHits > 0 || msgLightHits >= 2 ? msgLightHits : 0);
    weightedTenglishScore += msgTenglishScore * recencyWeight;
    weightedEnglishWords += msgEnglish * recencyWeight;
    if (isRecent) {
      recentTenglishScore += msgTenglishScore;
      recentEnglishWords += msgEnglish;
    }
  }

  // If older turns had Tenglish but recent turns cleanly pivoted back to pure English, adapt to English.
  const pivotedBackToEnglish =
    windowSlice.length > 2 &&
    recentTeluguScriptChars === 0 &&
    recentTenglishScore === 0 &&
    recentEnglishWords >= 8;

  const hasSignificantTelugu = teluguScriptChars >= 4;
  const hasTenglish = !pivotedBackToEnglish && weightedTenglishScore >= 2;

  if (hasSignificantTelugu && weightedEnglishWords <= 4 && weightedTenglishScore === 0) {
    return {
      detected: 'telugu_script',
      replyTarget: 'telugu_script_or_tenglish',
      allowCodeSwitching: true,
      teluguScriptChars,
      tenglishScore: weightedTenglishScore,
      englishWordCount: weightedEnglishWords,
    };
  }

  if (hasTenglish && (weightedEnglishWords < 4 || weightedTenglishScore >= weightedEnglishWords)) {
    return {
      detected: 'tenglish',
      replyTarget: 'tenglish',
      allowCodeSwitching: true,
      teluguScriptChars,
      tenglishScore: weightedTenglishScore,
      englishWordCount: weightedEnglishWords,
    };
  }

  if (hasSignificantTelugu || (hasTenglish && weightedEnglishWords >= 4)) {
    return {
      detected: 'mixed',
      replyTarget: 'tenglish',
      allowCodeSwitching: true,
      teluguScriptChars,
      tenglishScore: weightedTenglishScore,
      englishWordCount: weightedEnglishWords,
    };
  }

  return {
    detected: 'english',
    replyTarget: 'english',
    allowCodeSwitching: true,
    teluguScriptChars,
    tenglishScore: weightedTenglishScore,
    englishWordCount: weightedEnglishWords,
  };
}

/**
 * Validates generated text against replacement characters, foreign script bleed,
 * and corrupted Telugu Unicode combining-mark sequences (Phase 0 §4.4 quality flag).
 */
export function assessOutputLanguageQuality(text: string): OutputLanguageQualityResult {
  const normalized = text.normalize('NFKC').replace(INVISIBLE_FORMAT_AND_CONTROL, '');

  if (normalized.includes('\uFFFD')) {
    return { ok: false, reason: 'replacement_char' };
  }

  if (FOREIGN_SCRIPT_BLEED.test(normalized)) {
    return { ok: false, reason: 'foreign_script_bleed' };
  }

  const teluguChars = normalized.match(TELUGU_SCRIPT_CHAR)?.length ?? 0;
  if (teluguChars > 0) {
    if (
      CONSECUTIVE_TELUGU_MARKS.test(normalized) ||
      REPEATED_TELUGU_VIRAMA.test(normalized) ||
      ORPHAN_LEADING_TELUGU_MARK.test(normalized)
    ) {
      return { ok: false, reason: 'corrupted_telugu_script' };
    }
    const latinChars = normalized.match(/[a-zA-Z]/g)?.length ?? 0;
    return {
      ok: true,
      script: latinChars > 0 ? 'mixed' : 'telugu',
    };
  }

  return { ok: true, script: 'latin' };
}
