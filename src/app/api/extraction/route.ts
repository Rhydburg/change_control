// POST multipart: file (ONE artwork). Returns { fileName, text }.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { askModel, type Part } from "@/lib/openrouter";
import { renderPdf } from "@/lib/render";
import { withHeartbeat } from "@/lib/heartbeat";

const MAX_MB = Number(process.env.MAX_UPLOAD_MB ?? 100);
const BATCH_BYTES = Number(process.env.BATCH_MB ?? 8) * 1024 * 1024; // image bytes per model call
const EFFORT = process.env.EXTRACT_REASONING ?? "low"; // copying text needs little "thinking"
const CONCURRENCY = Number(process.env.MODEL_CONCURRENCY ?? 4); // model calls at once, per file

const img = (b: Buffer, mime = "image/jpeg"): Part =>
  ({ type: "image_url", image_url: { url: `data:${mime};base64,${b.toString("base64")}` } });

// Allows at most `max` model calls to run at the same time.
function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r)); // slot is handed over
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const PROMPT = `Transcribe pharmaceutical artwork exactly. Accuracy matters more than anything else.
- Copy every visible character: spec tables, all carton panels, foil/label, packing insert, item codes, licence numbers, barcode digits, Pantone rows.
- Keep spelling, punctuation, case, units, accents and non-English script exactly. Never correct, translate, complete or guess.
- Mark anything you cannot read as [UNREADABLE].
- Group under headings such as [TECH TABLE: CARTON], [CARTON: BACK PANEL], [FOIL], [PACKING INSERT].
- One printed line or table row per output line.
Output plain text only.`;

async function extractPage(
  overview: Buffer,
  tiles: Buffer[],
  label: string,
  run: ReturnType<typeof limiter>
): Promise<string> {
  const batches: Buffer[][] = [[]];
  let size = 0;
  for (const t of tiles) {
    if (size + t.length > BATCH_BYTES && batches[batches.length - 1].length) { batches.push([]); size = 0; }
    batches[batches.length - 1].push(t);
    size += t.length;
  }

  // All tile batches and the design call run at the same time (order of results is kept).
  const transcriptions = batches.map((batch, i) =>
    run(() => askModel([
      { type: "text", text: `${PROMPT}
The first image is the whole page, for layout only. The others are sharp overlapping tiles (left to right, top to bottom), part ${i + 1} of ${batches.length}. Transcribe from the tiles. Write text that repeats in an overlap only once.` },
      img(overview),
      ...batch.map((b) => img(b)),
    ], false, EFFORT)));

  const design = run(() => askModel([
    { type: "text", text: "Under the heading [DESIGN], list only what is clearly visible: main colours, logo (position, style), layout of major blocks, borders, icons, symbols, background, bold text. No guesses." },
    img(overview),
  ], false, EFFORT));

  const [out, d] = await Promise.all([Promise.all(transcriptions), design]);
  return `=== ${label} ===\n${out.join("\n")}\n${d}`;
}

export async function POST(req: Request) {
  let file: File | null;
  try {
    file = (await req.formData()).get("file") as File | null;
  } catch (err) {
    console.error("[extract] upload interrupted", err);
    return NextResponse.json({ error: "Upload was interrupted. Please try again." }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "Missing file" }, { status: 400 });
  if (file.size > MAX_MB * 1024 * 1024)
    return NextResponse.json({ error: `File is over ${MAX_MB} MB` }, { status: 413 });

  return withHeartbeat(async () => {
    const started = Date.now();
    const buf = Buffer.from(await file.arrayBuffer());
    console.log(`[extract] ${file.name} ${(buf.length / 1048576).toFixed(1)} MB`);

    if (file.type.startsWith("image/")) {
      const text = await askModel(
        [{ type: "text", text: `${PROMPT}\nThen add a [DESIGN] section describing colours, logo and layout.` }, img(buf, file.type)],
        false,
        EFFORT
      );
      return { fileName: file.name, text };
    }

    const pages = await renderPdf(buf);
    console.log(`[extract] ${file.name}: rendered ${pages.length} pages in ${((Date.now() - started) / 1000).toFixed(0)}s`);

    // All pages at once; the limiter keeps the number of simultaneous model calls under control.
    const run = limiter(CONCURRENCY);
    let done = 0;
    const texts = await Promise.all(pages.map(async (p, i) => {
      const t = await extractPage(p.overview, p.tiles, `PAGE ${i + 1}`, run);
      console.log(`[extract] ${file.name}: ${++done}/${pages.length} pages (${((Date.now() - started) / 1000).toFixed(0)}s)`);
      return t;
    }));

    return { fileName: file.name, text: texts.join("\n\n") };
  });
}
