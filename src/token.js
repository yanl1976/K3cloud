import crypto from 'node:crypto'

function b64url(buf) {
  return Buffer.from(buf).toString('base64url')
}

function sign(payloadB64, secret) {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

export function issueToken({ assignId, procInstId, receiverId, jti, secret, ttlSeconds = 300, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!assignId || !secret) throw new Error('issueToken 缺少 assignId 或 secret')
  const payload = {
    aid: String(assignId),
    pid: String(procInstId || ''),
    uid: String(receiverId || ''),
    jti: String(jti || crypto.randomUUID()),
    exp: nowSec + Number(ttlSeconds)
  }
  const body = b64url(JSON.stringify(payload))
  return `${body}.${sign(body, secret)}`
}

export function verifyToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string') return { ok: false, reason: 'invalid_token' }
  const parts = token.split('.')
  if (parts.length !== 2) return { ok: false, reason: 'invalid_token' }
  const [body, sig] = parts
  const expected = sign(body, secret)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' }
  }
  let payload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'invalid_payload' }
  }
  if (!payload.aid || !payload.jti || !Number.isFinite(payload.exp)) {
    return { ok: false, reason: 'invalid_payload' }
  }
  if (nowSec >= payload.exp) return { ok: false, reason: 'expired' }
  return {
    ok: true,
    payload: {
      assignId: payload.aid,
      procInstId: payload.pid,
      receiverId: payload.uid,
      jti: payload.jti,
      exp: payload.exp
    }
  }
}
