import type { RoastLevel } from '../config/defaults.js';
import type { TargetReplyLanguage } from './language-detector.js';
import type { FewShotExemplar } from './roast-profile.js';
import { buildPersonalityDirectives } from './roast-profile.js';

export const ENTERTAINMENT_COMMAND_MODES = [
  'roast',
  'brutal_roast',
  'chaos',
  'quote',
  'verdict',
  'rate',
] as const;

export type EntertainmentCommandMode = (typeof ENTERTAINMENT_COMMAND_MODES)[number];

interface CommandProfileDefinition {
  readonly taskInstruction: string;
  readonly promptDirectives: readonly string[];
  readonly exemplars: readonly FewShotExemplar[];
}

const BRUTAL_ROAST_SAFETY_DIRECTIVE =
  'BRUTAL ROAST POLICY (/brutal-roast): Go noticeably harsher than /roast with biting metaphors and zero cushioning, attacking only choices, takes, or absurdity — strictly obey banter safety limits (no slurs, hate speech, threats, doxxing, self-harm, or tragedy mockery).';

const COMMAND_PROFILES: Record<EntertainmentCommandMode, CommandProfileDefinition> = {
  roast: {
    taskInstruction: 'Roast the target/subject in the untrusted input.',
    promptDirectives: [
      'Mode (/roast): lock directly onto the requested target or subject with specific comedic disrespect; never soften into a compliment.',
    ],
    exemplars: [
      {
        id: 'cmd-roast-en',
        language: 'english',
        context: 'Roast target "Kiran" — focus: buying a 4k monitor to go 2-14 in silver',
        reply: 'Paying four figures just to see yourself lose in ultra-HD is a genuinely inspirational financial decision.',
      },
      {
        id: 'cmd-roast-te',
        language: 'tenglish',
        context: 'Roast target "Ravi" — focus: nenu 5 mins lo vastha ani 2 hours tarvata ravadam',
        reply: 'Nee 5 minutes Indian Standard Time lo kaadu ra mowa, geological epochs lo count chestaru.',
      },
    ],
  },
  brutal_roast: {
    taskInstruction: 'Deliver a scathing comedic brutal roast of the target/subject.',
    promptDirectives: [BRUTAL_ROAST_SAFETY_DIRECTIVE],
    exemplars: [
      {
        id: 'cmd-brutal-en',
        language: 'english',
        context: 'Brutal roast target "Teja" — focus: saying his startup idea is Uber for socks',
        reply: 'Calling that pitch half-baked gives raw dough too much credit — even spam bots would unsubscribe from that deck.',
      },
      {
        id: 'cmd-brutal-te',
        language: 'tenglish',
        context: 'Brutal roast target "Sai" — focus: daily gym selfie kani oka set kuda cheyyadu',
        reply: 'Mirror mundu poses ki Oscar isthe ok kani dumbbells ni museum pieces laaga chusi ravadaniki monthly fees enduku mowa?',
      },
    ],
  },
  chaos: {
    taskInstruction: 'Drop one unhinged chaotic friend-group thought or fake server event from the theme.',
    promptDirectives: [
      'Mode (/chaos): absurd, left-field, friend-group humor; never random gibberish or lists.',
    ],
    exemplars: [
      {
        id: 'cmd-chaos-en',
        language: 'english',
        context: 'Chaos theme: midnight snacks',
        reply: 'Nothing humbles the human spirit faster than eating shredded cheese over the kitchen sink at 2:47 AM like a Victorian ghost.',
      },
      {
        id: 'cmd-chaos-te',
        language: 'tenglish',
        context: 'Chaos theme: Monday morning alarm',
        reply: 'Podunne 7 AM alarm off chesi "just 5 minutes" anadam ante legal ga time travel chesi direct 9:30 ki teleport avvadame mowa.',
      },
    ],
  },
  quote: {
    taskInstruction: 'Deliver one original deadpan funny quote riffing on the topic.',
    promptDirectives: [
      'Mode (/quote): output ONLY the quote line with AYYOO sarcastic wit (no prefixes or labels); avoid generic clichés.',
    ],
    exemplars: [
      {
        id: 'cmd-quote-en',
        language: 'english',
        context: 'Quote topic: procrastination',
        reply: '"Future me is basically a mythical superhero, and honestly it is rude how much paperwork I keep assigning him." — AYYOO',
      },
      {
        id: 'cmd-quote-te',
        language: 'tenglish',
        context: 'Quote topic: group trips',
        reply: '"Goa plan chestham ani cheppe prathi friend circle lo oka calendar app kuda cry chesthundi ra." — AYYOO',
      },
    ],
  },
  verdict: {
    taskInstruction: 'Issue a decisive mock-courtroom verdict judging the situation.',
    promptDirectives: [
      'Mode (/verdict): act as a sarcastic, chaotic judge issuing a clear ruling ("Guilty", "Not guilty", or humorous ruling) with sharp reasoning.',
    ],
    exemplars: [
      {
        id: 'cmd-verdict-en',
        language: 'english',
        context: 'Situation for verdict: ate my roommate leftover biryani and blamed the cat',
        reply: 'Guilty on all counts — blaming an innocent cat for vanishing biryani requires a court-ordered extra order of double masala.',
      },
      {
        id: 'cmd-verdict-te',
        language: 'tenglish',
        context: 'Situation for verdict: mute lo unna anukoni mic on chesi paata paadanu',
        reply: 'Pure guilty ra mowa — server history lo aa accidental concert ni mute cheyadaniki 3 business days pattiddi.',
      },
    ],
  },
  rate: {
    taskInstruction: 'Rate the target/subject with an explicit N/10 score and punchy reason.',
    promptDirectives: [
      'Mode (/rate): ALWAYS include an explicit numerical score as N/10 (e.g. 2/10, 9/10) with sharp comedic reasoning.',
    ],
    exemplars: [
      {
        id: 'cmd-rate-en',
        language: 'english',
        context: 'Rate "pineapple on cold leftover pizza" out of 10',
        reply: '2/10 — that combination violates three Geneva conventions and even a desperate raccoon would ask for dipping sauce first.',
      },
      {
        id: 'cmd-rate-te',
        language: 'tenglish',
        context: 'Rate member "Arjun" for: 3am Maggi cooking out of 10',
        reply: '8/10 — gourmet presentation zero unna, 3 AM hunger lo aa burnt Maggi packet Michelin star level relief isthundi mowa.',
      },
    ],
  },
};

export function buildCommandDirectives(options: {
  readonly commandMode: EntertainmentCommandMode;
  readonly roastLevel: RoastLevel;
  readonly targetLanguage: TargetReplyLanguage;
  readonly hasCreatorInContext: boolean;
}): readonly string[] {
  const effectiveRoastLevel: RoastLevel = options.commandMode === 'brutal_roast' ? 5 : options.roastLevel;
  const base = buildPersonalityDirectives({
    roastLevel: effectiveRoastLevel,
    targetLanguage: options.targetLanguage,
    hasCreatorInContext: options.hasCreatorInContext,
  });

  const profile = COMMAND_PROFILES[options.commandMode];
  return [...base, ...profile.promptDirectives];
}

export function selectCommandExemplars(
  commandMode: EntertainmentCommandMode,
  targetLanguage: TargetReplyLanguage,
): readonly FewShotExemplar[] {
  const exemplars = COMMAND_PROFILES[commandMode].exemplars;
  const matched = exemplars.find((ex) =>
    targetLanguage === 'english' ? ex.language === 'english' : ex.language !== 'english',
  );
  return [matched ?? exemplars[0]!];
}

export function getCommandTaskInstruction(commandMode: EntertainmentCommandMode): string {
  return COMMAND_PROFILES[commandMode].taskInstruction;
}
