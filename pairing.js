import moment from 'moment-timezone'
import CONFIG from './config.js'

// Pairing-code login: instead of getting a SESSION from a website, the bot asks WhatsApp for
// an 8-character code, prints it in the console, and you type it on your phone
// (WhatsApp > Linked devices > Link a device > Link with phone number instead).
// Turned on by setting PAIRING_NUMBER to your full number, digits only (e.g. 919876543210).

const MAX_ATTEMPTS = 5          // codes requested before giving up until the next restart
const MIN_GAP_MS = 30 * 1000    // never ask WhatsApp for codes faster than this
const FALLBACK_DELAY_MS = 10 * 1000

export function parsePairingNumber(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '')
  if (!digits) return { enabled: false, valid: false, digits: '' }
  // country codes never start with 0, and a full international number is 8-15 digits
  const valid = digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')
  return { enabled: true, valid, digits }
}

// A finished link stores the account identity WhatsApp signs during pairing (creds.account).
// An unfinished attempt only leaves a placeholder "me" and the pairing code behind.
// (creds.registered is not used: it is never set for sessions linked by QR.)
export function isLinked(creds) {
  return Boolean(creds?.account)
}

function formatCode(code) {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code
}

function log(title, lines) {
  const timestamp = moment().tz(CONFIG.TZ).format('DD/MM/YYYY HH:mm:ss')
  console.log(`\n[📅 ${timestamp}] [${title}]`)
  lines.forEach((line, i) => console.log(`${i === lines.length - 1 ? '└─' : '├─'} ${line}`))
  console.log('')
}

export function createPairing({
  number = CONFIG.PAIRING_NUMBER,
  maxAttempts = MAX_ATTEMPTS,
  minGapMs = MIN_GAP_MS,
  fallbackDelayMs = FALLBACK_DELAY_MS,
  now = Date.now
} = {}) {
  const parsed = parsePairingNumber(number)
  const requestedFor = new WeakSet()
  let attempts = 0
  let lastRequestAt = 0
  let linkedThisRun = false
  let gaveUp = false

  const credsOf = sock => sock?.authState?.creds

  // Clears what an unfinished attempt leaves in creds. Without this the next connection would
  // try to log in as a device WhatsApp never registered and get kicked out.
  async function prepare(state, saveCreds) {
    if (!parsed.enabled || !parsed.valid) return false
    const creds = state?.creds
    if (!creds || isLinked(creds)) return false
    if (!creds.me && !creds.pairingCode) return false
    creds.me = undefined
    creds.pairingCode = undefined
    await saveCreds()
    log('📲 PAIRING', ['Cleared an unfinished pairing attempt from the last run'])
    return true
  }

  async function request(sock) {
    if (!parsed.enabled || !parsed.valid) return
    if (requestedFor.has(sock) || isLinked(credsOf(sock)) || attempts >= maxAttempts) return
    if (sock.ws?.isOpen === false) return
    if (now() - lastRequestAt < minGapMs) return    // a later QR refresh on this socket will retry
    if (typeof sock.requestPairingCode !== 'function') {
      requestedFor.add(sock)
      log('❌ PAIRING ERROR', ['This Baileys version has no requestPairingCode, so pairing codes are not available'])
      return
    }

    requestedFor.add(sock)
    attempts++
    lastRequestAt = now()
    try {
      const code = await sock.requestPairingCode(parsed.digits)
      log('📲 PAIRING CODE', [
        `🔢 Code: ${formatCode(String(code))}`,
        `📱 Number: +${parsed.digits}`,
        '👉 On that phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead',
        `⏳ Enter it within about 2 minutes (code ${attempts} of ${maxAttempts}). A new code replaces this one.`
      ])
    } catch (error) {
      log('❌ PAIRING ERROR', [`Could not get a pairing code: ${error?.message || error}`, `Attempt ${attempts} of ${maxAttempts}`])
    }
  }

  // Call once per socket, right after it is created.
  function watch(sock) {
    if (!parsed.enabled || !parsed.valid) return

    sock.ev.on('connection.update', update => {
      if (update.qr && !isLinked(credsOf(sock))) void request(sock)

      if (update.isNewLogin) {
        linkedThisRun = true
        log('✅ PAIRING ACCEPTED', ['WhatsApp accepted the code. Reconnecting to finish the login...'])
      }

      if (update.connection === 'open' && linkedThisRun) {
        linkedThisRun = false
        log('🔐 KEEP YOUR LOGIN', [
          'You are linked.',
          'Some hosts wipe files when the bot restarts. To stay logged in there, type .session in your "message yourself" chat',
          'and save the string it sends you as the SESSION environment variable.'
        ])
      }
    })

    // Some versions do not emit a QR event in this mode, so ask anyway once the socket has had time to open.
    if (!isLinked(credsOf(sock))) {
      const timer = setTimeout(() => void request(sock), fallbackDelayMs)
      timer.unref?.()
    }
  }

  // True once the codes are used up, so the bot stops reconnecting (and stops bothering your phone)
  // instead of requesting codes in a loop. Restart the bot to try again.
  function shouldGiveUp(sock) {
    if (!parsed.enabled || !parsed.valid) return false
    if (isLinked(credsOf(sock)) || attempts < maxAttempts) return false
    if (!gaveUp) {
      gaveUp = true
      log('📲 PAIRING STOPPED', [
        `${maxAttempts} pairing codes were requested and none was entered`,
        'Restart the bot when you are ready to try again'
      ])
    }
    return true
  }

  return {
    enabled: parsed.enabled,
    valid: parsed.valid,
    number: parsed.digits,
    prepare,
    watch,
    shouldGiveUp
  }
}
