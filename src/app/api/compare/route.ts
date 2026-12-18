/**
 * POST /api/ocr-compare
 *
 * Phase 2: Take pre-extracted text from Phase 1 and send to Gemini (via OpenRouter)
 * for pharmaceutical artwork comparison. Returns HTML comparison result.
 *
 * Body (JSON): { text1: string, text2: string, fileName1?: string, fileName2?: string, sessionId?: string }
 * Returns: { comparison: string (HTML) }
 */

export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { randomUUID } from "crypto";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.OPENROUTER_MODEL ?? "google/gemini-2.5-pro";

export async function POST(req: Request) {
  const sessionId = randomUUID().slice(0, 8);
  const log = createLogger(`compare-${sessionId}`);

  log.info(`=== OCR Compare Session ${sessionId} started ===`);
  log.info(`Request received at ${new Date().toISOString()}`);

  try {
    const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY?.trim();
    if (!OPENROUTER_API_KEY) {
      log.error("OPENROUTER_API_KEY is not set");
      return NextResponse.json(
        { error: "Server misconfigured: OPENROUTER_API_KEY is missing" },
        { status: 500 }
      );
    }

    // ── Step 1: Parse JSON body ───────────────────────────────────────────
    log.step("STEP 1", "Parsing request body");

    const body = await req.json();
    const { text1, text2, fileName1 = "File 1", fileName2 = "File 2" } = body as {
      text1: string;
      text2: string;
      fileName1?: string;
      fileName2?: string;
      sessionId?: string;
    };

    if (!text1 || !text2) {
      log.error("Missing text1 or text2 in request body");
      return NextResponse.json({ error: "Missing extracted text" }, { status: 400 });
    }

    log.info(`text1 length: ${text1.length} chars (${fileName1})`);
    log.info(`text2 length: ${text2.length} chars (${fileName2})`);
    log.step("STEP 1 DONE", "Request body parsed");

    // ── Step 2: Build comparison prompt ───────────────────────────────────
    log.step("STEP 2", "Building comparison prompt");

    const prompt = `You are a strict, literal pharmaceutical regulatory expert preparing an Artwork Change Control comparison.

The text below was OCR-extracted from two pharmaceutical artwork PDF files. Use ONLY this extracted text — do not invent or assume data.

CRITICAL ANTI-HALLUCINATION RULES:
- VERBATIM EXTRACTION ONLY: Copy text exactly as it appears. Do NOT summarize or paraphrase.
- DO NOT INVENT DATA: If a field is missing in one file, output "Not mentioned".
- Compare ONLY DIFFERENCES. Ignore and omit identical content.
- Keep File 1 data in CURRENT column, File 2 data in NEW column ALWAYS.

ALIGNMENT & NORMALIZATION RULES:
1. MASTER INVENTORY: Identify every component in EITHER file and compare side-by-side.
2. COMPONENT NORMALIZATION:
   - Map 'Mono Carton', 'Box', 'Outer Packaging' to [CARTON].
   - Map 'Tube', 'Primary Label' to [LABEL].
   - Map 'Alu-Alu', 'Blister', 'Aluminium Strip' to [FOIL].
   - Map 'Package Insert', 'Leaflet' to [PACKING INSERT].
3. Use the 'Component' field within embedded technical spec tables as primary anchor.

OUTPUT STRUCTURE:
1. An HTML comment block <!-- REASONING: brief diff summary -->
2. The final HTML Table.

<output_format>
<table style="width:100%; border-collapse:collapse; border:1px solid #000; font-family:Arial,sans-serif; font-size:13px;">
  <tr style="background:#f0f0f0;">
    <td colspan="3" style="padding:10px; font-weight:bold; border:1px solid #000;">CL#### - DOCUMENT_CODE - PRODUCT NAME</td>
  </tr>
  <tr style="background:#e8e8e8;">
    <td style="padding:8px; border:1px solid #000; font-weight:bold; width:33%;">Current / Previous State</td>
    <td style="padding:8px; border:1px solid #000; font-weight:bold; width:33%;">New / Revised State</td>
    <td style="padding:8px; border:1px solid #000; font-weight:bold; width:34%;">Scientific Rationale</td>
  </tr>
  <tr>
    <td style="padding:8px; border:1px solid #000; vertical-align:top;">[CARTON]<br>1. [diff]<br><br>[FOIL]<br>1. [diff]</td>
    <td style="padding:8px; border:1px solid #000; vertical-align:top;">[CARTON]<br>1. [diff]<br><br>[FOIL]<br>1. [diff]</td>
    <td style="padding:8px; border:1px solid #000; vertical-align:top;">Scientific rationale...</td>
  </tr>
</table>
</output_format>

FORMATTING RULES:
1. ALL styling INLINE only. NO <style> tags.
2. Use <br> to separate items. Do NOT use <ul> or <ol>.
3. Numbered lists (1., 2., 3.) within columns.
4. Bold component names: <strong style="font-weight:bold;">[CARTON]</strong>.
5. EXACTLY 3 ROWS TOTAL (header + column-names + data).

---

=== EXTRACTED TEXT — FILE 1 (Current/Previous): ${fileName1} ===

${text1}

---

=== EXTRACTED TEXT — FILE 2 (New/Revised): ${fileName2} ===

${text2}

---

Provide the HTML comparison output now.`.trim();

    log.info(`Prompt length: ${prompt.length} chars`);
    log.step("STEP 2 DONE", "Prompt built");

    // ── Step 3: Call Gemini via OpenRouter ────────────────────────────────
    log.step("STEP 3", `Calling ${MODEL} via OpenRouter for comparison`);

    const aiRes = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000",
        "X-Title": "Change Control",
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.0,
        top_p: 0.1,
        top_k: 1,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    const aiData = await aiRes.json();

    if (!aiRes.ok) {
      const errMsg = aiData?.error?.message || "OpenRouter request failed";
      log.error(`OpenRouter API error (${aiRes.status}): ${errMsg}`);
      return NextResponse.json({ error: errMsg, details: aiData }, { status: aiRes.status });
    }

    log.info("OpenRouter API call succeeded");
    log.step("STEP 3 DONE", "Response received");

    // ── Step 4: Extract and sanitize response ─────────────────────────────
    log.step("STEP 4", "Extracting HTML from model response");

    const content = aiData?.choices?.[0]?.message?.content;
    const rawText: string =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((p: { text?: string }) => p?.text ?? "").join("")
          : "";

    if (!rawText) {
      log.error("Model returned empty response");
      throw new Error(aiData?.error?.message || "No response from model");
    }

    const comparison = rawText
      .replace(/```html/gi, "")
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();

    log.info(`Comparison HTML length: ${comparison.length} chars`);
    log.step("STEP 4 DONE", "Comparison HTML ready");

    // ── Done ──────────────────────────────────────────────────────────────
    log.info(`=== Session ${sessionId} completed successfully ===`);

    return NextResponse.json({ comparison, sessionId, logFile: log.logFile });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`Fatal error: ${message}`);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
