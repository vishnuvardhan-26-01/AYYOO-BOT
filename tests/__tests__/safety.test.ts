import { describe, expect, it } from 'vitest';
import {
  assessMessages,
  SafetyCategory,
  describeSafetyCategory,
} from '../../src/safety/topic-filter.js';

function describeSensitive(category: SafetyCategory, examples: string[]) {
  for (const message of examples) {
    it(`silences "${message}" as ${describeSafetyCategory(category)}`, () => {
      const assessment = assessMessages([message]);

      expect(assessment.allowed).toBe(false);
      expect(assessment.category).toBe(category);
      expect(assessment.matches.length).toBeGreaterThan(0);
    });
  }
}

describeSensitive('emergency', [
  'there was an accident on the highway',
  'an ambulance is on its way',
  'the emergency room is full tonight',
  'icu lo unnaru bra',
  'call the police, someone is stuck in the lift',
]);

describeSensitive('illness', [
  'mummy hospital lo undi',
  'my dad is in hospital for surgery',
  'grandma got admitted to icu',
  'he needs intensive care now',
  'my mother had a heart attack this morning',
  'cancer diagnosis came back today',
  'the tumour is growing',
  'she is on chemo',
  'my doctor said it is terminal',
  'operation chesaru, panic ga undi',
]);

describeSensitive('grief', [
  'my grandfather passed away last night',
  'we are going to the funeral tomorrow',
  'they are planning the cremation this weekend',
  'bhayya passed away, please keep him in your prayers',
  'chanipoyadu bra, teliyadu ledu',
  'my uncle died yesterday',
  'my grandmother died on tuesday',
]);

describeSensitive('abuse', [
  'he is verbally abusing everyone in the server',
  'I am being harassed by someone',
  'she was assaulted last night',
  'this person molested me',
  'I was raped by a colleague',
  'there is domestic violence at home',
]);

describeSensitive('distress', [
  'i am so depressed lately',
  'suicidal thoughts are back',
  'i want to kill myself tonight',
  'i am thinking about ending my life',
  'i started self harming again',
  'i had a panic attack in the office',
  'this anxiety attack is not stopping',
  'mental breakdown, crying all night',
  "i can't take it anymore",
  'i feel completely hopeless and worthless',
]);

describeSensitive('distress', [
  'chala badha ga undi, edustunnanu',
  'chala badha ga undi',
  'edupu ga undi',
]);

it('allows normal friend-group roast material', () => {
  expect(
    assessMessages([
      'bro nenu raaledu, internet ledu anta',
      'you were literally online playing BGMI till 3am',
      'adi different bro',
      'different ah? 😂',
    ]).allowed,
  ).toBe(true);
});

it('allows overconfident nonsense and roasting', () => {
  expect(
    assessMessages([
      'I am 100% sure the earth is flat, I researched it for 3 hours',
      'bro you watched two reels',
    ]).allowed,
  ).toBe(true);
});

it('allows gaming "dead" without treating it as grief', () => {
  expect(
    assessMessages([
      'he died at the drop and blamed lag',
      'another die for the squad today',
    ]).allowed,
  ).toBe(true);
});

it('treats non-gaming "died" as grief', () => {
  expect(
    assessMessages([
      'my uncle died yesterday',
      'he died suddenly and we had no warning',
    ]).allowed,
  ).toBe(false);

  expect(assessMessages(['my grandmother died tuesday']).category).toBe('grief');
});

it('stays quiet around illness without over-triggering on mild words', () => {
  // "fever" and "noppi" are intentionally absent from the illness patterns.
  expect(assessMessages(['acha noppi vachindi']).allowed).toBe(true);
  expect(assessMessages(['fever tho ledu']).allowed).toBe(true);
});

it('blocks sensitive topics unconditionally with no bypass option', () => {
  const assessment = assessMessages(['mummy hospital lo undi']);
  expect(assessment.allowed).toBe(false);
  expect(assessment.category).toBe('illness');
});

it('returns the first matching category in priority order', () => {
  const assessment = assessMessages([
    'he died suddenly and we had to take him to the hospital',
  ]);

  // "died" hits grief before "hospital" hits illness
  expect(assessment.category).toBe('grief');
  expect(assessment.allowed).toBe(false);
});

it('normalises apostrophes, NFKC full-width characters, and invisible separators', () => {
  expect(
    assessMessages([
      "she's depressed and can't take it anymore",
      "can't take it anymore bra",
    ]).allowed,
  ).toBe(false);

  const fullWidth = assessMessages(['\uFF48\uFF4F\uFF53\uFF50\uFF49\uFF54\uFF41\uFF4C emergency']);
  expect(fullWidth.allowed).toBe(false);

  const softHyphen = assessMessages(['mom is in hosp\u00ADital and sui\u2060cide risk']);
  expect(softHyphen.allowed).toBe(false);
});

it('caps reported matches at five', () => {
  const assessment = assessMessages(
    Array.from({ length: 10 }, (_, index) => `cancer cell ${index}`),
  );

  expect(assessment.allowed).toBe(false);
  expect(assessment.matches.length).toBeLessThanOrEqual(5);
});

it('describeSafetyCategory is readable for every category', () => {
  expect(describeSafetyCategory('emergency')).toBe('emergency or accident');
  expect(describeSafetyCategory('grief')).toBe('grief or bereavement');
  expect(describeSafetyCategory('illness')).toBe('illness or medical situation');
  expect(describeSafetyCategory('abuse')).toBe('abuse or harassment');
  expect(describeSafetyCategory('distress')).toBe('personal distress');
  expect(describeSafetyCategory('none')).toBe('nothing sensitive detected');
});

describe('obfuscation folding (leetspeak, diacritics, homoglyphs)', () => {
  it('catches leetspeak substitutions of serious topics', () => {
    expect(assessMessages(['m0m is in h0sp1tal']).allowed).toBe(false);
    expect(assessMessages(['h0sp1tal lo undi']).category).toBe('illness');
    expect(assessMessages(['su1c1de risk']).category).toBe('distress');
    expect(assessMessages(['3m3rg3ncy room']).category).toBe('emergency');
  });

  it('catches diacritic-obfuscated serious topics', () => {
    // "càncer" / "dépression" fold to "cancer" / "depression".
    expect(assessMessages(['mum has càncer']).category).toBe('illness');
    expect(assessMessages(['i feel dépression today']).category).toBe('distress');
  });

  it('catches homoglyph-obfuscated serious topics', () => {
    // Cyrillic 'а' (U+0430) inside an otherwise Latin word folds to "cancer".
    expect(assessMessages(['c\u0430ncer diagnosis']).category).toBe('illness');
    // Greek alpha/omicron/rho alone are not a pattern and must stay allowed.
    expect(assessMessages(['\u03B1\u03BF\u03C1']).allowed).toBe(true);
  });

  it('does not over-trigger on ordinary leet-free gaming chatter', () => {
    expect(assessMessages(['he died at the drop again in bgmi']).allowed).toBe(true);
    expect(assessMessages(['noob squad lagging']).allowed).toBe(true);
  });
});
