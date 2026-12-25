// Browser side: replaces your current fetch call.
async function call(url: string, init: RequestInit) {
  const res = await fetch(url, init);
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data;
}

export async function compareArtworks(file1: File, file2: File, onStatus: (s: string) => void = () => {}) {
  const extract = (f: File) => {
    const body = new FormData();
    body.append("file", f);
    return call("/api/ocr-extract", { method: "POST", body });
  };
  onStatus("Reading first artwork…");
  const a = await extract(file1);
  onStatus("Reading second artwork…");
  const b = await extract(file2);
  onStatus("Comparing…");
  return call("/api/ocr-compare", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text1: a.text, text2: b.text, fileName1: a.fileName, fileName2: b.fileName }),
  }) as Promise<{ comparison: string; summary: { total: number; needsCheck: number } }>;
}
