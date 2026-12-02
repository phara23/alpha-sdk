const ERROR_SNIPPET_LENGTH = 200;
const ERROR_BODY_MAX_BYTES = 4_096;
const ERROR_BODY_TIMEOUT_MS = 500;

const readErrorBody = async (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const buffer = new Uint8Array(ERROR_BODY_MAX_BYTES);
  const expiresAt = performance.now() + ERROR_BODY_TIMEOUT_MS;
  let size = 0;
  let timedOut = false;
  const cancelRead = () => {
    // The underlying stream's cancellation can also stall.
    void reader.cancel().catch(() => {});
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    cancelRead();
  }, ERROR_BODY_TIMEOUT_MS);

  try {
    while (size < buffer.length) {
      const { done, value } = await reader.read();
      if (timedOut || performance.now() >= expiresAt) return undefined;
      if (done) break;

      const chunk = value.subarray(0, buffer.length - size);
      buffer.set(chunk, size);
      size += chunk.length;
    }

    const capped = size === buffer.length;
    const text = new TextDecoder().decode(buffer.subarray(0, size), { stream: capped });
    return { text, capped };
  } finally {
    clearTimeout(timeout);
    if (!timedOut) cancelRead();
    reader.releaseLock();
  }
};

const redact = (text: string, pattern: RegExp, end = text.length): string => {
  let result = '';
  let offset = 0;

  for (const match of text.matchAll(pattern)) {
    if (match.index >= end) break;
    result += `${text.slice(offset, match.index)}[redacted]`;
    offset = match.index + match[0].length;
  }

  return result + text.slice(offset, end);
};

export const createApiPageError = async (
  response: Response,
  path: string,
  page: number,
  apiKey: string,
): Promise<Error> => {
  const keyForms = [apiKey, apiKey.trim()];
  const secrets = [...new Set([...keyForms, ...keyForms.map(encodeURIComponent)])]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const escaped = secrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(escaped.join('|') || '(?!)', 'g');

  const preview = response.body ? await readErrorBody(response.body).catch(() => undefined) : undefined;
  let snippet = '';
  if (preview) {
    // Keep the tail of a capped read as lookahead for keys crossing the preview boundary.
    const lookahead = preview.capped ? (secrets[0]?.length ?? 0) : 0;
    const end = Math.max(0, preview.text.length - lookahead);
    snippet = redact(preview.text, pattern, end).trim().slice(0, ERROR_SNIPPET_LENGTH);
  }

  const statusText = redact(response.statusText, pattern);
  const status = `${response.status} ${statusText}`.trimEnd();
  return new Error(`Alpha API error ${status} on ${path} (page ${page})${snippet ? `: ${snippet}` : ''}`);
};
