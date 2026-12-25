export const MODEL = process.env.OPENROUTER_MODEL ?? "google/gemini-3.1-pro-preview";

export type Part =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export async function askModel(content: Part[], json = false, effort?: string): Promise<string> {
  const key = process.env.OPENROUTER_API_KEY?.trim();
  if (!key) throw new Error("OPENROUTER_API_KEY is not set");

  const body = JSON.stringify({
    model: MODEL,
    max_tokens: Number(process.env.OPENROUTER_MAX_TOKENS ?? 60000),
    reasoning: { effort: effort ?? process.env.OPENROUTER_REASONING ?? "high" },
    ...(json ? { response_format: { type: "json_object" } } : {}),
    messages: [{ role: "user", content }],
  });

  for (let attempt = 1; ; attempt++) {
    let retryable = true;
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "Change Control" },
        body,
        signal: AbortSignal.timeout(Number(process.env.OPENROUTER_TIMEOUT_MS ?? 600000)),
      });
      const raw = await res.text();
      let data: any;
      try { data = JSON.parse(raw); }
      catch { throw new Error(`HTTP ${res.status}: non-JSON reply`); }

      if (!res.ok || data.error) {
        const code = res.ok ? Number(data.error?.code) : res.status;
        retryable = [408, 429, 500, 502, 503].includes(code);
        throw new Error(`HTTP ${code}: ${data.error?.message ?? "OpenRouter failed"}`);
      }
      const choice = data.choices?.[0];
      if (choice?.finish_reason === "length") { retryable = false; throw new Error("Model output was cut off"); }
      if (!choice?.message?.content) throw new Error("Empty model response");
      return choice.message.content as string;
    } catch (err: any) {
      if (err?.name === "TimeoutError" || !retryable || attempt >= 3) throw err;
      console.warn(`[openrouter] attempt ${attempt} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}
