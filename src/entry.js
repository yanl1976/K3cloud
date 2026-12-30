// 方案 A 同形变形入口：沿用星空现有云之家内嵌链接格式
// 原链接：/K3Cloud/mobile/k3cloud.html?entryrole=XT&appid=10681&formId=MOB_DistributionWFBill
//          &formType=mobileform&pkId=<FASSIGNID>&acctid=...&client_id=10037&expire_time=...
// 变形后：路径与原有参数全部保留，仅主机端口改为中转 HTTP/HTTPS，并追加一次性令牌 bridge_token；
//         带 bridge_token 的同形 URL 直接渲染复刻页，不再二次跳转。
// 全程不回连星空公网地址，也不向云之家暴露星空免登链接。

import { issueToken, verifyToken } from './token.js'

export const DEFAULT_ENTRY_PATH_PREFIX = '/K3Cloud'
export const DEFAULT_ENTRY_PATH = '/K3Cloud/mobile/k3cloud.html'
export const BRIDGE_TOKEN_PARAM = 'bridge_token'

// 云之家下发的消息链接大小写不固定（实测 /K3cloud/mobile/k3cloud.html），
// 入口路径统一按大小写不敏感匹配，避免误落到 Express 默认 404。
export function isEntryPath(pathName, prefix = DEFAULT_ENTRY_PATH_PREFIX) {
  const p = String(pathName || '').split('?')[0].toLowerCase().replace(/\/+$/, '')
  const base = String(prefix || DEFAULT_ENTRY_PATH_PREFIX).toLowerCase().replace(/\/+$/, '')
  return p === base || p.startsWith(`${base}/`) ||
    p === '/mobile/k3cloud.html' || p.startsWith('/mobile/')
}

function pick(query, keys) {
  for (const key of keys) {
    const value = String(query?.[key] ?? '').trim()
    if (value) return value
  }
  return ''
}

function encodeQueryValue(value) {
  return String(value ?? '').replace(/[&#?"<>\s]/g, ch => encodeURIComponent(ch))
}

export function buildBridgeUrl({ origin, path = DEFAULT_ENTRY_PATH, query = {}, token }) {
  const pairs = []
  for (const [key, value] of Object.entries(query || {})) {
    if (key.toLowerCase() === BRIDGE_TOKEN_PARAM || value === undefined || value === null) continue
    pairs.push(`${encodeURIComponent(key)}=${encodeQueryValue(value)}`)
  }
  pairs.push(`${BRIDGE_TOKEN_PARAM}=${encodeQueryValue(token)}`)
  const p = String(path || DEFAULT_ENTRY_PATH).split('?')[0]
  return `${String(origin).replace(/\/+$/, '')}${p}?${pairs.join('&')}`
}

export function resolveBridgePage({ path, query = {}, items = {}, tokenSecret, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!isEntryPath(path)) {
    return { ok: false, status: 404, reason: 'NOT_ENTRY_PATH', message: '路径不属于星空消息入口' }
  }
  const token = pick(query, [BRIDGE_TOKEN_PARAM, 'bridgeToken'])
  if (!token) {
    return { ok: false, status: 400, reason: 'MISSING_BRIDGE_TOKEN', message: '缺少中转令牌' }
  }
  const v = verifyToken(token, tokenSecret, nowSec)
  if (!v.ok) {
    return {
      ok: false,
      status: 401,
      reason: v.reason === 'expired' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID',
      message: v.reason === 'expired' ? '审批链接已过期' : '审批链接无效'
    }
  }
  const list = Array.isArray(items) ? items : Object.values(items || {})
  const item = list.find(x => String(x.assignId) === String(v.payload.assignId))
  if (!item) {
    // 返回令牌载荷，服务端可据此回源查询已处理任务并渲染只读“已审核”页面
    return { ok: false, status: 404, reason: 'ASSIGN_NOT_FOUND', message: '该待办已处理或不在当前在审快照中', payload: v.payload }
  }
  return { ok: true, status: 200, item, ...v.payload }
}

export function resolveEntry({
  path,
  query = {},
  items = {},
  acctId = '',
  tokenSecret,
  ttlSeconds = 86400,
  origin = '',
  prefix = DEFAULT_ENTRY_PATH_PREFIX,
  nowSec = Math.floor(Date.now() / 1000)
}) {
  if (!isEntryPath(path, prefix)) {
    return { ok: false, status: 404, reason: 'NOT_ENTRY_PATH', message: '路径不属于星空消息入口' }
  }
  if (!tokenSecret) {
    return { ok: false, status: 500, reason: 'NO_SECRET', message: '中转令牌密钥未配置' }
  }
  if (!origin) {
    return { ok: false, status: 500, reason: 'NO_ORIGIN', message: '中转 PUBLIC_BASE_URL 未配置' }
  }
  const custParam = pick(query, ['custparam', 'custParam'])
  if (/pkType@InstId|formType@msg/i.test(custParam)) {
    return { ok: false, status: 400, reason: 'NODE_NOTIFICATION', message: '该消息为流程节点通知，无需审批' }
  }
  const expireTime = Number(pick(query, ['expire_time', 'expireTime']))
  if (Number.isFinite(expireTime) && expireTime > 0 && nowSec >= expireTime) {
    return { ok: false, status: 401, reason: 'LINK_EXPIRED', message: '消息链接已过期' }
  }
  const pkId = pick(query, ['pkId', 'pkid', 'PKID', 'SourceId', 'sourceId', 'sourceid', 'activityId', 'activityid', 'FASSIGNID', 'assignId'])
  if (!pkId) {
    return { ok: false, status: 400, reason: 'MISSING_PKID', message: '缺少待办标识 pkId，无法定位审批映射' }
  }
  const inAcctId = pick(query, ['acctid', 'acctId', 'dbId', 'dbid', 'FDBID'])
  if (acctId && inAcctId && inAcctId.toLowerCase() !== String(acctId).toLowerCase()) {
    return { ok: false, status: 403, reason: 'ACCT_MISMATCH', message: '数据中心与当前配置不符' }
  }

  const list = Array.isArray(items) ? items : Object.values(items || {})
  let item = list.find(x => String(x.assignId) === pkId)
  let ambiguous = false
  if (!item) {
    const byProc = list.filter(x => String(x.procInstId) === pkId)
    // 并行分支下同一流程实例可能同时存在多个在审任务，不再武断取第一条
    if (byProc.length > 1) {
      return { ok: false, status: 409, reason: 'AMBIGUOUS_PROCINST', pkId, message: '该流程存在多个在审任务，请从云之家待办消息重新进入' }
    }
    if (byProc.length === 1) {
      item = byProc[0]
      ambiguous = false
    }
  }
  if (!item) {
    return { ok: false, status: 404, reason: 'ASSIGN_NOT_FOUND', pkId, message: '该待办已处理或不在当前在审快照中' }
  }

  const receiverIds = Array.isArray(item.receiverIds) ? item.receiverIds : []
  const explicitReceiver = pick(query, ['receiverId', 'receiverid', 'FRECEIVERID'])
  if (explicitReceiver && receiverIds.length && !receiverIds.includes(explicitReceiver)) {
    return { ok: false, status: 403, reason: 'RECEIVER_MISMATCH', message: '接收人与待办不符' }
  }
  const receiverId = receiverIds.length === 1
    ? receiverIds[0]
    : (explicitReceiver || '')

  const token = issueToken({
    assignId: item.assignId,
    procInstId: item.procInstId,
    receiverId,
    secret: tokenSecret,
    ttlSeconds,
    nowSec
  })
  return {
    ok: true,
    status: 302,
    pkId,
    assignId: item.assignId,
    procInstId: item.procInstId,
    billNo: item.billNo,
    acctId: inAcctId,
    receiverId,
    multiReceiver: receiverIds.length > 1,
    ambiguous,
    url: buildBridgeUrl({ origin, path, query, token }),
    tokenUrl: `${String(origin).replace(/\/+$/, '')}/a/${token}`,
    expiresInSeconds: ttlSeconds
  }
}
