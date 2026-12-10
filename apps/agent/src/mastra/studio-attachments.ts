function isRemote(value: unknown): boolean {
  const url = value instanceof URL ? value : typeof value === 'string' ? URL.parse(value) : null;
  return url !== null && url.protocol !== 'data:';
}

function isRemotePayload(value: unknown): boolean {
  if (value && typeof value === 'object' && 'type' in value) {
    if (value.type === 'url' && 'url' in value) return isRemote(value.url);
    if (value.type === 'data' && 'data' in value) return isRemote(value.data);
  }
  return isRemote(value);
}

/** Check the file fields Mastra accepts in UI, model and durable signal messages.
 * Text can still contain links; only attachment payloads are interpreted as URLs. */
export function hasRemoteStudioAttachment(messages: unknown): boolean {
  const pending = [messages];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const child of value) pending.push(child);
      continue;
    }
    const part = value as Record<string, unknown>;
    if (
      (part.type === 'file' || part.type === 'image') &&
      (isRemote(part.url) || isRemotePayload(part.data) || isRemotePayload(part.image))
    )
      return true;
    if (
      Array.isArray(part.experimental_attachments) &&
      part.experimental_attachments.some((attachment) => isRemote(attachment?.url))
    )
      return true;
    pending.push(part.content, part.contents, part.parts);
  }
  return false;
}
