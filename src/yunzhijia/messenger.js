// 云之家待办消息编排
// 链路：星空只读待办快照 → 中间件映射 + 人员映射 → 为每位审批人签发绑定身份的一次性令牌链接
//       → 云之家开放平台推送消息卡片；用户点击 {PUBLIC_BASE_URL}/a/{token} 打开中转复刻页，
//       复刻页仅按令牌中的 assignId 读取本地快照 JSON，不访问星空公网地址。

import { issueToken } from '../token.js'
import { loadUserMap } from './mapping.js'
import { YunzhijiaClient, yunzhijiaConfig } from './client.js'

export const DEFAULT_MESSAGE_TOKEN_TTL_SECONDS = 86400

export function buildMessages({
  items,
  userMap,
  tokenSecret,
  publicBaseUrl,
  ttlSeconds = DEFAULT_MESSAGE_TOKEN_TTL_SECONDS,
  nowSec = Math.floor(Date.now() / 1000),
  assignId = '',
  limit = 10
}) {
  if (!tokenSecret) throw new Error('缺少 TOKEN_SECRET')
  if (!publicBaseUrl) throw new Error('缺少 PUBLIC_BASE_URL：云之家消息链接必须是手机可达的 HTTP/HTTPS 地址')
  const origin = String(publicBaseUrl).replace(/\/+$/, '')
  const list = Array.isArray(items) ? items : Object.values(items || {})
  const selected = assignId
    ? list.filter(x => String(x.assignId) === String(assignId))
    : list.slice(0, Math.max(1, Number(limit) || 10))

  const messages = []
  const unmapped = []
  const seenUnmapped = new Set()

  for (const item of selected) {
    const aid = String(item.assignId || '')
    if (!aid) continue
    const receiverIds = Array.isArray(item.receiverIds) ? item.receiverIds : []
    for (const receiverIdRaw of receiverIds) {
      const receiverId = String(receiverIdRaw || '').trim()
      if (!receiverId) continue
      const user = userMap.get(receiverId)
      if (!user) {
        const key = `${aid}:${receiverId}`
        if (!seenUnmapped.has(key)) {
          seenUnmapped.add(key)
          unmapped.push({
            assignId: aid,
            billNo: String(item.billNo || ''),
            receiverId,
            receiverName: (item.pendingApprovers || []).join('/')
          })
        }
        continue
      }
      const token = issueToken({
        assignId: aid,
        procInstId: item.procInstId,
        receiverId,
        secret: tokenSecret,
        ttlSeconds,
        nowSec
      })
      const jti = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).jti
      const factName = String(item.factName || '')
      const billNo = String(item.billNo || '')
      messages.push({
        key: `${aid}:${receiverId}`,
        assignId: aid,
        procInstId: String(item.procInstId || ''),
        receiverId,
        yzjId: user.yzjId,
        eid: user.eid,
        openId: user.openId,
        receiverName: user.name,
        title: `${factName || '审批'} · ${billNo}`,
        text: `${item.initiatorName || ''}发起的${item.objectTypeId || ''}审批，单据编号 ${billNo}，当前节点 ${factName}`.trim(),
        url: `${origin}/a/${token}`,
        sourceType: 'wf',
        sourceId: aid,
        status: 'todo',
        jti,
        expiresAt: nowSec + Number(ttlSeconds)
      })
    }
  }
  return { messages, unmapped, selectedCount: selected.length }
}

export async function pushMessages({
  store,
  userMap = null,
  userMapFile = '',
  contactClient = null,
  tokenSecret,
  publicBaseUrl,
  ttlSeconds = DEFAULT_MESSAGE_TOKEN_TTL_SECONDS,
  mode = 'dry_run',
  limit = 10,
  assignId = '',
  force = false,
  client = null,
  env = process.env,
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const pushMode = mode === 'live' ? 'live' : 'dry_run'
  if (pushMode === 'live' && !/^https?:\/\//i.test(String(publicBaseUrl || ''))) {
    throw new Error('live 推送要求 PUBLIC_BASE_URL 为 HTTP/HTTPS 地址')
  }
  const snapshot = await store.readSnapshot()
  const items = snapshot.items || {}
  const list = Object.values(items)
  const selected = assignId
    ? list.filter(x => String(x.assignId) === String(assignId))
    : list.slice(0, Math.max(1, Number(limit) || 10))
  let map = userMap
  if (!map) {
    const receivers = []
    for (const item of selected) {
      for (const rid of item.receiverIds || []) {
        const id = String(rid || '').trim()
        if (!id) continue
        receivers.push({ receiverId: id, name: String(item.receiverUsers?.[id] || '') })
      }
    }
    map = await loadUserMap({ file: userMapFile, apiClient: contactClient, receivers })
  }
  const { messages, unmapped, selectedCount } = buildMessages({
    items: snapshot.items,
    userMap: map,
    tokenSecret,
    publicBaseUrl,
    ttlSeconds,
    nowSec,
    assignId,
    limit
  })

  const pushed = await (store.readPushed?.() ?? Promise.resolve({}))
  const ready = messages.filter(m => force || !pushed[m.key])
  const skipped = messages.length - ready.length

  if (pushMode === 'dry_run') {
    for (const m of ready) {
      await store.appendAudit({
        event: 'message_dry_run',
        assignId: m.assignId,
        receiverId: m.receiverId,
        yzjId: m.yzjId,
        billNo: m.title,
        jti: m.jti
      })
    }
    return {
      ok: true,
      mode: 'dry_run',
      selectedCount,
      messageCount: messages.length,
      readyCount: ready.length,
      skipped,
      unmapped,
      messages: ready
    }
  }

  const sender = client || new YunzhijiaClient(yunzhijiaConfig(env))
  if (!sender.isConfigured()) throw new Error('云之家开放平台凭据不完整，无法 live 推送')
  if (!sender.messagePath) {
    throw new Error('云之家消息发送 API 路径未确认，请设置 YUNZHIJIA_MESSAGE_PATH 后再切 live')
  }

  let sent = 0
  const errors = []
  for (const m of ready) {
    try {
      await sender.sendMessage({
        title: m.title,
        text: m.text,
        url: m.url,
        sourceType: m.sourceType,
        sourceId: m.sourceId,
        status: m.status,
        users: [m.yzjId]
      })
      pushed[m.key] = { assignId: m.assignId, receiverId: m.receiverId, yzjId: m.yzjId, jti: m.jti, ts: new Date().toISOString() }
      sent++
      await store.appendAudit({
        event: 'message_pushed',
        assignId: m.assignId,
        receiverId: m.receiverId,
        yzjId: m.yzjId,
        jti: m.jti
      })
    } catch (err) {
      errors.push({ key: m.key, assignId: m.assignId, receiverId: m.receiverId, error: String(err.message || err) })
      await store.appendAudit({
        event: 'message_push_failed',
        assignId: m.assignId,
        receiverId: m.receiverId,
        yzjId: m.yzjId,
        error: String(err.message || err)
      })
    }
  }
  await store.writePushed?.(pushed)
  return {
    ok: errors.length === 0,
    mode: 'live',
    selectedCount,
    messageCount: messages.length,
    sent,
    failed: errors.length,
    skipped,
    unmapped,
    errors
  }
}
