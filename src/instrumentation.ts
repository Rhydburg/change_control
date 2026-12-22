/**
 * Keep-alive for Railway Serverless (App Sleeping).
 *
 * Railway puts a service to sleep when it sends no outbound traffic for
 * ~10 minutes. This pings the app's own PUBLIC url every 4 minutes, which
 * counts as outbound traffic and keeps the container awake.
 *
 * Only runs in production on Railway. Does nothing locally.
 * Turn it off at any time by setting KEEP_ALIVE=false in Railway Variables.
 */

const INTERVAL_MS = 4 * 60 * 1000; // 4 minutes

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.KEEP_ALIVE === "false") return;

  const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
  const baseUrl = domain
    ? `https://${domain}`
    : process.env.NEXT_PUBLIC_SITE_URL;

  if (!baseUrl) {
    console.warn("[keep-alive] No public URL found, skipping.");
    return;
  }

  const url = `${baseUrl.replace(/\/$/, "")}/api/health`;
  console.log(`[keep-alive] Pinging ${url} every ${INTERVAL_MS / 60000} min`);

  const ping = async () => {
    try {
      const res = await fetch(url, { cache: "no-store" });
      console.log(`[keep-alive] ${new Date().toISOString()} -> ${res.status}`);
    } catch (err) {
      console.warn("[keep-alive] ping failed:", err instanceof Error ? err.message : err);
    }
  };

  setTimeout(ping, 30_000); // first ping 30s after start
  setInterval(ping, INTERVAL_MS);
}
