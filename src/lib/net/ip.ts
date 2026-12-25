// GAVEL — IP and private address validation utilities.
// Extracted to decouple net utilities from fetch-remote.

export function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return null
  const [a = 0, b = 0, c = 0, d = 0] = parts
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
}

/** Parse an IPv6 literal (with optional `::` compression and trailing dotted IPv4) into 8 16-bit hextets. */
function parseIpv6ToHextets(addr: string): number[] | null {
  const noZone = addr.split('%', 1)[0] ?? ''
  if (!noZone.includes(':')) return null

  const halves = noZone.split('::')
  if (halves.length > 2) return null

  const parseGroups = (part: string, allowTrailingV4: boolean): number[] | null => {
    if (part === '') return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok) return null
      if (tok.includes('.')) {
        if (!allowTrailingV4 || i !== tokens.length - 1) return null
        const v4 = ipv4ToInt(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xFFFF, v4 & 0xFFFF)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseGroups(halves[0] ?? '', true)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseGroups(halves[0] ?? '', false)
  const right = parseGroups(halves[1] ?? '', true)
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/** True when the address is private, loopback, link-local, or reserved. */
export function isPrivateAddress(host: string): boolean {
  // NOTE: WHATWG URL.hostname KEEPS the brackets on IPv6 literals
  // ("[::1]"), while dns.lookup returns bare addresses — normalize first.
  const bare = host.replace(/^\[|\]$/g, '')
  // IPv4 literals
  const v4 = ipv4ToInt(bare)
  if (v4 !== null) {
    const ranges: Array<[number, number]> = [
      [0x00000000, 0x00FFFFFF], // 0.0.0.0/8 (RFC 1122 "this network")
      [0x0A000000, 0x0AFFFFFF], // 10.0.0.0/8
      [0x64400000, 0x647FFFFF], // 100.64.0.0/10 (CGNAT)
      [0x7F000000, 0x7FFFFFFF], // 127.0.0.0/8
      [0xA9FE0000, 0xA9FEFFFF], // 169.254.0.0/16
      [0xAC100000, 0xAC1FFFFF], // 172.16.0.0/12
      [0xC0A80000, 0xC0A8FFFF], // 192.168.0.0/16
      [0xC6120000, 0xC613FFFF], // 198.18.0.0/15 (RFC 2544 benchmarking)
      [0xE0000000, 0xFFFFFFFF], // 224.0.0.0/4 + 240.0.0.0/4
    ]
    return ranges.some(([lo, hi]) => v4 >= lo && v4 <= hi)
  }
  // IPv6 (brackets already stripped above) — parse into 8 canonical hextets
  // so expanded, leading-zero, compressed, and embedded-IPv4 forms are all handled uniformly.
  const h = parseIpv6ToHextets(bare)
  if (h !== null) {
    const h0 = h[0] ?? 0
    const h1 = h[1] ?? 0
    const h2 = h[2] ?? 0
    const h3 = h[3] ?? 0
    const h4 = h[4] ?? 0
    const h5 = h[5] ?? 0
    const h6 = h[6] ?? 0
    const h7 = h[7] ?? 0

    // ::/96 — unspecified (::), loopback (::1), and deprecated IPv4-compatible (::127.0.0.1)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
    // ::ffff:0:0/96 — IPv4-mapped (expanded 0:0:0:0:0:ffff:... and compressed ::ffff:...)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xFFFF) {
      const dotted = `${(h6 >>> 8) & 255}.${h6 & 255}.${(h7 >>> 8) & 255}.${h7 & 255}`
      return isPrivateAddress(dotted)
    }
    // fc00::/7 — Unique Local Address (ULA)
    if ((h0 & 0xFE00) === 0xFC00) return true
    // fe80::/10 — link-local
    if ((h0 & 0xFFC0) === 0xFE80) return true
    // ff00::/8 — multicast
    if ((h0 & 0xFF00) === 0xFF00) return true
    // 64:ff9b::/96 — NAT64 well-known prefix (embeds IPv4)
    if (h0 === 0x0064 && h1 === 0xFF9B && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
    // 2002::/16 — 6to4 (embeds IPv4)
    if (h0 === 0x2002) return true
    // 2001:0000::/32 — Teredo (embeds IPv4)
    if (h0 === 0x2001 && h1 === 0x0000) return true
    return false
  }
  return false
}
