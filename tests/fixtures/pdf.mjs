export function tallPdf(pageCount) {
  const pages = Array.from({ length: pageCount }, (_, index) => {
    const width = index === pageCount - 1 ? 540 : 720;
    const color = index === pageCount - 1 ? '0 0 1' : '1 0 0';
    const stream = `${color} rg\n0 0 ${width} 1134 re f\n`;
    return { width, stream };
  });
  return pdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pageCount} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] >>`,
    ...pages.flatMap(({ width, stream }, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 1134] /Resources << >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    ]),
  ]);
}

export function pdfFromObjects(objects) {
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0');
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${offset} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
