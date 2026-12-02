export interface FileReviewOrigin {
  sessionId: string | null;
  provider: string;
}

/** Undefined identifies a legacy receipt. Null identifies an incomplete or malformed tagged receipt. */
export function readFileReviewReceipt(data: Record<string, unknown>):
  (FileReviewOrigin & { ledgerKeys: string[] }) | null | undefined {
  if (!Object.hasOwn(data, 'sessionId') && !Object.hasOwn(data, 'provider') && !Object.hasOwn(data, 'ledgerKeys')) {
    return undefined;
  }
  const { sessionId, provider, ledgerKeys } = data;
  if ((sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim()))
    || typeof provider !== 'string' || !provider.trim()
    || !Array.isArray(ledgerKeys)
    || !ledgerKeys.every((key): key is string => typeof key === 'string' && key.trim().length > 0)) {
    return null;
  }
  return { sessionId, provider, ledgerKeys };
}
