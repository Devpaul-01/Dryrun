import { createLogger } from '../../config/logger';
import { env } from '../../config/env';
import { safeGetText } from '../../lib/safeFetch';
import { parseDocumentInSandbox } from '../../lib/sandboxedParse';
import { gatewayChat, isGatewayConfigured } from '../ai/providers/gateway.provider';

const log = createLogger('extraction-service');
const MAX_EXTRACTED_CHARS = 20000; // same cap as pasted-text sources, bounds prompt-stuffing risk

export async function extractTextFromPdf(buffer: Buffer): Promise<string> {
  return parseDocumentInSandbox('pdf', buffer, MAX_EXTRACTED_CHARS);
}

export async function extractTextFromDocx(buffer: Buffer): Promise<string> {
  return parseDocumentInSandbox('docx', buffer, MAX_EXTRACTED_CHARS);
}

/**
 * Public-page fetch only — never anything behind a login (no authenticated-resource fetching). The
 * network-level protections (complete address blocklist enforced on the socket's own DNS lookup, port and
 * scheme limits, per-hop redirect validation, size/time bounds) live in lib/safeFetch.ts (PF-01).
 */
export async function extractTextFromUrl(url: string): Promise<string> {
  const html = await safeGetText(url);
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, MAX_EXTRACTED_CHARS);
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // matches upload.service.ts's own upload size cap — this function is never the first line of size enforcement, but never trusts a caller blindly either
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg']); // matches upload.service.ts's ALLOWED_MIME_TYPES for image/*
const OCR_TIMEOUT_MS = 30000;

/**
 * OCR/vision extraction for images (business cards, screenshots). Routed
 * through the llm-gateway's vision model chain (env.ai.gateway.visionModels)
 * via gatewayChat() directly — NOT through modules/ai/fallbackChain.ts's
 * callWithFallback(). That shared pipeline's ProviderCallOptions
 * .messages[].content is typed as a plain string everywhere
 * (promptBuilder.ts's five prompt builders all assume this), and widening
 * it to also support the array-of-content-blocks image shape would touch
 * every one of those builders for a capability only this one narrow call
 * needs. gatewayChat() accepts content parts natively, and the gateway
 * itself handles provider selection, vision-capability filtering and
 * failover, so this call still gets multi-provider resilience without the
 * per-workspace budget/usage-log layer (persona-source ingestion is a
 * minor, infrequent path — one call per uploaded image — with no
 * workspace context at this call site). Kept narrow and separate from the
 * general persona-synthesis prompt path per §19.7 — this call is scoped
 * only to OCR/extraction, never general reasoning.
 *
 * MEMORY EFFICIENCY: `buffer.toString('base64')` already produces a new
 * string (base64 is ~33% larger than the binary it encodes) — this is
 * unavoidable, since the wire format requires it. What this function
 * avoids is any FURTHER redundant copying beyond that one necessary
 * encode: the data-URL template literal is built once and passed
 * directly into the request body, never re-encoded, reformatted, or
 * held in more than one place at a time. The input buffer itself is
 * never mutated or duplicated before encoding.
 *
 * VALIDATION: re-checks size and mime type defensively even though
 * upload.service.ts already enforces both at upload time — this
 * function is called from extractPersonaSource.worker.ts with whatever
 * mime_type is stored on the uploads row, and a defensive check here
 * costs nothing and fails closed rather than sending an oversized or
 * wrong-type payload to a paid external API.
 *
 * ERROR HANDLING: OCR is explicitly best-effort (stated in this
 * function's own long-standing comment and in product UX) — a failure
 * here returns an empty string rather than throwing, so a bad/unreadable
 * image degrades the persona-source pipeline gracefully (the source is
 * still recorded, just without extracted text) rather than failing the
 * whole extraction job. This mirrors extractTextFromUrl's and
 * extractTextFromPdf's own tolerance for partial/empty results, though
 * those two let a thrown error propagate to the worker's catch block
 * (which marks the source 'extraction_failed'); this one instead
 * swallows the error and returns '' specifically because an image OCR
 * failure is far more likely to be "this image had no readable text"
 * (a normal, expected outcome) than a genuine processing failure, and
 * the worker's existing 'extraction_failed' path is written for the
 * latter, not the former.
 */
export async function extractTextFromImage(buffer: Buffer, mimeType: string = 'image/jpeg'): Promise<string> {
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
    log.warn({ mimeType }, 'extractTextFromImage: unsupported mime type, skipping OCR');
    return '';
  }
  if (buffer.length === 0) {
    log.warn('extractTextFromImage: received an empty buffer, skipping OCR');
    return '';
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    log.warn({ sizeBytes: buffer.length, maxBytes: MAX_IMAGE_BYTES }, 'extractTextFromImage: image exceeds size cap, skipping OCR');
    return '';
  }

  if (!isGatewayConfigured()) {
    log.warn('extractTextFromImage: AI gateway not configured (GATEWAY_BASE_URL / GATEWAY_API_KEY) — OCR unavailable');
    return '';
  }

  try {
    const base64Image = buffer.toString('base64');
    const dataUrl = `data:${mimeType};base64,${base64Image}`;

    const result = await gatewayChat({
      models: env.ai.gateway.visionModels,
      temperature: 0,
      maxTokens: 1000,
      timeoutMs: OCR_TIMEOUT_MS,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Extract all readable text from this image verbatim. If there is no readable text, respond with an empty string. Do not describe the image, only transcribe text present in it.',
            },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    });

    const extracted = result.content;
    return String(extracted).slice(0, MAX_EXTRACTED_CHARS);
  } catch (err) {
    // Best-effort by design (see function header) — never throw out of
    // this function; a failed OCR attempt degrades to "no extracted
    // text" rather than failing the persona-source ingestion job.
    log.warn({ err }, 'extractTextFromImage: OCR request failed, returning empty result');
    return '';
  }
}
