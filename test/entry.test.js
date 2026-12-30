import test from 'node:test'
import assert from 'node:assert/strict'
import { isEntryPath, resolveEntry, resolveBridgePage, BRIDGE_TOKEN_PARAM } from '../src/entry.js'
import { issueToken, verifyToken } from '../src/token.js'

const SECRET = 'test-secret-for-k3-entry-redirect-0123456789'
const NOW = 1800000000
const items = {
  '6adb33007e5cfb': {
    assignId: '6adb33007e5cfb',
    procInstId: '6adb1be0b7f46a286c',
    billNo: 'YFD2026102328686',
    receiverIds: ['101644']
  },
  '6adb32ff7e5cf2': {
    assignId: '6adb32ff7e5cf2',
    procInstId: '6adb1be0b7f46a286d',
    billNo: 'YFD2026102328679',
    receiverIds: ['101644', '101627']
  }
}

const base = {
  items,
  acctId: '659390e630308e',
  tokenSecret: SECRET,
  ttlSeconds: 86400,
  origin: 'https://bridge.example.com',
  nowSec: NOW
}

const k3Query = {
  entryrole: 'XT', appid: '10681', formId: 'MOB_DistributionWFBill',
  formType: 'mobileform', pkId: '6adb33007e5cfb', acctid: '659390e630308e',
  client_id: '10037', expire_time: String(NOW + 3600)
}

function tokenFromBridgeUrl(url) {
  const u = new URL(url)
  assert.equal(u.pathname, '/K3Cloud/mobile/k3cloud.html')
  return u.searchParams.get(BRIDGE_TOKEN_PARAM)
}

test('isEntryPath 只识别星空消息入口路径（大小写不敏感）', () => {
  assert.equal(isEntryPath('/K3Cloud/mobile/k3cloud.html'), true)
  assert.equal(isEntryPath('/K3cloud/mobile/k3cloud.html'), true)
  assert.equal(isEntryPath('/k3cloud/mobile/k3cloud.html'), true)
  assert.equal(isEntryPath('/K3CLOUD'), true)
  assert.equal(isEntryPath('/K3Cloud'), true)
  assert.equal(isEntryPath('/mobile/k3cloud.html'), true)
  assert.equal(isEntryPath('/api/health'), false)
  assert.equal(isEntryPath('/a/some-token'), false)
  assert.equal(isEntryPath('/style.css'), false)
})

test('云之家实测小写 c 路径同样完成同形变形与令牌验签', () => {
  const r = resolveEntry({
    ...base,
    path: '/K3cloud/mobile/k3cloud.html',
    query: { ...k3Query, dbname: 'test', erpip: '', ticket: 't', yzjLang: 'zh_CN', msgShowStyle: '1' }
  })
  assert.equal(r.ok, true)
  assert.equal(r.status, 302)
  const u = new URL(r.url)
  assert.equal(u.pathname, '/K3cloud/mobile/k3cloud.html')
  assert.equal(u.searchParams.get('entryrole'), 'XT')
  assert.equal(u.searchParams.get('dbname'), 'test')
  assert.equal(u.searchParams.get('msgShowStyle'), '1')
  const token = u.searchParams.get(BRIDGE_TOKEN_PARAM)
  assert.equal(verifyToken(token, SECRET, NOW).payload.assignId, '6adb33007e5cfb')
  const page = resolveBridgePage({
    path: '/K3cloud/mobile/k3cloud.html',
    query: Object.fromEntries(u.searchParams),
    items,
    tokenSecret: SECRET,
    nowSec: NOW
  })
  assert.equal(page.ok, true)
  assert.equal(page.item.assignId, '6adb33007e5cfb')
})

test('resolveEntry 保留原链接格式并追加 bridge_token，令牌绑定接收人', () => {
  const r = resolveEntry({ ...base, path: '/K3Cloud/mobile/k3cloud.html', query: k3Query })
  assert.equal(r.ok, true)
  assert.equal(r.status, 302)
  assert.equal(r.assignId, '6adb33007e5cfb')
  assert.equal(r.receiverId, '101644')
  const u = new URL(r.url)
  assert.equal(u.origin, 'https://bridge.example.com')
  assert.equal(u.pathname, '/K3Cloud/mobile/k3cloud.html')
  assert.equal(u.searchParams.get('entryrole'), 'XT')
  assert.equal(u.searchParams.get('appid'), '10681')
  assert.equal(u.searchParams.get('formId'), 'MOB_DistributionWFBill')
  assert.equal(u.searchParams.get('formType'), 'mobileform')
  assert.equal(u.searchParams.get('pkId'), '6adb33007e5cfb')
  assert.equal(u.searchParams.get('acctid'), '659390e630308e')
  assert.equal(u.searchParams.get('client_id'), '10037')
  assert.ok(r.tokenUrl.startsWith('https://bridge.example.com/a/'))
  const token = tokenFromBridgeUrl(r.url)
  const v = verifyToken(token, SECRET, NOW)
  assert.equal(v.ok, true)
  assert.equal(v.payload.assignId, '6adb33007e5cfb')
  assert.equal(v.payload.receiverId, '101644')
  assert.equal(v.payload.exp, NOW + 86400)

  const page = resolveBridgePage({
    path: '/K3Cloud/mobile/k3cloud.html',
    query: Object.fromEntries(u.searchParams),
    items,
    tokenSecret: SECRET,
    nowSec: NOW
  })
  assert.equal(page.ok, true)
  assert.equal(page.item.assignId, '6adb33007e5cfb')
  assert.equal(page.jti, v.payload.jti)
})

test('resolveEntry 支持 pkId 为流程实例 ID 的兜底与多接收人场景', () => {
  const byProc = resolveEntry({
    ...base,
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb1be0b7f46a286c' }
  })
  assert.equal(byProc.ok, true)
  assert.equal(byProc.assignId, '6adb33007e5cfb')

  const multi = resolveEntry({
    ...base,
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb32ff7e5cf2' }
  })
  assert.equal(multi.ok, true)
  assert.equal(multi.multiReceiver, true)
  assert.equal(multi.receiverId, '')
  const v = verifyToken(tokenFromBridgeUrl(multi.url), SECRET, NOW)
  assert.equal(v.payload.receiverId, '')

  const explicit = resolveEntry({
    ...base,
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb32ff7e5cf2', receiverId: '101627' }
  })
  assert.equal(explicit.receiverId, '101627')
})

test('pkId 为流程实例 ID 且并行分支存在多个在审任务时拒绝定位', () => {
  const parallelItems = {
    x1: { assignId: 'x1', procInstId: 'proc-parallel', receiverIds: ['1'] },
    x2: { assignId: 'x2', procInstId: 'proc-parallel', receiverIds: ['2'] }
  }
  const r = resolveEntry({
    ...base,
    items: parallelItems,
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: 'proc-parallel' }
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'AMBIGUOUS_PROCINST')
  assert.equal(r.status, 409)

  const single = resolveEntry({
    ...base,
    items: { x3: { assignId: 'x3', procInstId: 'proc-single', receiverIds: ['1'] } },
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: 'proc-single' }
  })
  assert.equal(single.ok, true)
  assert.equal(single.assignId, 'x3')
  assert.equal(single.ambiguous, false)
})

test('resolveEntry 拒绝节点通知、过期链接、缺 pkId、acctid 不符与非法接收人', () => {
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb33007e5cfb', custparam: 'pkType@InstId;formType@msg' }
  }).reason, 'NODE_NOTIFICATION')
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html',
    query: { ...k3Query, expire_time: String(NOW - 10) }
  }).reason, 'LINK_EXPIRED')
  assert.equal(resolveEntry({ ...base, path: '/K3Cloud/mobile/k3cloud.html', query: {} }).reason, 'MISSING_PKID')
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb33007e5cfb', acctid: 'OTHER_ACCT' }
  }).reason, 'ACCT_MISMATCH')
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html', query: { pkId: 'not-exists' }
  }).reason, 'ASSIGN_NOT_FOUND')
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html', query: { pkId: 'not-exists' }
  }).pkId, 'not-exists')
  assert.equal(resolveEntry({
    ...base, path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb32ff7e5cf2', receiverId: '999999' }
  }).reason, 'RECEIVER_MISMATCH')
  assert.equal(resolveEntry({
    ...base, origin: '', path: '/K3Cloud/mobile/k3cloud.html',
    query: { pkId: '6adb33007e5cfb' }
  }).reason, 'NO_ORIGIN')
})

test('resolveBridgePage 拒绝缺失、伪造与过期令牌', () => {
  assert.equal(resolveBridgePage({
    path: '/K3Cloud/mobile/k3cloud.html', query: {}, items, tokenSecret: SECRET, nowSec: NOW
  }).reason, 'MISSING_BRIDGE_TOKEN')
  assert.equal(resolveBridgePage({
    path: '/K3Cloud/mobile/k3cloud.html', query: { bridge_token: 'bad.sig' }, items, tokenSecret: SECRET, nowSec: NOW
  }).reason, 'TOKEN_INVALID')
})

test('resolveBridgePage 令牌有效但待办已不在快照时返回载荷供已处理只读页回源', () => {
  const token = issueToken({ assignId: 'done-1', procInstId: 'p-done', receiverId: '', secret: SECRET, ttlSeconds: 300, nowSec: NOW })
  const page = resolveBridgePage({
    path: '/K3Cloud/mobile/k3cloud.html',
    query: { bridge_token: token },
    items,
    tokenSecret: SECRET,
    nowSec: NOW
  })
  assert.equal(page.ok, false)
  assert.equal(page.reason, 'ASSIGN_NOT_FOUND')
  assert.equal(page.payload.assignId, 'done-1')
  assert.equal(page.payload.procInstId, 'p-done')
})
