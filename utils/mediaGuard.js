// The url / directPath inside an incoming media message are written by the sender.
// A crafted message could point them at some other server (or an internal address) and
// make the bot fetch it. Only addresses on WhatsApp's own media hosts are accepted here.

const WHATSAPP_MEDIA_HOST = /(^|\.)whatsapp\.net$/i

export function isTrustedMediaUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' &&
      !parsed.port &&
      !parsed.username &&
      !parsed.password &&
      WHATSAPP_MEDIA_HOST.test(parsed.hostname)
  } catch {
    return false
  }
}

export function isValidDirectPath(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !/[\\\s]/.test(path)
}

// Returns the safe { url, directPath } to download from, or null if the message
// has nothing usable or points anywhere other than WhatsApp.
export function getTrustedMediaSource(media) {
  if (!media) return null
  if (media.url && !isTrustedMediaUrl(media.url)) return null
  if (media.directPath && !isValidDirectPath(media.directPath)) return null
  if (!media.url && !media.directPath) return null
  return { url: media.url || undefined, directPath: media.directPath || undefined }
}
