import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import http from 'http';
import { createSafeLookup, isBlockedAddress, safeGetText, validateUrlShape } from '../../src/lib/safeFetch';
import { declaredZipUncompressedSize, parseDocumentInSandbox, runInSandbox } from '../../src/lib/sandboxedParse';

describe('isBlockedAddress (PF-01)', () => {
  const blocked = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0',
    '100.64.0.1', '100.127.255.255', '198.18.0.1', '198.19.255.255', '192.0.0.8', '192.0.2.1', '198.51.100.9', '203.0.113.9',
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fec0::1', 'ff02::1', '64:ff9b::7f00:1', '2001:db8::1', '2002::1', '100::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '[::1]', 'fe80::1%eth0', 'not-an-ip',
  ];
  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'];
  it.each(blocked)('blocks %s', (a) => expect(isBlockedAddress(a)).toBe(true));
  it.each(allowed)('allows %s', (a) => expect(isBlockedAddress(a)).toBe(false));
});

describe('validateUrlShape', () => {
  it('rejects bad schemes, credentials, odd ports and private IP literals', () => {
    for (const u of ['file:///etc/passwd', 'gopher://x/', 'http://user:pw@example.com/', 'http://example.com:6379/', 'http://127.0.0.1/', 'http://[::]/', 'http://0.0.0.0/', 'http://100.64.0.1/', 'http://[::ffff:127.0.0.1]/', 'nonsense']) {
      expect(() => validateUrlShape(u), u).toThrow();
    }
    expect(validateUrlShape('https://example.com/a').hostname).toBe('example.com');
  });
});

describe('connect-time lookup pinning (PF-01 rebinding window)', () => {
  it('refuses if ANY resolved record is private, and returns the validated address otherwise', async () => {
    const ok = createSafeLookup((_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]));
    await new Promise<void>((res, rej) => ok('x.test', {}, (e: Error | null, a: string) => (e ? rej(e) : (expect(a).toBe('93.184.216.34'), res()))));

    const mixed = createSafeLookup((_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]));
    const err = await new Promise<any>((res) => mixed('x.test', {}, (e: Error) => res(e)));
    expect(err.code).toBe('EBLOCKEDADDRESS');

    const all = await new Promise<any>((res) => ok('x.test', { all: true }, (e: Error | null, a: unknown) => res(a)));
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('the real fetch path blocks a hostname that resolves to loopback (no connection is made)', async () => {
    let hit = false;
    const server = http.createServer((_q, r) => {
      hit = true;
      r.end('secret');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      // "localhost" resolves to loopback; port 80 is used so the shape check passes and the LOOKUP is what stops it.
      await expect(safeGetText('http://localhost/')).rejects.toMatchObject({ status: 400 });
      expect(hit).toBe(false);
    } finally {
      server.close();
    }
  });

  it('a hostname whose DNS answer is private is refused at connect time', async () => {
    const lookup = createSafeLookup((_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    await expect(safeGetText('http://rebind.test/', { lookup })).rejects.toMatchObject({ status: 400 });
  });
});

describe('sandboxed document parsing (PF-08)', () => {
  it('kills a runaway parse at the timeout', async () => {
    const started = Date.now();
    await expect(runInSandbox('while(true){}', {}, { timeoutMs: 300 })).rejects.toThrow(/too long/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('kills a parse that exhausts its memory budget without touching the host process', async () => {
    const heapBefore = process.memoryUsage().heapUsed;
    await expect(
      runInSandbox('const a=[]; while(true){ a.push(new Array(1e5).fill("x".repeat(100))); }', {}, { maxHeapMb: 64, timeoutMs: 10_000 })
    ).rejects.toThrow();
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(150 * 1024 * 1024);
  });

  it('extracts text from a real DOCX', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello buyer persona</w:t></w:r></w:p></w:body></w:document>');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    expect(declaredZipUncompressedSize(buf)).toBeGreaterThan(0);
    await expect(parseDocumentInSandbox('docx', buf, 1000)).resolves.toContain('Hello buyer persona');
  });

  it('rejects a zip whose directory declares an enormous uncompressed size, before inflating anything', async () => {
    const zip = new JSZip();
    zip.file('big.xml', Buffer.alloc(60 * 1024 * 1024, 0x61)); // compresses to ~60 KB
    const bomb = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    await expect(parseDocumentInSandbox('docx', bomb, 1000)).rejects.toThrow(/too large/);
  });

  it('rejects garbage as PDF/DOCX with a clean error', async () => {
    await expect(parseDocumentInSandbox('pdf', Buffer.from('%PDF-1.4 nonsense'), 1000)).rejects.toThrow(/could not be read/);
    await expect(parseDocumentInSandbox('docx', Buffer.from('PK\x03\x04 nope'), 1000)).rejects.toThrow();
  });
});
