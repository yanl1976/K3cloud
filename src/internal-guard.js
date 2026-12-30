// 内部接口与校验代理的访问加固（无外部依赖，便于单测）：
// - 内部管理接口仅允许内网直连：带公网 nginx 反代头（X-Real-IP/X-Forwarded-*）或 Host 命中公网域名的一律拒绝
// - 校验代理限制 HTTP 方法、请求体大小与单 IP 频率，降低公网对星空内网接口的滥用/爆破面
import net from 'node:net'

export function normalizeAddress(addr) {
  let s = String(addr || '').trim().toLowerCase()
  if (!s) return ''
  if (s.startsWith('::ffff:')) s = s.slice(7)
  const zone = s.indexOf('%')
  if (zone > 0) s = s.slice(0, zone)
  return s
}

export function isPrivateAddress(addr) {
  const s = normalizeAddress(addr)
  if (!s) return false
  if (s === '::1' || s === '0:0:0:0:0:0:0:1') return true
  if (net.isIPv4(s)) {
    const parts = s.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
    const [a, b] = parts
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  if (net.isIPv6(s)) {
    return s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')
  }
  return false
}

// 判断请求是否来自内网直连：内部接口不接受经入口代理转发的请求
// - 公网 nginx 会注入 X-Real-IP / X-Forwarded-For / X-Forwarded-Proto，且 Host 为公网域名（或经 NAT 后 X-Real-IP 仍是内网网关）
// - 因此带任一反代头、或 Host 命中公网域名的一律视为非内网直连；仅允许直连的内网/回环地址
function hostWithoutPort(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return ''
  const v6 = raw.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (v6) return v6[1]
  return raw.replace(/:\d+$/, '')
}

export function isInternalRequest(req, { allowed = [], publicHosts = [] } = {}) {
  const headers = req?.headers || {}
  const host = hostWithoutPort(headers.host)
  const denyHosts = (Array.isArray(publicHosts) ? publicHosts : [])
    .map(h => String(h || '').trim().toLowerCase()).filter(Boolean)
  if (host && denyHosts.includes(host)) return false
  if (headers['x-real-ip'] || headers['x-forwarded-for'] || headers['x-forwarded-proto']) return false
  const candidate = normalizeAddress(req?.socket?.remoteAddress || req?.ip || '')
  if (!candidate) return false
  if (Array.isArray(allowed) && allowed.length) {
    return allowed.some(entry => {
      const rule = String(entry || '').trim()
      if (!rule) return false
      if (rule.includes('/')) return ipInCidr(candidate, rule)
      return normalizeAddress(rule) === candidate
    })
  }
  return isPrivateAddress(candidate)
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

function ipInCidr(ip, cidr) {
  const [base, bitsText] = String(cidr).split('/')
  const bits = Number(bitsText)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const a = ipv4ToInt(normalizeAddress(ip))
  const b = ipv4ToInt(normalizeAddress(base))
  if (a === null || b === null) return false
  if (bits === 0) return true
  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (a & mask) === (b & mask)
}

// 滑动窗口限流：每个 key 在 windowMs 内最多 max 次
export function createRateLimiter({ windowMs = 60000, max = 60, now = () => Date.now() } = {}) {
  const hits = new Map()
  return {
    allow(key) {
      const k = String(key || 'unknown')
      const t = now()
      const list = (hits.get(k) || []).filter(ts => t - ts < windowMs)
      if (list.length >= max) {
        hits.set(k, list)
        return false
      }
      list.push(t)
      hits.set(k, list)
      if (hits.size > 5000) {
        for (const [k2, v] of hits) {
          if (!v.length || t - v[v.length - 1] >= windowMs) hits.delete(k2)
        }
      }
      return true
    }
  }
}

// 读取原始请求体并限制大小；超限时停止缓冲并 reject（err.code = 'BODY_TOO_LARGE'）
export function readBodyLimited(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 65536
    const tooLarge = () => {
      const err = new Error('请求体过大')
      err.code = 'BODY_TOO_LARGE'
      return err
    }
    const declared = Number(req?.headers?.['content-length'] || 0)
    if (Number.isFinite(declared) && declared > limit) {
      if (typeof req.resume === 'function') req.resume()
      reject(tooLarge())
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('error', onError)
    }
    const onData = chunk => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        cleanup()
        if (typeof req.resume === 'function') req.resume()
        reject(tooLarge())
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onError = err => {
      if (done) return
      done = true
      cleanup()
      reject(err)
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}
