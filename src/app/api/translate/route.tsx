/* eslint-disable @typescript-eslint/no-explicit-any */
export const runtime = "nodejs";
export const maxDuration = 300;

import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { randomUUID } from "crypto";

// ─── OpenRouter helpers (replaces Gemini upload + generateContent) ────────────

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL ?? "~google/gemini-pro-latest";
const MAX_TOKENS = Number(process.env.OPENROUTER_MAX_TOKENS ?? 32000);

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withRetry<T>(fn: () => Promise<T>, label: string, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); }
    catch (err: unknown) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const transient = ["fetch failed","UND_ERR_SOCKET","ECONNRESET","ECONNREFUSED","other side closed"].some(s => msg.includes(s));
      if (!transient || i === attempts) throw err;
      const delay = 1000 * 2 ** (i - 1);
      console.warn(`[${label}] attempt ${i} failed, retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

// No upload step on OpenRouter: the file is sent inline as a base64 data URL.
async function fileToPart(file: File): Promise<Record<string, unknown>> {
  const buf = Buffer.from(await file.arrayBuffer());
  const mime = file.type || "application/pdf";
  const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
  if (mime.startsWith("image/")) {
    return { type: "image_url", image_url: { url: dataUrl } };
  }
  return { type: "file", file: { filename: file.name || "document.pdf", file_data: dataUrl } };
}

async function callOpenRouter(content: object[]): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const res = await withRetry(() => fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000",
      "X-Title": "Change Control",
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      temperature: 0.0,
      top_p: 0.1,
      top_k: 1,
      max_tokens: MAX_TOKENS,
      messages: [{ role: "user", content }],
    }),
  }), "openrouter");

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `OpenRouter failed (${res.status})`);

  const msg = data?.choices?.[0]?.message?.content;
  const text: string =
    typeof msg === "string" ? msg
    : Array.isArray(msg) ? msg.map((p: any) => p?.text ?? "").join("")
    : "";
  if (!text) throw new Error(data?.error?.message || "OpenRouter returned empty response");
  return text;
}

// ─── Translation Prompt ───────────────────────────────────────────────────────

function buildTranslationPrompt(fileName: string, targetLanguage: string): string {
  return `You are a pharmaceutical regulatory expert and expert translator. You are given a pharmaceutical artwork PDF file.

FILE: ${fileName}
TARGET LANGUAGE FOR TRANSLATION: ${targetLanguage}

══════════════════════════════════════════
TASK — EXTRACT, CATEGORIZE, AND TRANSLATE ALL TEXT
══════════════════════════════════════════

Read the ENTIRE artwork file and extract ALL visible text. Organize the text into the following FIXED categories/sections. For each section that exists in the artwork, extract every single piece of text verbatim.

CATEGORIES:
  [SPEC TABLE: CARTON]         ← technical specification table for carton (dimensions, doc no., item code, Pantone, etc.)
  [CARTON: FRONT PANEL]        ← front face text of the carton
  [CARTON: BACK PANEL]         ← back face text of the carton
  [CARTON: ALL SIDES]          ← ALL side panels + spine + top + bottom MERGED into one block
  [SPEC TABLE: FOIL/LABEL]     ← technical spec table for foil/label/blister (if present)
  [FOIL / LABEL]               ← foil strip / blister / primary label text (if present)
  [SPEC TABLE: PACKING INSERT] ← packing insert header/spec table (if present)
  [PACKING INSERT: BODY]       ← packing insert full body text (if present)
  [BARCODE / QR]               ← any barcode numbers, QR code references
  [REGULATORY MARKS]           ← regulatory symbols, CE marks, recycling symbols descriptions
  [OTHER]                      ← any text that doesn't fit the above categories

EXTRACTION RULES:
1. VERBATIM — read every character exactly as printed. Do NOT rephrase or guess.
2. MERGE SIDE PANELS — all carton side faces go under [CARTON: ALL SIDES].
3. NO COLOR SWATCHES — extract the "Pantone No." text row from spec tables but NOT color blocks/squares.
4. ITEM CODES — read alphanumeric codes exactly as printed (O vs 0 can look similar — read as printed).
5. UNREADABLE — if you genuinely cannot read a section, note it as [UNREADABLE: location].
6. NOT PRESENT — if a section does not exist, note it as [NOT PRESENT].
7. ALL LANGUAGES — extract text in ALL languages exactly as written.

══════════════════════════════════════════
TRANSLATION RULES
══════════════════════════════════════════

After extracting all text:

1. IDENTIFY the language of each text block. If the text is already in ${targetLanguage}, keep it as-is.
2. TRANSLATE all text that is NOT in ${targetLanguage} into ${targetLanguage}.
3. For MIXED-LANGUAGE text (e.g., a sentence with both English and Arabic), translate only the non-${targetLanguage} portions.
4. PRESERVE all numbers, codes, item numbers, document numbers, registration numbers, barcodes, and Pantone references exactly as-is — do NOT translate these.
5. PRESERVE all brand names, product names, and company names exactly as-is.
6. PHARMACEUTICAL ACCURACY — use correct pharmaceutical/medical terminology in translations.
7. For each translated block, note the ORIGINAL LANGUAGE in parentheses.

══════════════════════════════════════════
OUTPUT FORMAT — HTML
══════════════════════════════════════════

Output a single, well-structured HTML document. ALL styling must be INLINE (no <style> tags, no external CSS).

The HTML structure must be:

1. A HEADER section with:
   - File name
   - Total sections found
   - Languages detected

2. For EACH category that exists, output a SECTION containing:
   a. A section header with the category name
   b. A two-column table:
      - Column 1: "Original Text" — the verbatim extracted text
      - Column 2: "Translated (${targetLanguage})" — the translated text
      - If the original is already in ${targetLanguage}, the translated column should show "— Same as original —"
   c. A small label under the section indicating the detected source language(s)

3. A FOOTER with:
   - Summary of languages detected
   - Total text blocks translated
   - Note: "AI-generated translation — verify with qualified translator before regulatory submission"

USE THIS EXACT HTML TEMPLATE STRUCTURE:

<div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 960px; margin: 0 auto; color: #1a1523;">

  <!-- Header -->
  <div style="background: linear-gradient(135deg, #6c47ff 0%, #8a6bff 100%); border-radius: 12px; padding: 24px 28px; margin-bottom: 24px; color: #fff;">
    <div style="font-size: 11px; opacity: 0.7; letter-spacing: 0.1em; text-transform: uppercase; margin-bottom: 4px;">Artwork Translation Report</div>
    <div style="font-size: 20px; font-weight: 700;">FILE_NAME_HERE</div>
    <div style="display: flex; gap: 16px; margin-top: 12px; font-size: 12px; opacity: 0.85;">
      <span>📄 Sections: COUNT</span>
      <span>🌐 Languages: LANGUAGES_LIST</span>
      <span>🔄 Target: ${targetLanguage}</span>
    </div>
  </div>

  <!-- For EACH category section -->
  <div style="background: #fff; border: 1px solid #e8e4ff; border-radius: 12px; margin-bottom: 16px; overflow: hidden; box-shadow: 0 1px 3px rgba(108,71,255,0.08);">
    <div style="background: linear-gradient(135deg, #f0ecff 0%, #fff 100%); padding: 12px 20px; border-bottom: 1px solid #e8e4ff;">
      <span style="font-weight: 700; font-size: 14px; color: #6c47ff;">[CATEGORY NAME]</span>
      <span style="float: right; font-size: 11px; color: #6b6882; font-weight: 500;">Source: LANGUAGE_NAME</span>
    </div>
    <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
      <tr style="background: #f8f7ff;">
        <th style="padding: 10px 16px; text-align: left; font-weight: 600; color: #6b6882; border-bottom: 1px solid #e8e4ff; width: 50%;">Original Text</th>
        <th style="padding: 10px 16px; text-align: left; font-weight: 600; color: #6b6882; border-bottom: 1px solid #e8e4ff; width: 50%;">Translated (${targetLanguage})</th>
      </tr>
      <!-- One row per text block -->
      <tr>
        <td style="padding: 10px 16px; border-bottom: 1px solid #f0ecff; vertical-align: top; line-height: 1.6;">ORIGINAL_TEXT_HERE</td>
        <td style="padding: 10px 16px; border-bottom: 1px solid #f0ecff; vertical-align: top; line-height: 1.6;">TRANSLATED_TEXT_HERE</td>
      </tr>
    </table>
  </div>
  <!-- End of section -->

  <!-- Footer -->
  <div style="background: #f8f7ff; border: 1px solid #e8e4ff; border-radius: 10px; padding: 16px 20px; margin-top: 8px; font-size: 12px; color: #6b6882;">
    <div style="display: flex; gap: 20px; margin-bottom: 8px;">
      <span><strong>Languages Detected:</strong> LANGUAGES</span>
      <span><strong>Sections Translated:</strong> COUNT</span>
    </div>
    <div style="font-style: italic; color: #a09cb8; font-size: 11px;">⚠️ AI-generated translation — verify with a qualified translator before regulatory submission.</div>
  </div>
</div>

CRITICAL RULES:
- ALL styling INLINE only. NO <style> tags.
- Use <br> to separate lines within table cells.
- Output raw HTML only — no markdown, no code fences.
- Preserve ALL original text verbatim in the "Original Text" column.
- Be extremely accurate with pharmaceutical terminology.
- If a section is [NOT PRESENT], do NOT include it in the output.
- DO NOT invent or fabricate any text. Only extract what is actually visible.

Now read the file and produce the translation report.`.trim();
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(req: Request) {
  const sessionId = randomUUID().slice(0, 8);
  const log = createLogger(`translate-${sessionId}`);

  log.info(`=== Translation session ${sessionId} started at ${new Date().toISOString()} ===`);

  try {
    // 1. Parse form
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const targetLanguage = (formData.get("targetLanguage") as string) || "English";

    if (!file) {
      log.error("Missing file");
      return NextResponse.json({ error: "Missing file" }, { status: 400 });
    }

    log.info(`file: "${file.name}" | ${(file.size / 1024 / 1024).toFixed(2)} MB`);
    log.info(`target language: ${targetLanguage}`);

    // 2. Encode file inline (no upload step on OpenRouter)
    log.info("Encoding file for OpenRouter…");
    const filePart = await fileToPart(file);

    // 3. Single OpenRouter call — prompt + file
    log.info(`Running translation call via OpenRouter (${OPENROUTER_MODEL})…`);
    const t = Date.now();
    const rawResult = await callOpenRouter([
      { type: "text", text: buildTranslationPrompt(file.name, targetLanguage) },
      filePart,
    ]);
    log.info(`OpenRouter call done in ${((Date.now() - t) / 1000).toFixed(1)}s`);

    // 4. Clean up result — strip markdown fences if any
    const translationHtml = rawResult
      .replace(/```html/gi, "")
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();

    log.info(`\n${"─".repeat(60)}\nTRANSLATION RESULT\n${"─".repeat(60)}\n${translationHtml.slice(0, 500)}…\n${"─".repeat(60)}`);
    log.info(`=== Translation session ${sessionId} complete ===`);

    return NextResponse.json({
      translation: translationHtml,
      fileName: file.name,
      targetLanguage,
      fileUri: null,
    });
  } catch (err: any) {
    log.error(`Fatal: ${err?.message || err}`);
    console.error("[translate]", err);
    return NextResponse.json({ error: err?.message || "Internal server error" }, { status: 500 });
  }
}
