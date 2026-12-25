// POST multipart: file (ONE artwork). Returns { fileName, text }.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { askModel, type Part } from "@/lib/openrouter";
import { renderPdf } from "@/lib/render";
import { withHeartbeat } from "@/lib/heartbeat";

const MAX_MB = Number(process.env.MAX_UPLOAD_MB ?? 100);
const BATCH_BYTES = 8 * 1024 * 1024; // image bytes per model call

const img = (b: Buffer, mime = "image/jpeg"): Part =>
  ({ type: "image_url", image_url: { url: `data:${mime};base64,${b.toString("base64")}` } });

const PROMPT = `Transcribe pharmaceutical artwork exactly. Accuracy matters more than anything else.
- Copy every visible character: spec tables, all carton panels, foil/label, packing insert, item codes, licence numbers, barcode digits, Pantone rows.
- Keep spelling, punctuation, case, units, accents and non-English script exactly. Never correct, translate, complete or guess.
- Mark anything you cannot read as [UNREADABLE].
- Group under headings such as [TECH TABLE: CARTON], [CARTON: BACK PANEL], [FOIL], [PACKING INSERT].
- One printed line or table row per output line.
Output plain text only.`;

async function extractPage(overview: Buffer, tiles: Buffer[], label: string): Promise<string> {
  const batches: Buffer[][] = [[]];
  let size = 0;
  for (const t of tiles) {
    if (size + t.length > BATCH_BYTES && batches[batches.length - 1].length) { batches.push([]); size = 0; }
    batches[batches.length - 1].push(t);
    size += t.length;
  }

  const out: string[] = [];
  for (const [i, batch] of batches.entries()) {
    out.push(await askModel([
      { type: "text", text: `${PROMPT}
The first image is the whole page, for layout only. The others are sharp overlapping tiles (left to right, top to bottom), part ${i + 1} of ${batches.length}. Transcribe from the tiles. Write text that repeats in an overlap only once.` },
      img(overview),
      ...batch.map((b) => img(b)),
    ]));
  }

  const design = await askModel([
    { type: "text", text: "Under the heading [DESIGN], list only what is clearly visible: main colours, logo (position, style), layout of major blocks, borders, icons, symbols, background, bold text. No guesses." },
    img(overview),
  ]);

  return `=== ${label} ===\n${out.join("\n")}\n${design}`;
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
    const buf = Buffer.from(await file.arrayBuffer());
    console.log(`[extract] ${file.name} ${(buf.length / 1048576).toFixed(1)} MB`);

    if (file.type.startsWith("image/")) {
      const text = await askModel([{ type: "text", text: `${PROMPT}\nThen add a [DESIGN] section describing colours, logo and layout.` }, img(buf, file.type)]);
      return { fileName: file.name, text };
    }

    const pages = await renderPdf(buf);
    const texts: string[] = [];
    for (let i = 0; i < pages.length; i += 3) { // 3 pages at a time
      texts.push(...await Promise.all(pages.slice(i, i + 3).map((p, j) =>
        extractPage(p.overview, p.tiles, `PAGE ${i + j + 1}`))));
      console.log(`[extract] ${file.name}: ${texts.length}/${pages.length} pages`);
    }
    return { fileName: file.name, text: texts.join("\n\n") };
  });
}
