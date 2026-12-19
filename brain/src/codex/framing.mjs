import { BrainError } from '../errors.mjs';

const DEFAULT_MAX_LINE_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeFrameError(reason, message) {
  const err = new BrainError('provider_unavailable', message, 502, false);
  err.frameReason = reason;
  return err;
}

function decodeLineBytes(lineBytes) {
  let slice = lineBytes;
  if (slice.byteLength > 0 && slice[slice.byteLength - 1] === CR_BYTE) {
    slice = slice.subarray(0, slice.byteLength - 1);
  }
  let text;
  try {
    text = STRICT_UTF8_DECODER.decode(slice);
  } catch {
    throw makeFrameError('invalid_utf8', 'Upstream frame contained invalid UTF-8.');
  }
  if (text.trim().length === 0) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeFrameError('malformed_json', 'Upstream frame contained malformed JSON.');
  }
  if (!isPlainObject(parsed)) {
    throw makeFrameError('non_object', 'Upstream frame must be a JSON object.');
  }
  return parsed;
}

function toBufferChunk(chunk) {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, 'utf8');
  }
  throw makeFrameError('invalid_chunk', 'Transport chunk must be a Buffer, Uint8Array, or string.');
}

/**
 * Bounded byte-level JSONL frame decoder.
 *
 * Handles arbitrary chunk splits across multi-byte UTF-8 sequences and CRLF,
 * enforces maxLineBytes BEFORE decoding, rejects invalid UTF-8, malformed JSON,
 * non-object JSON values, and incomplete final lines on finish().
 */
export function createJsonlFrameDecoder({
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new TypeError('maxLineBytes must be a positive safe integer.');
  }

  let pendingChunks = [];
  let pendingBytes = 0;
  let failed = false;

  const resetBuffer = () => {
    pendingChunks = [];
    pendingBytes = 0;
  };

  const checkPendingBound = (bufferedLength) => {
    // Allow one extra byte only in case the byte immediately before \n is \r.
    if (bufferedLength > maxLineBytes + 1) {
      failed = true;
      resetBuffer();
      throw makeFrameError(
        'oversize_frame',
        `Upstream frame exceeded the ${maxLineBytes}-byte limit.`,
      );
    }
    if (bufferedLength === maxLineBytes + 1) {
      const combined = pendingChunks.length === 1
        ? pendingChunks[0]
        : Buffer.concat(pendingChunks, bufferedLength);
      pendingChunks = [combined];
      if (combined[combined.byteLength - 1] !== CR_BYTE) {
        failed = true;
        resetBuffer();
        throw makeFrameError(
          'oversize_frame',
          `Upstream frame exceeded the ${maxLineBytes}-byte limit.`,
        );
      }
    }
  };

  const takeLineBytes = (segment) => {
    let full;
    if (pendingBytes === 0) {
      full = segment;
    } else {
      full = Buffer.concat([...pendingChunks, segment], pendingBytes + segment.byteLength);
      resetBuffer();
    }
    const effectiveLength = full.byteLength > 0 && full[full.byteLength - 1] === CR_BYTE
      ? full.byteLength - 1
      : full.byteLength;
    if (effectiveLength > maxLineBytes) {
      failed = true;
      throw makeFrameError(
        'oversize_frame',
        `Upstream frame exceeded the ${maxLineBytes}-byte limit.`,
      );
    }
    return full;
  };

  return {
    push(chunk) {
      if (failed) {
        return [];
      }
      const buf = toBufferChunk(chunk);
      const messages = [];
      let offset = 0;

      while (offset < buf.byteLength) {
        const nlIndex = buf.indexOf(NEWLINE_BYTE, offset);
        if (nlIndex === -1) {
          const tail = buf.subarray(offset);
          if (pendingBytes + tail.byteLength > maxLineBytes + 1) {
            failed = true;
            resetBuffer();
            throw makeFrameError(
              'oversize_frame',
              `Upstream frame exceeded the ${maxLineBytes}-byte limit.`,
            );
          }
          pendingChunks.push(tail);
          pendingBytes += tail.byteLength;
          checkPendingBound(pendingBytes);
          break;
        }

        const segment = buf.subarray(offset, nlIndex);
        if (pendingBytes + segment.byteLength > maxLineBytes + 1) {
          failed = true;
          resetBuffer();
          throw makeFrameError(
            'oversize_frame',
            `Upstream frame exceeded the ${maxLineBytes}-byte limit.`,
          );
        }
        const lineBytes = takeLineBytes(segment);
        offset = nlIndex + 1;

        try {
          const parsed = decodeLineBytes(lineBytes);
          if (parsed !== null) {
            messages.push(parsed);
          }
        } catch (err) {
          failed = true;
          resetBuffer();
          throw err;
        }
      }

      return messages;
    },

    finish() {
      if (failed) {
        return [];
      }
      if (pendingBytes === 0) {
        return [];
      }
      const remainder = pendingChunks.length === 1
        ? pendingChunks[0]
        : Buffer.concat(pendingChunks, pendingBytes);
      resetBuffer();

      if (remainder.byteLength > 0) {
        // Check if remainder is purely whitespace or truly a partial frame.
        let isWhitespaceOnly = true;
        for (let i = 0; i < remainder.byteLength; i += 1) {
          const b = remainder[i];
          if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
            isWhitespaceOnly = false;
            break;
          }
        }
        if (!isWhitespaceOnly) {
          failed = true;
          throw makeFrameError(
            'partial_frame',
            'Upstream stream ended with an incomplete JSONL frame.',
          );
        }
      }
      return [];
    },

    reset() {
      resetBuffer();
      failed = false;
    },
  };
}

/**
 * Encodes a plain JSON object as a single bounded LF-terminated JSONL frame.
 */
export function encodeJsonlFrame(message, maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
  if (!isPlainObject(message)) {
    throw new BrainError(
      'invalid_request',
      'Outbound JSONL frame must be a plain object.',
      400,
      false,
    );
  }
  const encoded = JSON.stringify(message);
  if (typeof encoded !== 'string') {
    throw new BrainError(
      'invalid_request',
      'Outbound JSONL frame could not be serialized.',
      400,
      false,
    );
  }
  const byteLength = Buffer.byteLength(encoded, 'utf8');
  if (byteLength > maxLineBytes) {
    throw new BrainError(
      'history_limit_exceeded',
      `Outbound frame exceeded the ${maxLineBytes}-byte limit.`,
      400,
      false,
    );
  }
  return `${encoded}\n`;
}
