// Needs poppler-utils (pdfinfo, pdftoppm) on the server.
import { execFile } from "child_process";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { promisify } from "util";

const run = promisify(execFile);
const DPI = Number(process.env.RENDER_DPI ?? 300);
const TILE = 2000;
const OVERLAP = 200;
const MAX_TILES = 60; // per page
const TILE_PARALLEL = Number(process.env.RENDER_PARALLEL ?? 3); // tiles rendered at once

export type PageImages = { overview: Buffer; tiles: Buffer[] };

const starts = (size: number) => {
  const out = [0];
  while (out[out.length - 1] + TILE < size) out.push(out[out.length - 1] + TILE - OVERLAP);
  return out;
};

export async function renderPdf(pdf: Buffer): Promise<PageImages[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "art-"));
  try {
    const src = path.join(dir, "in.pdf");
    await writeFile(src, pdf);
    const { stdout } = await run("pdfinfo", ["-f", "1", "-l", "200", src]);
    const sizes = [...stdout.matchAll(/Page\s+(\d+) size:\s+([\d.]+) x ([\d.]+)/g)];
    const rots = new Map([...stdout.matchAll(/Page\s+(\d+) rot:\s+(\d+)/g)].map((m) => [m[1], Number(m[2])]));

    const pages: PageImages[] = [];
    for (const [, n, a, b] of sizes) {
      const turned = (rots.get(n) ?? 0) % 180 !== 0;
      const [wPt, hPt] = turned ? [Number(b), Number(a)] : [Number(a), Number(b)];

      let dpi = DPI;
      const grid = () => [starts(Math.ceil((wPt / 72) * dpi)), starts(Math.ceil((hPt / 72) * dpi))];
      let [xs, ys] = grid();
      while (xs.length * ys.length > MAX_TILES) { dpi = Math.floor(dpi * 0.9); [xs, ys] = grid(); }

      const shoot = async (name: string, extra: string[]) => {
        const out = path.join(dir, name);
        await run("pdftoppm", ["-f", n, "-l", n, "-singlefile", "-jpeg", "-jpegopt", "quality=92", ...extra, src, out]);
        return readFile(`${out}.jpg`);
      };

      const overview = await shoot(`p${n}-full`, ["-scale-to", "2000"]);
      const coords = ys.flatMap((y) => xs.map((x) => [x, y] as const));
      const tiles: Buffer[] = [];
      for (let k = 0; k < coords.length; k += TILE_PARALLEL) {
        tiles.push(...await Promise.all(coords.slice(k, k + TILE_PARALLEL).map(([x, y]) =>
          shoot(`p${n}-${x}-${y}`,
            ["-r", String(dpi), "-x", String(x), "-y", String(y), "-W", String(TILE), "-H", String(TILE)]))));
      }
      pages.push({ overview, tiles });
    }
    if (!pages.length) throw new Error("Could not read any page from this PDF");
    return pages;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
