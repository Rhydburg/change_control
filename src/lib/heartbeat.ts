// Sends a space every 10s so proxies do not drop a long request.
// Leading spaces are valid JSON, so res.json() still works.
// The status is always 200: the client must check for `error`.
export function withHeartbeat(work: () => Promise<object>): Response {
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval>;
  let closed = false;
  const stream = new ReadableStream({
    async start(c) {
      const send = (s: string) => { if (!closed) c.enqueue(enc.encode(s)); };
      send(" ");
      timer = setInterval(() => send(" "), 10000);
      try { send(JSON.stringify(await work())); }
      catch (err: any) {
        console.error("[api]", err);
        send(JSON.stringify({ error: err?.message ?? "Internal server error" }));
      } finally {
        clearInterval(timer);
        if (!closed) { closed = true; c.close(); }
      }
    },
    cancel() { closed = true; clearInterval(timer); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
