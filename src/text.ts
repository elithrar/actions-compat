export function utf8Prefix(value: string, maxBytes: number): string {
  return decodeUtf8Prefix(new TextEncoder().encode(value), maxBytes);
}

export function decodeUtf8Prefix(value: Uint8Array, maxBytes: number): string {
  if (value.byteLength <= maxBytes) {
    return new TextDecoder().decode(value);
  }
  let end = Math.max(0, maxBytes);
  while (end > 0 && isContinuationByte(value[end]!)) {
    end -= 1;
  }
  return new TextDecoder().decode(value.slice(0, end));
}

export function decodeUtf8Tail(value: Uint8Array, maxBytes: number): string {
  if (value.byteLength <= maxBytes) {
    return new TextDecoder().decode(value);
  }
  let start = value.byteLength - Math.max(0, maxBytes);
  while (start < value.byteLength && isContinuationByte(value[start]!)) {
    start += 1;
  }
  return new TextDecoder().decode(value.slice(start));
}

function isContinuationByte(value: number): boolean {
  return (value & 0xc0) === 0x80;
}
