/**
 * The TEST embedder: no AI, no network, and the same answer every time, so the
 * unit tests and CI can run anywhere.
 *
 * It gives each word its own place among the 1,024 numbers, after swapping words
 * that mean the same for one shared word (the list below). Two texts that share
 * words, or share meanings on the list, get similar numbers.
 *
 * It proves the wiring: the company, the citations and the threshold. It says
 * nothing about how well the real model understands people. That is what
 * `npm run eval:retrieval` with the real model measures.
 */
import { DIMENSIONS, type Embedder } from "./embedding.ts";

// Each line is one meaning: the first word stands for all the others.
const SAME_MEANING = [
  "discount off knock cut deal markdown rebate",
  "manager boss director supervisor",
  "return send bring back",
  "pay paid bill owe payment",
  "customer buyer shop client someone",
  "open opened used",
  "damaged broken faulty smashed",
  "goods boxes pack item items things",
  "new first",
  "limit most maximum much big",
  "stop refuse",
  "shipping sending ship",
  "fee cost charge charged",
  "fry frying fried",
  "tea chai",
  "delivery arrive arrived delivered",
];

// Little words that say nothing about the topic.
const IGNORED = new Set(
  (
    "a an the and or of to in on at for from by with without is are was be been do does did can could may might must should will would " +
    "i we our us you your they their them it its this that any all each every no not what when where which who how why if than there " +
    "have has had get gets give gives before after my one until unless so now happen happens"
  ).split(" "),
);

const shared = new Map<string, string>();
for (const line of SAME_MEANING) {
  const same = line.split(" ");
  for (const word of same) shared.set(word, same[0]!);
}

function words(text: string): string[] {
  const found = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return found
    .filter((w) => !IGNORED.has(w))
    .map((w) => {
      if (/^\d+$/.test(w)) return "#"; // every plain number counts as the same word
      const singular = w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
      return shared.get(w) ?? shared.get(singular) ?? singular;
    });
}

/** A fixed place (0 to 1,023) for a word: the FNV-1a hash. */
function placeOf(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) hash = Math.imul(hash ^ word.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % DIMENSIONS;
}

export function testEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const unique = new Set(words(text));
  // Cosine distance needs at least one number that is not zero.
  if (unique.size === 0) unique.add("(no words)");
  for (const word of unique) vector[placeOf(word)] = 1;
  return vector;
}

export const testEmbedder: Embedder = {
  model: "test-lexicon-v1",
  minSimilarity: { policy: 0.3, product: 0.3 },
  embed: async (texts) => texts.map(testEmbedding),
};
