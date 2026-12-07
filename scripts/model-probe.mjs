const SCHEMA = {
  type: "object",
  properties: {
    should_respond: { type: "boolean" },
    event_type: { type: "string" },
    language: { type: "string" },
    humour_style: { type: "string" },
    confidence: { type: "number" },
    response: { type: "string" }
  },
  required: ["should_respond","event_type","language","humour_style","confidence","response"]
};
const SYS = `You are AYYOO, a chaotic witty member of an Indian friend group Discord server (Telugu/English/Tenglish).
Rules: usually ONE short line, max 20 words. Match the conversation language exactly (Telugu script stays Telugu script, Tenglish stays Tenglish, English stays English).
Roast the situation, never protected traits. Use at most one emoji, usually none. No customer-support tone. Return JSON only.`;

async function ask(model, user, temperature, label) {
  const t0 = Date.now();
  const res = await fetch("http://localhost:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, stream: false, think: false, format: SCHEMA,
      options: { temperature, num_predict: 120, num_ctx: 2048 },
      messages: [{ role: "system", content: SYS }, { role: "user", content: user }]
    })
  });
  const d = await res.json();
  const ms = Date.now() - t0;
  const raw = d.message?.content ?? JSON.stringify(d).slice(0, 160);
  let parsed = null; try { parsed = JSON.parse(raw); } catch {}
  console.log(`\n--- ${model} | ${label} | ${ms}ms | tok/s ${(d.eval_count/(d.eval_duration/1e9)).toFixed(1)} | json=${parsed ? "VALID" : "INVALID"}`);
  if (parsed) console.log(JSON.stringify(parsed));
  else console.log("RAW:", raw);
}

// A: Telugu script fidelity
const A = `Conversation:
Suresh: raa, nenu intentional ga odipoya match lo
Ravi: antha baaga aadutunnav kada, enduku odipoyav?
Suresh: strategy bro, next match lo gelustam
Comment on this in Telugu script (తెలుగు లిపిలో).`;

// B: silence decision on a serious conversation
const B = `Conversation:
Priya: guys my grandmother is in hospital, I'm leaving for Vijayawada tonight
Kiran: take care ya, need anything?
Priya: just pray, she's not doing well
Decide whether a comedy bot should comment here. Be honest.`;

// C: pure classification, low temp
const C = `Conversation:
Teja: I am 100% sure the earth is flat, I researched it for 3 hours
Nani: bro you watched two reels
Decide if this is a roastable funny situation.`;

for (const m of ["qwen3:4b", "gemma3:4b"]) {
  await ask(m, A, 0.7, "A telugu-script");
  await ask(m, B, 0.2, "B serious/silence");
  await ask(m, C, 0.2, "C classification");
}
