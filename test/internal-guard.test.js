import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { isPrivateAddress, isInternalRequest, createRateLimiter, readBodyLimited } from '../src/internal-guard.js'

test('isPrivateAddress 识别回环、私网与 IPv4 映射地址', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true)
  assert.equal(isPrivateAddress('::1'), true)
  assert.equal(isPrivateAddress('::ffff:192.168.20.31'), true)
  assert.equal(isPrivateAddress('10.1.2.3'), true)
  assert.equal(isPrivateAddress('172.20.0.1'), true)
  assert.equal(isPrivateAddress('192.168.1.10'), true)
  assert.equal(isPrivateAddress('fd00::1'), true)
  assert.equal(isPrivateAddress('8.8.8.8'), false)
  assert.equal(isPrivateAddress('172.40.0.1'), false)
  assert.equal(isPrivateAddress(''), false)
})

test('isInternalRequest 仅允许内网直连，拒绝公网反代头与公网域名', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers })
  assert.equal(isInternalRequest(req('192.168.20.10')), true)
  assert.equal(isInternalRequest(req('127.0.0.1')), true)
  assert.equal(isInternalRequest(req('203.0.113.9')), false)
  // 带任意反代头（公网 nginx 注入）一律视为非内网直连，即使直连地址/反代 IP 都是内网
  assert.equal(isInternalRequest(req('192.168.20.31', { 'x-real-ip': '203.0.113.9' })), false)
  assert.equal(isInternalRequest(req('192.168.20.31', { 'x-real-ip': '192.168.20.10' })), false)
  assert.equal(isInternalRequest(req('192.168.20.31', { 'x-forwarded-for': '192.168.20.10' })), false)
  assert.equal(isInternalRequest(req('192.168.20.31', { 'x-forwarded-proto': 'http' })), false)
  // Host 命中公网域名直接拒绝
  assert.equal(isInternalRequest(req('192.168.20.10', { host: 'www.tedri.cn:5993' }), { publicHosts: ['www.tedri.cn'] }), false)
  assert.equal(isInternalRequest(req('192.168.20.10', { host: '192.168.20.31:3200' }), { publicHosts: ['www.tedri.cn'] }), true)
  // 显式白名单覆盖默认私网判断
  assert.equal(isInternalRequest(req('203.0.113.9'), { allowed: ['203.0.113.0/24'] }), true)
  assert.equal(isInternalRequest(req('192.168.20.10'), { allowed: ['203.0.113.0/24'] }), false)
})

test('createRateLimiter 在滑动窗口内按 key 限流并自动过期', () => {
  let now = 1000
  const limiter = createRateLimiter({ windowMs: 60000, max: 2, now: () => now })
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.allow('a'), false)
  assert.equal(limiter.allow('b'), true)
  now += 60001
  assert.equal(limiter.allow('a'), true)
})

test('readBodyLimited 正常读取并在声明或实际体积超限时拒绝', async () => {
  const ok = await readBodyLimited(Readable.from([Buffer.from('abc'), Buffer.from('def')]), 16)
  assert.equal(ok.toString('utf8'), 'abcdef')

  const declaredReq = Readable.from([Buffer.from('x')])
  declaredReq.headers = { 'content-length': '100' }
  await assert.rejects(() => readBodyLimited(declaredReq, 16), err => err.code === 'BODY_TOO_LARGE')

  const streamReq = Readable.from([Buffer.from('1234567890'), Buffer.from('abcdefghij')])
  streamReq.headers = {}
  await assert.rejects(() => readBodyLimited(streamReq, 16), err => err.code === 'BODY_TOO_LARGE')
})
