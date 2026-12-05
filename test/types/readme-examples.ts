// The README's library examples, kept here so `npm run typecheck` proves they
// match the real exported API. Never executed (no test file suffix).
import OpenAI from "openai";
import {
  createSubq,
  createDecisions as createDecisionsMain,
  estimateCost,
  estimateRequestCost,
  fitsContext,
  finalText,
  webSearchQueries,
  runTools,
  isSubqError,
  SubqTruncatedError,
  SubqRateLimitError,
  SubqStreamIncompleteError,
  SubqGuardError,
} from "../../src/index";
import { createDecisions, q } from "../../src/decisions/index";
import { packContext, fileFromPath, createSubq as createNodeSubq } from "../../src/node/index";

export async function examples() {
  // createSubq
  const subq = createSubq(); // reads SUBQ_API_KEY, then SUBQUADRATIC_API_KEY

  // ask
  const { text, cost, requestId } = await subq.ask("Summarise the attached notes in three bullets.", {
    effort: "low",
    maxTokens: 32_000,
    onDelta: (d) => {
      if (d.type === "text") process.stdout.write(d.delta);
    },
  });
  console.log(text, cost?.usd, requestId);

  // existing OpenAI code with guards
  const completion = await subq.chat.completions.create({
    model: "subq-savant-1.4",
    temperature: 0.2,
    messages: [{ role: "user", content: "Hello" }],
  });
  console.log(completion.choices[0]?.message.content, completion.cost?.usd, completion.requestId);

  const openai: OpenAI = subq.openai;
  await openai.models.list();

  // streaming
  const stream = await subq.chat.completions.create({
    model: "subq-savant-1.4",
    stream: true,
    messages: [{ role: "user", content: "Write a haiku about long context." }],
  });
  for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? "");

  // Responses + web search
  const res = await subq.responses.create({
    model: "subq-savant-1.4",
    input: "What changed in the latest Node.js LTS?",
    tools: [{ type: "web_search_preview" }],
    max_output_tokens: 32_000,
  });
  console.log(finalText(res), webSearchQueries(res));
  const web = await subq.ask("What changed in the latest Node.js LTS?", { webSearch: true });
  console.log(web.text);

  // files
  const file = await subq.files.upload(new Uint8Array([37, 80, 68, 70]), { filename: "report.pdf" });
  const answer = await subq.responses.create({
    model: "subq-savant-1.4",
    input: [
      {
        role: "user",
        content: [
          { type: "input_file", file_id: file.id },
          { type: "input_text", text: "What are the key numbers in this report?" },
        ],
      },
    ],
  });
  console.log(finalText(answer));
  for await (const f of subq.files.listAll()) console.log(f.id, f.filename, f.status);
  await subq.files.delete(file.id);
  const removed = await subq.files.deleteAll({ confirm: true });
  console.log(removed.deleted.length, removed.failed.length);

  // conversations
  const conv = await subq.conversations.seed(["My name is Sam.", "I work on the billing team."]);
  const turn = await subq.responses.create({ model: "subq-savant-1.4", conversation: conv.id, input: "Which team am I on?" });
  console.log(finalText(turn));
  await subq.conversations.delete(conv.id);

  // tools
  const run = await runTools({
    client: subq,
    input: "What is the weather in Cairo?",
    tools: {
      get_weather: {
        description: "Current weather for a city",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        run: async ({ city }: { city: string }) => ({ city, tempC: 24 }),
      },
    },
  });
  console.log(run.text);

  // decisions
  const snap = createDecisions(); // or subq.decide(...)
  const decision = await snap.decide({
    state: { subject: "Refund", body: "I was charged twice this month." },
    questions: {
      spam: q.yesNo("Is this message spam?"),
      team: q.choice("Which team should handle it?", { billing: "money issues", tech: null, other: null }),
      urgency: q.score("How urgent is it?", ["low", "medium", "high"]),
    },
  });
  const team: "billing" | "tech" | "other" = decision.answers.team.choice;
  console.log(decision.answers.spam.noul, team, decision.answers.urgency.label, decision.cost);

  const { yes, p } = await subq.yesNo("Buy cheap pills now!!!", "Is this spam?");
  const picked = await subq.choose("The app crashes on launch", "Which team?", ["billing", "tech"]);
  const scored = await subq.score("Production is down", "How urgent?", ["low", "medium", "high"]);
  console.log(yes, p, picked.choice, scored.label);
  void createDecisionsMain;

  // cost
  const est = estimateRequestCost(1_000_000, 4_000, { model: "subq-savant-1.4" });
  const fits = fitsContext({ inputTokens: 3_900_000, maxTokens: 128_000, model: "subq-savant-1.4" });
  const real = estimateCost({ prompt_tokens: 120_000, completion_tokens: 3_000 }, { model: "subq-savant-1.4" });
  console.log(est, fits.fits, real.usd);

  // errors
  try {
    await subq.ask("hi");
  } catch (err) {
    if (err instanceof SubqTruncatedError) console.log(err.hint, err.partial);
    else if (err instanceof SubqRateLimitError) console.log("slow down", err.requestId);
    else if (err instanceof SubqStreamIncompleteError || err instanceof SubqGuardError) console.log(err.code);
    else if (isSubqError(err)) console.log(err.status, err.code, err.endpoint);
  }

  // strict
  const strict = createSubq({ strict: true, onWarning: (w) => console.log(w.code, w.from, w.to) });
  void strict;

  // node
  const pack = await packContext(["src", "README.md"], { maxTokens: 1_000_000 });
  console.log(pack.estTokens, pack.files.length, pack.skipped);
  const nodeSubq = createNodeSubq();
  await nodeSubq.files.upload("./contract.docx");
  const f2 = await fileFromPath("./photo.png");
  await subq.files.upload(f2);
}
