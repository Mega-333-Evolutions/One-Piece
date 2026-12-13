import fs from 'fs'
import path from 'path'
import moment from 'moment-timezone'
import { downloadContentFromMessage } from '@whiskeysockets/baileys'
import CONFIG from './config.js'
import { getTrustedMediaSource } from './utils/mediaGuard.js'

const DATA_FILE = path.join(process.cwd(), 'data', 'viewonce.json')

// WhatsApp drops view-once media from its servers after a while, so entries older
// than this can't be downloaded anyway.
const KEEP_MS = 14 * 24 * 60 * 60 * 1000
const MAX_ENTRIES = 500
// Pause between sends so a burst of view-once media doesn't look like spam.
const SEND_GAP_MS = 1500
const MAX_CAPTION_CHARS = 300

const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
const MEDIA_TYPES = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' }
const CHAT_JID = /@(s\.whatsapp\.net|lid|g\.us)$/

const index = new Map()
const inFlight = new Set()
let sendQueue = Promise.resolve()
let backlogRunning = false
let saveTimer = null
let dirty = false

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const entryKey = entry => `${entry.chat}:${entry.id}`
const cleanJid = jid => jid.replace(/:\d+@/, '@')

function toBase64(value) {
  return value ? Buffer.from(value).toString('base64') : undefined
}

function toNumber(value) {
  if (value == null) return 0
  if (typeof value === 'number') return value
  if (typeof value.toNumber === 'function') return value.toNumber()
  return Number(value) || 0
}

function log(title, lines) {
  const timestamp = moment().tz(CONFIG.TZ).format('DD/MM/YYYY HH:mm:ss')
  console.log(`\n[📅 ${timestamp}] [${title}]`)
  lines.forEach((line, i) => console.log(`${i === lines.length - 1 ? '└─' : '├─'} ${line}`))
  console.log('')
}

function describe(entry) {
  const who = `${entry.senderName || 'Unknown'}${entry.senderNumber ? ` (${entry.senderNumber})` : ''}`
  const where = entry.isGroup ? `Group: ${entry.chatName || entry.chat}` : 'Private chat'
  return { who, where }
}

// ─── record of view-once messages the bot has seen ───────────────────────────

function pruneIndex() {
  const cutoff = Date.now() - KEEP_MS
  for (const [key, entry] of index) {
    if (entry.receivedAt < cutoff) index.delete(key)
  }
  if (index.size > MAX_ENTRIES) {
    const oldestFirst = [...index.entries()].sort((a, b) => a[1].receivedAt - b[1].receivedAt)
    for (const [key] of oldestFirst.slice(0, index.size - MAX_ENTRIES)) index.delete(key)
  }
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (!dirty) return
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true })
    const tmpFile = `${DATA_FILE}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify([...index.values()]))
    fs.renameSync(tmpFile, DATA_FILE)
    dirty = false
  } catch (error) {
    log('❌ VIEW-ONCE ERROR', [`Could not save ${DATA_FILE}`, `Error: ${error.message}`])
  }
}

function scheduleSave() {
  dirty = true
  if (!saveTimer) saveTimer = setTimeout(saveNow, 1000)
}

function loadIndex() {
  try {
    if (!fs.existsSync(DATA_FILE)) return
    const entries = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'))
    for (const entry of entries) {
      if (entry?.id && entry?.chat && entry?.media?.mediaKey) index.set(entryKey(entry), entry)
    }
    pruneIndex()
  } catch (error) {
    log('❌ VIEW-ONCE ERROR', [`Could not read ${DATA_FILE}`, `Error: ${error.message}`])
  }
}

loadIndex()
process.on('exit', saveNow)

// ─── spotting view-once media ────────────────────────────────────────────────

// WhatsApp has sent view-once media in a few shapes over time: wrapped in
// viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension (voice notes),
// possibly inside ephemeralMessage in disappearing chats, or as a plain media
// message carrying viewOnce: true. All of them are handled here.
export function detectViewOnce(message) {
  let content = message
  let wrapped = false
  for (let i = 0; i < 5 && content; i++) {
    const wrapper = WRAPPERS.find(key => content[key]?.message)
    if (!wrapper) break
    if (wrapper.startsWith('viewOnce')) wrapped = true
    content = content[wrapper].message
  }
  if (!content) return null

  const messageKey = Object.keys(MEDIA_TYPES).find(key => content[key])
  if (!messageKey) return null

  const media = content[messageKey]
  if (!wrapped && media.viewOnce !== true) return null
  return { type: MEDIA_TYPES[messageKey], media }
}

function resolveSender(msg) {
  const key = msg.key || {}
  const candidates = key.remoteJid?.endsWith('@g.us')
    ? [key.participantAlt, key.participant]
    : [key.remoteJidAlt, key.remoteJid]
  const jids = candidates.filter(Boolean).map(cleanJid)
  return jids.find(jid => jid.endsWith('@s.whatsapp.net')) || jids[0] || null
}

function phoneLabel(jid, lidToPhoneMap) {
  if (!jid) return ''
  if (jid.endsWith('@s.whatsapp.net')) return `+${jid.split('@')[0]}`
  const mapped = lidToPhoneMap?.get(jid)
  return mapped ? `+${mapped}` : ''
}

function buildEntry(msg, { type, media }, ctx) {
  const chat = msg.key.remoteJid
  const sender = resolveSender(msg)
  const seconds = toNumber(msg.messageTimestamp)
  return {
    id: msg.key.id,
    chat,
    isGroup: chat.endsWith('@g.us'),
    chatName: '',
    sender,
    senderName: msg.pushName || '',
    senderNumber: phoneLabel(sender, ctx?.lidToPhoneMap),
    type,
    ts: seconds ? seconds * 1000 : Date.now(),
    receivedAt: Date.now(),
    sent: false,
    attempts: 0,
    media: {
      url: media.url || undefined,
      directPath: media.directPath || undefined,
      mediaKey: toBase64(media.mediaKey),
      mimetype: media.mimetype || undefined,
      caption: media.caption || undefined,
      ptt: media.ptt || undefined,
      gifPlayback: media.gifPlayback || undefined
    }
  }
}

// ─── downloading and forwarding ──────────────────────────────────────────────

export function getSelfJid(sock) {
  const id = sock?.user?.id
  if (id) return cleanJid(id)
  const number = String(CONFIG.OWNER_NUMBER || '').replace(/[^0-9]/g, '')
  return number ? `${number}@s.whatsapp.net` : null
}

async function downloadBuffer(entry) {
  const { mediaKey, directPath, url } = entry.media
  const stream = await downloadContentFromMessage(
    { mediaKey: Buffer.from(mediaKey, 'base64'), directPath, url },
    entry.type
  )
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  const buffer = Buffer.concat(chunks)
  if (!buffer.length) throw new Error('downloaded file was empty')
  return buffer
}

function buildCaption(entry) {
  const { who, where } = describe(entry)
  const when = moment(entry.ts).tz(CONFIG.TZ).format('DD/MM/YYYY HH:mm:ss')
  const lines = [
    '*👁️ VIEW-ONCE SAVED*',
    '',
    `*👤 From:* ${who}`,
    `*💬 Chat:* ${where}`,
    `*🕒 Sent:* ${when}`
  ]
  const original = entry.media.caption
  if (original) {
    const shown = original.length > MAX_CAPTION_CHARS ? `${original.slice(0, MAX_CAPTION_CHARS)}…` : original
    lines.push('', `*📝 Caption:* ${shown}`)
  }
  return lines.join('\n')
}

async function sendToSelf(sock, selfJid, entry, buffer) {
  const caption = buildCaption(entry)
  const { mimetype, ptt, gifPlayback } = entry.media

  if (entry.type === 'image') {
    await sock.sendMessage(selfJid, { image: buffer, caption })
  } else if (entry.type === 'video') {
    await sock.sendMessage(selfJid, { video: buffer, caption, gifPlayback: !!gifPlayback })
  } else {
    // Audio can't carry a caption, so the details go in a reply to the audio.
    const sent = await sock.sendMessage(selfJid, { audio: buffer, mimetype: mimetype || 'audio/mp4', ptt: !!ptt })
    try {
      await sock.sendMessage(selfJid, { text: caption }, sent ? { quoted: sent } : undefined)
    } catch {}
  }
}

async function deliverEntry(entry, sock, ctx, { resend = false } = {}) {
  const key = entryKey(entry)
  if (inFlight.has(key) || (entry.sent && !resend)) return { ok: false, skipped: true }
  inFlight.add(key)
  try {
    // After a reconnect the socket that captured the message may be stale, so prefer the live one.
    const liveSock = ctx?.getSock?.() || sock
    const selfJid = getSelfJid(liveSock)
    if (!selfJid) throw new Error('could not work out your own number (set OWNER_NUMBER)')

    if (entry.isGroup && !entry.chatName && ctx?.getGroupName) {
      try { entry.chatName = (await ctx.getGroupName(entry.chat)) || '' } catch {}
    }

    const buffer = await downloadBuffer(entry)
    await sendToSelf(liveSock, selfJid, entry, buffer)

    entry.sent = true
    entry.sentAt = Date.now()
    delete entry.lastError
    scheduleSave()

    const { who, where } = describe(entry)
    log('👁️ VIEW-ONCE SENT', [`From: ${who}`, `Chat: ${where}`, `Type: ${entry.type}`, `Delivered to: your message-yourself chat`])
    return { ok: true }
  } catch (error) {
    entry.attempts = (entry.attempts || 0) + 1
    // Strip URLs: WhatsApp's carry signed tokens that shouldn't end up in chat messages or logs.
    entry.lastError = String(error?.message || error).replace(/https?:\/\/\S+/g, '<url>').slice(0, 200)
    scheduleSave()

    const { who, where } = describe(entry)
    log('❌ VIEW-ONCE ERROR', [`From: ${who}`, `Chat: ${where}`, `Type: ${entry.type}`, `Error: ${entry.lastError}`])
    return { ok: false, error }
  } finally {
    inFlight.delete(key)
  }
}

function enqueue(job) {
  sendQueue = sendQueue.then(job).catch(() => {}).then(() => sleep(SEND_GAP_MS))
}

// ─── entry points ────────────────────────────────────────────────────────────

// Called for every incoming message. Always records view-once messages (so they can
// be fetched later with .vvall); when ANTIVIEWONCE is on it also forwards them to
// your message-yourself chat straight away. Returns true if the message was view-once.
export function captureViewOnce(msg, sock, ctx = {}, { quiet = false } = {}) {
  try {
    const key = msg?.key
    if (!key?.id || key.fromMe || !CHAT_JID.test(key.remoteJid || '')) return false

    const detected = detectViewOnce(msg.message)
    if (!detected) return false
    const { media } = detected
    const source = getTrustedMediaSource(media)
    if (!media.mediaKey || !source) {
      if (!quiet) {
        const reason = media.mediaKey && (media.url || media.directPath)
          ? 'its media address is not a WhatsApp address, so it was ignored'
          : 'WhatsApp did not include the media for this message, so there is nothing to download'
        log('👁️ VIEW-ONCE SKIPPED', [`Chat: ${key.remoteJid}`, reason])
      }
      return false
    }
    detected.media = { ...media, url: source.url, directPath: source.directPath }

    const lookup = `${key.remoteJid}:${key.id}`
    let entry = index.get(lookup)
    if (!entry) {
      entry = buildEntry(msg, detected, ctx)
      index.set(lookup, entry)
      pruneIndex()
      scheduleSave()

      if (entry.isGroup && ctx.getGroupName) {
        Promise.resolve(ctx.getGroupName(entry.chat))
          .then(name => {
            if (name) {
              entry.chatName = name
              scheduleSave()
            }
          })
          .catch(() => {})
      }

      const { who, where } = describe(entry)
      log('👁️ VIEW-ONCE RECEIVED', [`From: ${who}`, `Chat: ${where}`, `Type: ${entry.type}`, `Auto-save: ${CONFIG.ANTIVIEWONCE ? 'on' : 'off'}`])
    }

    if (CONFIG.ANTIVIEWONCE) {
      enqueue(() => deliverEntry(entry, sock, ctx))
    }
    return true
  } catch (error) {
    log('❌ VIEW-ONCE ERROR', [`Capture failed`, `Error: ${error.message}`])
    return false
  }
}

export function getStats() {
  const entries = [...index.values()]
  return {
    total: entries.length,
    unsent: entries.filter(entry => !entry.sent).length,
    groups: entries.filter(entry => entry.isGroup).length,
    private: entries.filter(entry => !entry.isGroup).length
  }
}

// Picks what .vvall should send. By default only items that haven't been delivered
// yet; `all` includes ones already sent. `scope` is 'dm', 'group' or 'both'.
// `limit` keeps only the most recent N.
export function selectBacklog({ all = false, scope = 'both', limit = 0 } = {}) {
  let items = [...index.values()]
    .filter(entry => all || !entry.sent)
    .filter(entry => scope === 'both' || (scope === 'group' ? entry.isGroup : !entry.isGroup))
    .sort((a, b) => a.ts - b.ts)
  if (limit > 0) items = items.slice(-limit)
  return items
}

export const isBacklogRunning = () => backlogRunning

export async function sendItems(sock, items, ctx = {}, { resend = false } = {}) {
  if (backlogRunning) return { busy: true, sent: 0, failed: 0 }
  backlogRunning = true
  const result = { busy: false, sent: 0, failed: 0 }
  try {
    for (const entry of items) {
      const outcome = await deliverEntry(entry, sock, ctx, { resend })
      if (outcome.ok) result.sent++
      else if (!outcome.skipped) result.failed++
      await sleep(SEND_GAP_MS)
    }
  } finally {
    backlogRunning = false
  }
  return result
}
