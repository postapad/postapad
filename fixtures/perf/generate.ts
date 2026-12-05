// Deterministic generator for the 10k-note perf fixture (large-vault performance budget). Pure and DOM-free: same (count, seed) gives
// the same bytes on every run. All text is invented from the word lists below; nothing comes from real notes.

export interface GeneratedNote {
  readonly name: string;
  readonly text: string;
}

const EN = [
  "garden", "river", "paper", "engine", "window", "market", "signal", "planet", "ladder", "harbor",
  "violin", "copper", "meadow", "lantern", "compass", "orchard", "bridge", "pencil", "winter", "summer",
  "budget", "recipe", "journey", "library", "canvas", "thunder", "pocket", "mirror", "forest", "castle",
];
const KO = [
  "장보기", "여행", "회의", "독서", "운동", "요리", "정원", "음악", "영화", "계획",
  "예산", "일기", "아이디어", "공부", "산책", "청소", "약속", "메모", "목록", "생각",
];
const LABELS = ["[중요]", "[긴급]", "~~[중요]~~", "[보류]"];
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** mulberry32: small seeded PRNG with a stable sequence. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ulidFor(index: number, rnd: () => number): string {
  let ts = 1_700_000_000_000 + index * 1000; // strictly increasing, so ids are unique
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[ts % 32]! + head;
    ts = Math.floor(ts / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) tail += CROCKFORD[Math.floor(rnd() * 32)]!;
  return head + tail;
}

const pad = (n: number) => String(n).padStart(2, "0");
function stamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+00:00`;
}

/** The generated notes carry a unique token `zq<index>q` in the body, so a test can search for exactly one. */
export function generateNotes(count: number, seed = 1): GeneratedNote[] {
  const rnd = prng(seed);
  const pick = (list: readonly string[]) => list[Math.floor(rnd() * list.length)]!;
  const out: GeneratedNote[] = [];
  for (let i = 0; i < count; i++) {
    const id = ulidFor(i, rnd);
    const korean = rnd() < 0.4;
    const list = korean ? KO : EN;
    const title = `${pick(list)} ${pick(list)} ${i}`;
    const created = 1_700_000_000_000 + i * 1000;
    const lines = [`# ${title}`, ""];
    const paragraphs = 1 + Math.floor(rnd() * 4);
    for (let p = 0; p < paragraphs; p++) {
      const words: string[] = [];
      const n = 8 + Math.floor(rnd() * 30);
      for (let w = 0; w < n; w++) words.push(pick(rnd() < 0.3 ? KO : EN));
      lines.push(words.join(" "), "");
    }
    if (rnd() < 0.3) lines.push(`${pick(LABELS)} ${pick(EN)}`, "");
    if (rnd() < 0.2) lines.push("- [ ] " + pick(EN), "- [x] " + pick(KO), "");
    lines.push(`zq${i}q`, "");
    const fm = [
      "---",
      `id: ${id}`,
      `created: ${stamp(created)}`,
      `updated: ${stamp(created + 60_000)}`,
      "postapad: 1",
      "---",
    ].join("\n");
    out.push({ name: `perf-${String(i).padStart(5, "0")}.md`, text: `${fm}\n${lines.join("\n")}` });
  }
  return out;
}
