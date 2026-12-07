import { config as loadDotenv } from "dotenv";

loadDotenv({ quiet: true });

// Use the configured model (single source of truth) instead of a conflicting hardcoded value.
const MODEL = process.env.OLLAMA_MODEL && process.env.OLLAMA_MODEL.trim() !== ""
  ? process.env.OLLAMA_MODEL.trim()
  : "gemma3:4b";
const OLLAMA_URL = (process.env.OLLAMA_URL && process.env.OLLAMA_URL.trim() !== ""
  ? process.env.OLLAMA_URL.trim()
  : "http://127.0.0.1:11434").replace(/\/+$/, "");
const CTX = `[21:04] Ravi: bro nenu raaledu, internet ledu anta
[21:04] Kiran: you were literally online playing BGMI till 3am
[21:05] Ravi: adi different bro
[21:05] Nani: different ah? 😂
[21:06] Ravi: wifi gaming ki matrame pani chestundi`;

const DETECT_SCHEMA = { type:"object", properties:{
  interesting:{type:"boolean"}, event_type:{type:"string"}, target:{type:"string"},
  language:{type:"string"}, seriousness:{type:"string"}, confidence:{type:"number"}
}, required:["interesting","event_type","target","language","seriousness","confidence"] };

async function call(label, schema, system, user, temp, predict) {
  const t0 = Date.now();
  const r = await fetch(`${OLLAMA_URL}/api/chat`, {method:"POST",headers:{"Content-Type":"application/json"},
    body: JSON.stringify({model:MODEL,stream:false,think:false,format:schema,keep_alive:"30m",
      options:{temperature:temp,num_predict:predict,num_ctx:2048},
      messages:[{role:"system",content:system},{role:"user",content:user}]})});
  const d = await r.json(); const ms = Date.now()-t0;
  const raw = d.message?.content ?? "ERR";
  let p=null; try{p=JSON.parse(raw)}catch{}
  console.log(`\n--- ${label} | ${ms}ms | prompt_tok ${d.prompt_eval_count} | out_tok ${d.eval_count} | ${p?"JSON-VALID":"JSON-INVALID"}`);
  console.log(p ? JSON.stringify(p) : raw.slice(0,200));
  return {p, ms};
}

const det = await call("STAGE-A detect", DETECT_SCHEMA,
 `Classify a Discord group chat. Is there a roastable funny situation (excuse, contradiction, overconfidence, gaming failure)?
Be strict: serious/emotional/sensitive content must be interesting=false. Output JSON only.`,
 `Chat:\n${CTX}\n\nIf interesting, name the person to target (or "" ), else target "".`, 0.1, 80);

const gen = await call("STAGE-B generate",
 {type:"object",properties:{response:{type:"string"}},required:["response"]},
 `You are AYYOO: deadpan Telugu friend-group comedian. ONE line, max 15 words. Match the chat language (Tenglish stays Tenglish). Specific to what was said. No emoji. No explanation. JSON only.`,
 `Chat:\n${CTX}\n\nEvent: ${det.p?.event_type ?? "excuse"} | Target: ${det.p?.target ?? "Ravi"} | Language: ${det.p?.language ?? "Tenglish"}\nWrite the line.`, 0.85, 70);

console.log(`\n### TOTAL two-stage: ${det.ms + gen.ms}ms`);
