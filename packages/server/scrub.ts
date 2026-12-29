const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[A-Za-z0-9._-]{12,}['"]?/gi,
]

export function scrubSecrets(text: string, extraSecrets: string[] = []): string {
  let clean = text
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      clean = clean.split(secret).join('[REDACTED]')
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]')
  }
  return clean
}

/**
 * Truncate a JS string to at most `maxChars` UTF-16 code units without ever
 * splitting a UTF-16 surrogate pair (e.g. emoji / CJK Extension B).
 */
export function sliceSafeChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}
