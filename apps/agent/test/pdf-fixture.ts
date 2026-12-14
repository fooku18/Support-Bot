export function pdfWithPages(pages: number, count: number = pages): Buffer {
  const ids = Array.from({ length: pages }, (_, i) => i + 3);
  const kids = ids.map((id) => `${id} 0 R`).join(' ');
  const objects = ids
    .map((id) => `${id} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >> endobj\n`)
    .join('');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids}] /Count ${count} >> endobj\n${objects}trailer << /Root 1 0 R >>\n%%EOF\n`,
  );
}
