import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import axios from 'axios'

// Stops the bot from being used to reach private or internal addresses (cloud metadata
// endpoints, localhost services, your home network) when it fetches a URL someone sent it.

export class BlockedUrlError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BlockedUrlError'
    this.code = 'EBLOCKED'
  }
}

function isPrivateIPv4(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 192 && b === 0 && c === 2) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function ipv6ToBytes(input) {
  let ip = String(input).split('%')[0].toLowerCase()
  const embedded = ip.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (embedded) {
    const octets = embedded.slice(1).map(Number)
    if (octets.some(n => n > 255)) return null
    ip = `${ip.slice(0, -embedded[0].length)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`
  }
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...tail]
  const bytes = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const value = parseInt(group, 16)
    bytes.push(value >> 8, value & 255)
  }
  return bytes
}

export function isPrivateAddress(address) {
  const family = net.isIP(String(address).split('%')[0])
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number)
    return isPrivateIPv4(a, b, c)
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(address)
    if (!bytes) return true
    const first12Zero = bytes.slice(0, 12).every(v => v === 0)
    if (first12Zero) return true                                            // ::, ::1 and IPv4-compatible
    const isMapped = bytes.slice(0, 10).every(v => v === 0) && bytes[10] === 0xff && bytes[11] === 0xff
    if (isMapped) return isPrivateIPv4(bytes[12], bytes[13], bytes[14])    // ::ffff:a.b.c.d
    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every(v => v === 0)) {
      return isPrivateIPv4(bytes[12], bytes[13], bytes[14])                // 64:ff9b::/96 (NAT64)
    }
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return isPrivateIPv4(bytes[2], bytes[3], bytes[4]) // 6to4
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true // Teredo
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true // documentation
    if ((bytes[0] & 0xfe) === 0xfc) return true                             // fc00::/7 unique local
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) >= 0x80) return true         // fe80::/10 link-local, fec0::/10
    if (bytes[0] === 0xff) return true                                      // multicast
    return false
  }
  return true
}

export function createGuard({ isPrivate = isPrivateAddress, resolver = dns.lookup } = {}) {
  // Checked at connection time, on the address that is really about to be used,
  // so a name that resolves to a public address first and a private one later can't slip through.
  function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    resolver(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error)
      if (addresses.some(entry => isPrivate(entry.address))) {
        return callback(new BlockedUrlError(`Blocked: ${hostname} points to a private address`))
      }
      if (options.all) return callback(null, addresses)
      callback(null, addresses[0].address, addresses[0].family)
    })
  }

  function assertUrl(rawUrl) {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      throw new BlockedUrlError('That is not a valid URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BlockedUrlError('Only http and https links are allowed')
    if (url.username || url.password) throw new BlockedUrlError('Links with a username or password are not allowed')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host) && isPrivate(host)) throw new BlockedUrlError('That address is not allowed')
    return url
  }

  return {
    lookup,
    assertUrl,
    httpAgent: new http.Agent({ lookup }),
    httpsAgent: new https.Agent({ lookup })
  }
}

export const defaultGuard = createGuard()

// GET that checks every hop itself instead of letting axios follow redirects blindly.
export async function safeGet(rawUrl, options = {}, guard = defaultGuard, maxRedirects = 3) {
  let current = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = guard.assertUrl(current)
    const response = await axios.get(url.toString(), {
      timeout: 20000,
      ...options,
      maxRedirects: 0,
      validateStatus: () => true,
      httpAgent: guard.httpAgent,
      httpsAgent: guard.httpsAgent
    })
    const location = response.headers?.location
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, url).toString()
      continue
    }
    return response
  }
  throw new BlockedUrlError('Too many redirects')
}
