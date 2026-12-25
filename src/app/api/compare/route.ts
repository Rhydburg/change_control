// POST multipart: file1, file2 (two whole artwork files). Returns { comparison, urls }.
// Old "send the whole PDF" method, kept under its own URL: /api/compare-files
// The text-based flow uses /api/compare (JSON) instead. Not used by the home page.
/* eslint-disable @typescript-eslint/no-explicit-any */
export const runtime = "nodejs";
export const maxDuration = 300;

import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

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

// Initialize Supabase client
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!
);

export async function POST(req: Request) {
  try {
    const formData = await req.formData();
    const file1 = formData.get("file1") as File;
    const file2 = formData.get("file2") as File;

    if (!file1 || !file2) {
      return NextResponse.json({ error: "Missing files" }, { status: 400 });
    }

    // Upload both files to Supabase Storage
    const urls: string[] = [];
    for (const file of [file1, file2]) {
      const fileName = `${Date.now()}-${file.name}`;
      const { data, error } = await supabase.storage
        .from("artworks") // your Supabase bucket name
        .upload(fileName, file);

      if (error) {
        console.log(error);
        throw error;
      }

      const {
        data: { publicUrl },
      } = supabase.storage.from("artworks").getPublicUrl(data.path);
      urls.push(publicUrl);
    }

    // Send both files to the model via OpenRouter (inline base64, no upload step)
    const [part1, part2] = await Promise.all([fileToPart(file1), fileToPart(file2)]);

    const response = await callOpenRouter([
      {
        type: "text",
        text: "Extract data from these pharmaceutical artworks. No response from training data, no metaData. Only get data from what's inside the files in HTML format only",
      },
      part1,
      part2,
    ]);

    const comparison = response
      .replace(/```html/gi, "")
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();

    if (!comparison) throw new Error("No response from model");

    return NextResponse.json({ comparison, urls });
  } catch (error: any) {
    console.log(error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
