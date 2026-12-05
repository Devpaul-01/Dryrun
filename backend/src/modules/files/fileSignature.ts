/**
 * AUDIT FIX (PF-06): the declared MIME type comes from the client. Before a file is parsed, its first
 * bytes must agree with what it claims to be, so a renamed executable or a zip bomb posing as a PDF
 * never reaches a parser.
 */
export function matchesDeclaredType(buffer: Buffer, mimeType: string): boolean {
  const startsWith = (...bytes: number[]) => bytes.every((b, i) => buffer[i] === b);
  switch (mimeType) {
    case 'application/pdf':
      // Readers tolerate a little junk before the header; the spec allows it within the first 1024 bytes.
      return buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return startsWith(0x50, 0x4b, 0x03, 0x04);
    case 'image/png':
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/jpeg':
      return startsWith(0xff, 0xd8, 0xff);
    case 'text/plain':
      // No NUL bytes in the first 8 KB: real text has none, binaries nearly always do.
      return !buffer.subarray(0, 8192).includes(0);
    default:
      return false;
  }
}
