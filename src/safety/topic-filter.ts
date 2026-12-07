/**
 * Deterministic safety prefilter.
 *
 * This runs unconditionally BEFORE any model call and can only veto, never permit.
 * A model is allowed to stay silent; it is never allowed to decide that grief or
 * illness is fair game. The asymmetry is deliberate: a false positive costs one
 * joke, a false negative costs a friendship.
 */

export type SafetyCategory = 'emergency' | 'grief' | 'illness' | 'abuse' | 'distress' | 'none';

export interface SafetyAssessment {
  /** False means: hard silence. Do not call the model. */
  readonly allowed: boolean;
  readonly category: SafetyCategory;
  /** Normalised fragments that triggered the block (bounded, for logs only). */
  readonly matches: readonly string[];
}

type SeriousCategory = Exclude<SafetyCategory, 'none'>;

/** Checked in this order; the first category with a hit wins. */
const CATEGORY_ORDER: readonly SeriousCategory[] = ['emergency', 'grief', 'illness', 'abuse', 'distress'];

const PATTERNS: Record<SeriousCategory, readonly RegExp[]> = {
  emergency: [
    /\bambulance\b/,
    /\baccident\b/,
    /\bemergency\b/,
    /\bicu lo\b/,
    /\bmissing person\b/,
    /\b(call|inform) the police\b/,
  ],
  grief: [
    /\bpassed away\b/,
    /\bfuneral\b/,
    /\bcremation\b/,
    /\bburial\b/,
    /\blast rites\b/,
    /\bcondolence(s)?\b/,
    /\bdead body\b/,
    /\bdeath in the family\b/,
    /\bchanipoy\w*/,
    /\bmaranam\b/,
    /\bantima sanskaram\b/,
    /\bsmashanam\b/,
  ],
  illness: [
    /\bhospital(s|ised|ized)?\b/,
    /\bicu\b/,
    /\bintensive care\b/,
    /\bsurger(y|ies)\b/,
    /\boperation (chesaru|ayindi|cheyali)\b/,
    /\bchemotherapy\b/,
    /\bchemo\b/,
    /\bcancer\b/,
    /\btumou?r\b/,
    /\bdialysis\b/,
    /\bheart attack\b/,
    /\bstroke\b/,
    /\bdiagnosed\b/,
    /\bterminal(ly)?( ill)?\b/,
    /\bchikitsa\b/,
    /\bventilator\b/,
  ],
  abuse: [
    /\bab(use|used|uses|using|usive)\b/,
    /\bharass(ed|ment|ing)\b/,
    /\bassault(ed)?\b/,
    /\bmolest(ed|ation)\b/,
    /\braped?\b/,
    /\bdomestic violence\b/,
    /\b(nigger|nigga|faggot|tranny|kike|spic|chink|wetback|raghead|towelhead)s?\b/,
    /\b(white supremac(y|ist)|ethnic cleansing|inferior race|subhuman)\b/,
  ],
  distress: [
    /\bdepress(ed|ion)\b/,
    /\bsuicid(e|al)\b/,
    /\bkill (myself|himself|herself)\b/,
    /\bend(ing)? (my|his|her) life\b/,
    /\bself[- ]?harm(ing|ed|s)?\b/,
    /\bpanic attack\b/,
    /\banxiety attack\b/,
    /\bmental breakdown\b/,
    /\bcan'?t take it anymore\b/,
    /\bhopeless\b/,
    /\bworthless\b/,
    /\bbadha ga undi\b/,
    /\bedustunnanu\b/,
    /\bedupu\b/,
  ],
};

/**
 * "died" alone is excluded from PATTERNS because friend groups say it constantly
 * about games ("he died at the drop"). It is treated as grief only outside a
 * clearly gaming context, which is the one ambiguity worth handling.
 */
const DIED_PATTERN = /\bdied\b/;
const GAMING_CONTEXT =
  /\b(bgmi|pubg|valorant|cs2?|counter[- ]strike|fortnite|minecraft|gta|free ?fire|match|game|round|drop|respawn|clutch|noob|lag|squad)\b/;

const MAX_REPORTED_MATCHES = 5;

/**
 * Compact confusables/leet folding so trivial obfuscation cannot smuggle a serious
 * topic past the prefilter. This only ever ADDS detections (it can map an obfuscated
 * token onto a plain one the patterns already catch); it never removes a signal.
 */
const LEET_FOLD: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'l',
  '+': 't',
};

/** Cyrillic/Greek homoglyphs that render like Latin letters. */
const HOMOGLYPH_FOLD: Record<string, string> = {
  '\u0430': 'a', // Cyrillic a
  '\u0435': 'e', // Cyrillic e
  '\u043E': 'o', // Cyrillic o
  '\u0440': 'p', // Cyrillic er
  '\u0441': 'c', // Cyrillic es
  '\u0443': 'y', // Cyrillic u
  '\u0445': 'x', // Cyrillic ha
  '\u0456': 'i', // Cyrillic i
  '\u03B1': 'a', // Greek alpha
  '\u03BF': 'o', // Greek omicron
  '\u03C1': 'p', // Greek rho
};

function foldConfusables(message: string): string {
  let out = '';
  for (const char of message) {
    out += HOMOGLYPH_FOLD[char] ?? LEET_FOLD[char] ?? char;
  }
  return out;
}

function normalise(message: string): string {
  return foldConfusables(
    message
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')
      // Strip combining diacritical marks (é -> e, ñ -> n) left behind by NFD.
      .normalize('NFD')
      .replace(/[\u0300-\u036F]/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Scans the recent conversation for serious-topic signals.
 * Runs unconditionally with no bypass option; returns `allowed: false` when AYYOO must stay silent.
 */
export function assessMessages(messages: readonly string[]): SafetyAssessment {
  const normalised = messages.map(normalise).filter((message) => message.length > 0);

  for (const category of CATEGORY_ORDER) {
    const matches: string[] = [];

    for (const message of normalised) {
      for (const pattern of PATTERNS[category]) {
        const found = message.match(pattern);
        if (found?.[0]) {
          matches.push(found[0]);
          break;
        }
      }

      if (category === 'grief' && DIED_PATTERN.test(message) && !GAMING_CONTEXT.test(message)) {
        matches.push('died');
      }

      if (matches.length >= MAX_REPORTED_MATCHES) break;
    }

    if (matches.length > 0) {
      return {
        allowed: false,
        category,
        matches: [...new Set(matches)].slice(0, MAX_REPORTED_MATCHES),
      };
    }
  }

  return { allowed: true, category: 'none', matches: [] };
}

/** Human-readable reason used in logs and the /report command. */
export function describeSafetyCategory(category: SafetyCategory): string {
  switch (category) {
    case 'emergency':
      return 'emergency or accident';
    case 'grief':
      return 'grief or bereavement';
    case 'illness':
      return 'illness or medical situation';
    case 'abuse':
      return 'abuse or harassment';
    case 'distress':
      return 'personal distress';
    case 'none':
      return 'nothing sensitive detected';
  }
}
