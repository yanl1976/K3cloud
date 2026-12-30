import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import { loadConfig, ROOT_DIR } from './config.js'
import { LocalStore } from './store.js'
import { syncPending, fetchPendingByAssignId, fetchAssignByAssignId, resolveAssignByProcInstId, isResubmitOnly } from './mapper.js'
import { issueToken, verifyToken } from './token.js'
import { submitDecision, ApprovalError } from './approval.js'
import { createWriter } from './writer/xmobile.js'
import { pushMessages, DEFAULT_MESSAGE_TOKEN_TTL_SECONDS } from './yunzhijia/messenger.js'
import { YunzhijiaClient, yunzhijiaConfig } from './yunzhijia/client.js'
import { resolveEntry, resolveBridgePage, BRIDGE_TOKEN_PARAM } from './entry.js'
import { matchValidationPath, proxyValidationRequest } from './validation-proxy.js'
import { loadBillDetailMap, loadBillDetail } from './bill-detail.js'
import { createFileIdentityStore, createIdentityResolver } from './identity.js'
import { createK3WebApi } from './k3webapi.js'
import { loadXmobileDetail } from './xmobile-reader.js'
import { applyXmobileToItem } from './xmobile-enrich.js'
import { AttachmentError, downloadAttachmentForItem } from './attachments.js'
import { applyTestApproverOverride, resolveOriginalView } from './test-override.js'
import { createRateLimiter, isInternalRequest, readBodyLimited } from './internal-guard.js'

const cfg = loadConfig()
const store = new LocalStore(cfg.dataDir)
const webApi = createK3WebApi(cfg)
const writer = await createWriter(cfg)
const identityStore = createFileIdentityStore(cfg.identityMapFile)
const identityResolver = createIdentityResolver({ loadIndex: identityStore.loadIndex, learn: identityStore.learn })
const billDetailMap = await loadBillDetailMap(path.join(ROOT_DIR, 'config', 'bill-detail-map.json'))
const app = express()

app.disable('x-powered-by')

// 云之家「配置数据中心」校验白名单代理：仅转发精确匹配的星空校验路径到内网 IIS
const PROXY_ALLOWED_METHODS = new Set(['GET', 'POST', 'HEAD'])
const validationProxyLimiter = createRateLimiter({ windowMs: 60000, max: cfg.validationProxyRateLimit })
app.use(async (req, res, next) => {
  if (!cfg.k3InternalServerUrl || !matchValidationPath(req.path, cfg.validationProxyPaths)) return next()
  if (!PROXY_ALLOWED_METHODS.has(req.method)) {
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: '不支持的请求方法' } })
  }
  const limiterKey = String(req.headers?.['x-real-ip'] || req.socket?.remoteAddress || req.ip || 'unknown')
  if (!validationProxyLimiter.allow(limiterKey)) {
    await store.appendAudit({
      event: 'validation_proxy_rate_limited', path: req.path, ip: req.ip
    }).catch(err => console.error('[audit]', err.message))
    return res.status(429).json({ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } })
  }
  let body
  try {
    body = await readBodyLimited(req, cfg.validationProxyMaxBodyBytes)
  } catch (err) {
    if (err.code === 'BODY_TOO_LARGE') {
      await store.appendAudit({
        event: 'validation_proxy_body_too_large', path: req.path, ip: req.ip
      }).catch(e => console.error('[audit]', e.message))
      return res.status(413).json({ error: { code: 'BODY_TOO_LARGE', message: '请求体过大' } })
    }
    throw err
  }
  try {
    const upstream = await proxyValidationRequest({
      targetBase: cfg.k3InternalServerUrl,
      reqPath: req.path,
      reqQuery: req.query,
      method: req.method,
      headers: req.headers,
      body: body.length ? body : undefined,
      timeoutMs: cfg.validationProxyTimeoutMs
    })
    await store.appendAudit({
      event: 'validation_proxy', path: req.path, status: upstream.status, ip: req.ip
    }).catch(err => console.error('[audit]', err.message))
    res.status(upstream.status)
    for (const [key, value] of Object.entries(upstream.headers)) res.setHeader(key, value)
    res.send(upstream.body)
  } catch (err) {
    await store.appendAudit({
      event: 'validation_proxy_failed', path: req.path, error: err.message, ip: req.ip
    }).catch(e => console.error('[audit]', e.message))
    res.status(502).type('application/json')
      .send(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: '星空内网校验服务暂不可用' } }))
  }
})

app.use(express.json({ limit: '16kb' }))
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  next()
})

function publicApproval(item) {
  const { receiverIds, operationNumber, locked, defaultResult, demo, testOverride, ...rest } = item
  // 已处理待办（或签他人已审/会签全部完成/任务已完成）：只读打开单据，底部按钮显示“已审核/已驳回”
  if (item.processed) {
    return {
      ...rest,
      buttons: [],
      processed: true,
      processedLabel: item.processedLabel || '已处理'
    }
  }
  // 驳回退回开始节点后的「重新提交」任务：中转不展示审批页，前端自动关闭退出
  if (isResubmitOnly(item)) return { ...rest, buttons: [], exitOnly: true }
  return rest
}

// xmobile 只读加载短 TTL 缓存：页面渲染/身份识别/提交前回源会多次读取同一 assignId
const xmobileCache = new Map()
function loadXmobileCached(assignId, username) {
  const key = `${assignId}\u0000${username || ''}`
  const now = Date.now()
  const hit = xmobileCache.get(key)
  if (hit && hit.expiresAt > now) return hit.promise
  const promise = loadXmobileDetail({ cfg, assignId, username }).then(
    detail => ({ ok: true, detail }),
    err => ({ ok: false, error: String(err.message || err) })
  )
  const entry = { promise, expiresAt: now + cfg.xmobileCacheTtlMs }
  xmobileCache.set(key, entry)
  promise.then(res => { if (!res.ok) entry.expiresAt = Date.now() + Math.min(3000, cfg.xmobileCacheTtlMs) })
  if (xmobileCache.size > 500) {
    for (const [k, v] of xmobileCache) if (v.expiresAt <= now) xmobileCache.delete(k)
    while (xmobileCache.size > 500) xmobileCache.delete(xmobileCache.keys().next().value)
  }
  return promise
}

function clearXmobileCache(assignId) {
  const prefix = `${assignId}\u0000`
  for (const key of xmobileCache.keys()) {
    if (key.startsWith(prefix)) xmobileCache.delete(key)
  }
}

// 用 xmobile 只读 LoadData 补齐单据头/明细/附件/轨迹/按钮/逐人状态；配置了标准 WebAPI 明细覆盖的类型再查询覆盖
async function enrichItem(item) {
  if (!item || item.demo === true) return item
  // 测试期审批人覆盖项：先用真实接收人视图加载 xmobile（按钮/状态/明细），最后再把展示审批人替换为测试人
  const source = resolveOriginalView(item)
  const receivers = (Array.isArray(source.receiverIds) ? source.receiverIds : [])
    .map(id => ({ receiverId: String(id), name: String(source.receiverUsers?.[id] || '') }))
  let userDetails = []
  if (!source.processed) {
    userDetails = await Promise.all(
      receivers.filter(r => r.name).map(r =>
        loadXmobileCached(source.assignId, r.name).then(res => ({ receiverId: r.receiverId, username: r.name, ...res }))
      )
    )
  }
  let integration = null
  if (source.processed || !userDetails.some(d => d.ok)) {
    integration = await loadXmobileCached(source.assignId, cfg.k3.username)
  }
  let enriched = applyXmobileToItem(source, userDetails, integration)
  if (billDetailMap && billDetailMap.types?.[source.objectTypeId]) {
    try {
      const override = await loadBillDetail({
        webApi,
        map: billDetailMap,
        objectTypeId: source.objectTypeId,
        keyValue: source.keyValue,
        billNo: source.billNo
      })
      if (override) {
        const summary = [...(enriched.billSummary || [])]
        const seen = new Set(summary.map(row => row.label))
        for (const row of override.summary || []) {
          if (!row.value || seen.has(row.label)) continue
          seen.add(row.label)
          summary.push(row)
        }
        const hasEntries = override.entries?.columns?.length && override.entries?.rows?.length
        enriched = {
          ...enriched,
          billSummary: summary,
          billEntries: hasEntries ? override.entries : enriched.billEntries
        }
      }
    } catch (err) {
      console.error('[bill-detail] WebAPI 明细覆盖查询失败:', err.message)
    }
  }
  return applyTestApproverOverride(enriched, cfg.testApproverOverride)
}

// 页面打开/提交前按 FASSIGNID 实时回源：或签他人已抢先审批、会签下一人激活、任务已完成时，
// 快照中的旧状态必须立即纠正；回源为空说明任务已不在在审，移除快照后继续查询该任务是否已处理，
// 已处理则返回只读“已审核”页面数据，让第二人仍可打开单据查看。
async function loadApprovalItem(assignId) {
  const id = String(assignId || '').trim()
  if (!id) return null
  // 演示/测试待办（demo=true）：不查星空、不因回源为空被移除，直接使用快照中的演示项
  const snapshot = await store.readSnapshot()
  const cached = snapshot.items?.[id]
  if (cached?.demo === true) return cached
  let fresh
  try {
    fresh = await fetchPendingByAssignId({ webApi, assignId: id })
  } catch (err) {
    console.error('[refresh] 回源待办失败:', err.message)
    return cached ? await enrichItem(cached) : null
  }
  if (fresh) {
    const enriched = await enrichItem(fresh)
    await store.replaceSnapshotItem(enriched).catch(err => console.error('[refresh] 替换快照失败:', err.message))
    return enriched
  }
  await store.removeSnapshotItem(id).catch(err => console.error('[refresh] 移除快照失败:', err.message))
  try {
    const handled = await fetchAssignByAssignId({ webApi, assignId: id })
    if (!handled) return null
    return await enrichItem(handled)
  } catch (err) {
    console.error('[refresh] 查询已处理待办失败:', err.message)
    return null
  }
}

function sendProcessedPage(res) {
  return res.status(409).type('text/html; charset=utf-8')
    .send('<!doctype html><meta charset="utf-8"><title>待办已处理</title><p style="font:16px sans-serif;padding:24px">该待办已处理或已完成，无需重复审批，请返回云之家待办列表。</p>')
}

function isInternalKeyValid(req) {
  const key = String(req.get('x-internal-key') || '')
  const a = Buffer.from(key)
  const b = Buffer.from(cfg.internalApiKey)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function publicHostnames() {
  try {
    return [new URL(cfg.publicBaseUrl).hostname.toLowerCase()]
  } catch {
    return []
  }
}

function requireInternalKey(req, res, next) {
  // 内部管理接口仅允许内网直连（带公网反代头或 Host 为公网域名的一律拒绝），并对所有方法生效
  if (!isInternalRequest(req, { allowed: cfg.internalAllowedCidrs, publicHosts: publicHostnames() })) {
    return res.status(403).json({ error: { code: 'INTERNAL_ONLY', message: '仅允许内网访问' } })
  }
  if (!isInternalKeyValid(req)) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '内网密钥无效' } })
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } })
  }
  next()
}

let lastSyncError = null
async function runSync() {
  const result = await syncPending({
    webApi,
    store,
    limit: cfg.syncLimit,
    pageSize: cfg.k3WebApiPageSize,
    transform: item => applyTestApproverOverride(item, cfg.testApproverOverride)
  })
  lastSyncError = null
  return result
}

app.get('/api/health', async (req, res) => {
  try {
    const snapshot = await store.readSnapshot()
    const internal = isInternalKeyValid(req)
    const payload = {
      ok: true,
      snapshotAt: snapshot.snapshotAt,
      pendingCount: Object.keys(snapshot.items || {}).length,
      writeMode: cfg.writeMode,
      sqlEnabled: false,
      lastSyncError: internal ? lastSyncError : (lastSyncError ? 'SYNC_FAILED' : null)
    }
    // 内部配置详情仅对携带有效 x-internal-key 的请求返回，避免公网暴露测试人/内部地址等运行细节
    if (internal) {
      Object.assign(payload, {
        webApiConfigured: Boolean(cfg.k3.serverUrl && cfg.k3.acctId && cfg.k3.appId && cfg.k3.appSecret),
        protocolConfirmed: Boolean(writer.protocol),
        publicBaseUrlConfigured: Boolean(cfg.publicBaseUrl),
        validationProxyEnabled: Boolean(cfg.k3InternalServerUrl),
        entryPathPrefix: cfg.k3PublicPathPrefix,
        messageTokenTtlSeconds: cfg.messageTokenTtlSeconds,
        testApproverOverride: cfg.testApproverOverride
          ? { id: cfg.testApproverOverride.id, name: cfg.testApproverOverride.name, since: cfg.testApproverOverride.since, objectTypes: cfg.testApproverOverride.objectTypes }
          : null
      })
    }
    res.json(payload)
  } catch (err) {
    res.status(500).json({ error: { code: 'HEALTH_ERROR', message: '健康检查失败' } })
  }
})

app.get('/style.css', (req, res) => {
  res.type('text/css').sendFile(path.join(ROOT_DIR, 'public', 'style.css'))
})

app.get('/app.js', (req, res) => {
  res.type('application/javascript').sendFile(path.join(ROOT_DIR, 'public', 'app.js'))
})

function publicPathPrefix() {
  try {
    const p = new URL(cfg.publicBaseUrl).pathname.replace(/\/+$/, '')
    return p === '/' ? '' : p
  } catch {
    return ''
  }
}

async function isTokenUsed(jti) {
  if (!jti) return false
  try {
    const decisions = await store.readDecisions()
    return Boolean(decisions.__usedTokens?.[jti])
  } catch {
    return false
  }
}

async function renderApprovalPage(res, { token, item, payload }) {
  // 已成功提交过审批的令牌不再渲染可操作页面（已处理待办仍可只读查看）
  if (!item.processed && await isTokenUsed(payload?.jti)) {
    return res.status(409).type('text/html; charset=utf-8')
      .send('<!doctype html><meta charset="utf-8"><title>审批链接已使用</title><p style="font:16px sans-serif;padding:24px">该审批链接已使用，如需查看请返回云之家待办列表。</p>')
  }
  const html = await fs.readFile(path.join(ROOT_DIR, 'public', 'index.html'), 'utf8')
  const assetPrefix = publicPathPrefix()
  const data = JSON.stringify({ token, approval: publicApproval(item), apiBase: assetPrefix })
    .replace(/</g, '\\u003c')
  await store.appendAudit({
    event: 'message_opened',
    assignId: payload.assignId,
    receiverId: payload.receiverId,
    jti: payload.jti,
    processed: Boolean(item.processed)
  }).catch(err => console.error('[audit]', err.message))
  // 允许加载云之家官方 JS 桥 qing.js（静态脚本域 static.yunzhijia.com）用于原生关闭当前 WebView
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://static.yunzhijia.com; connect-src 'self' https://static.yunzhijia.com https://www.yunzhijia.com; frame-src 'self' xuntong: cloudhub: https://static.yunzhijia.com https://www.yunzhijia.com; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors *")
  const rendered = html.replace('__APPROVAL_JSON__', data).split('__ASSET_PREFIX__').join(assetPrefix)
  res.type('text/html; charset=utf-8').send(rendered)
}

app.get('/a/:token', async (req, res) => {
  const v = verifyToken(req.params.token, cfg.tokenSecret)
  if (!v.ok) {
    return res.status(401).type('text/html; charset=utf-8')
      .send('<!doctype html><meta charset="utf-8"><title>审批链接无效</title><p style="font:16px sans-serif;padding:24px">审批链接无效或已过期，请联系发起人重新发送。</p>')
  }
  const item = await loadApprovalItem(v.payload.assignId)
  if (!item) {
    return res.status(404).type('text/html; charset=utf-8')
      .send('<!doctype html><meta charset="utf-8"><title>待办已处理</title><p style="font:16px sans-serif;padding:24px">该待办已处理或已完成，请返回云之家待办列表。</p>')
  }
  await renderApprovalPage(res, { token: req.params.token, item, payload: v.payload })
})

app.get('/api/approval/:token', async (req, res) => {
  const v = verifyToken(req.params.token, cfg.tokenSecret)
  if (!v.ok) return res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '审批链接无效或已过期' } })
  const item = await loadApprovalItem(v.payload.assignId)
  if (!item) return res.status(404).json({ error: { code: 'ASSIGN_NOT_FOUND', message: '该待办已处理或已完成' } })
  if (!item.processed && await isTokenUsed(v.payload.jti)) {
    return res.status(409).json({ error: { code: 'TOKEN_USED', message: '该审批链接已使用' } })
  }
  res.json({ token: req.params.token, approval: publicApproval(item) })
})

// 附件白名单下载：验签 → 按待办单据校验 BOS_Attachment(FID) 归属 → 标准分块下载/原生回退
app.get('/api/approval/:token/attachment/:attId', async (req, res) => {
  let assignId = ''
  const attId = String(req.params.attId || '').trim()
  try {
    const v = verifyToken(req.params.token, cfg.tokenSecret)
    if (!v.ok) return res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '审批链接无效或已过期' } })
    assignId = v.payload.assignId
    const item = await loadApprovalItem(assignId)
    if (!item) return res.status(404).json({ error: { code: 'ASSIGN_NOT_FOUND', message: '该待办已处理或已完成' } })
    const file = await downloadAttachmentForItem({ webApi, cfg, item, attId })
    await store.appendAudit({
      event: 'attachment_downloaded',
      assignId: item.assignId,
      attId,
      source: file.source,
      size: file.buffer.length
    }).catch(err => console.error('[audit]', err.message))
    res.setHeader('Content-Type', file.contentType)
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`)
    res.setHeader('Content-Length', String(file.buffer.length))
    res.send(file.buffer)
  } catch (err) {
    const status = err instanceof AttachmentError ? err.status : 500
    const code = err instanceof AttachmentError ? err.code : 'ATTACHMENT_ERROR'
    await store.appendAudit({
      event: 'attachment_failed',
      assignId,
      attId,
      code,
      error: String(err.message || err)
    }).catch(e => console.error('[audit]', e.message))
    res.status(status).json({ error: { code, message: err.message } })
  }
})

// 云之家内嵌页自动识别当前登录用户：前端通过 qing.call('getPersonInfo') 取得用户信息后回传，
// 服务端按云之家 openid/FEID 映射到星空 FUSERID，再与待办接收人比对，自动绑定审批人身份。
app.post('/api/approval/identity', async (req, res) => {
  try {
    const v = verifyToken(req.body?.token, cfg.tokenSecret)
    if (!v.ok) return res.status(401).json({ error: { code: 'TOKEN_INVALID', message: '审批链接无效或已过期' } })
    const item = await loadApprovalItem(v.payload.assignId)
    if (!item) return res.status(404).json({ error: { code: 'ASSIGN_NOT_FOUND', message: '该待办已处理或已完成' } })
    if (item.processed) return res.json({ ok: true, matched: false, reason: 'PROCESSED' })
    const person = req.body?.person && typeof req.body.person === 'object' ? req.body.person : null
    const result = person
      ? await identityResolver.resolveIdentityForItem(item, person)
      : { matched: false, reason: 'NO_PERSON' }
    await store.appendAudit({
      event: 'identity_resolved',
      assignId: item.assignId,
      matched: Boolean(result.matched),
      receiverId: result.receiverId || '',
      source: result.source || '',
      reason: result.reason || '',
      eligible: Boolean(result.eligible)
    }).catch(err => console.error('[audit]', err.message))
    const { cloudUserId, cloudOpenId, ...safe } = result
    res.json({ ok: true, ...safe })
  } catch (err) {
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } })
  }
})

app.post('/api/approval/decision', async (req, res) => {
  try {
    // 提交前强制回源刷新，确保或签/会签状态与页面一致（例如他人已抢先处理）
    const v = verifyToken(req.body?.token, cfg.tokenSecret)
    if (v.ok) await loadApprovalItem(v.payload.assignId)
    const record = await submitDecision({
      token: req.body?.token,
      actionResult: req.body?.actionResult,
      disposition: req.body?.disposition,
      receiverId: req.body?.receiverId,
      secret: cfg.tokenSecret,
      store,
      writer
    })
    if (v.ok) clearXmobileCache(v.payload.assignId)
    res.json({ ok: true, decisionId: record.decisionId, status: record.status })
  } catch (err) {
    if (err instanceof ApprovalError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } })
    }
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } })
  }
})

// 内部接口统一守卫：任意 HTTP 方法先做内网直连与密钥校验，再按方法/路由分发，
// 避免 GET 等非 POST 请求绕过路由级守卫落入框架默认 404（Cannot GET ...）
app.use('/api/internal', requireInternalKey)

app.post('/api/internal/issue-token', async (req, res) => {
  const assignId = String(req.body?.assignId || '').trim()
  if (!assignId) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: '缺少 assignId' } })
  const snapshot = await store.readSnapshot()
  const item = snapshot.items[assignId]
  if (!item) return res.status(404).json({ error: { code: 'ASSIGN_NOT_FOUND', message: '待办不在当前快照中' } })
  const receiverId = String(req.body?.receiverId || item.receiverIds[0] || '')
  const token = issueToken({
    assignId, procInstId: item.procInstId, receiverId,
    secret: cfg.tokenSecret, ttlSeconds: cfg.tokenTtlSeconds
  })
  const origin = cfg.publicBaseUrl || `${req.protocol}://${req.get('host')}`
  const url = `${origin}/a/${token}`
  await store.appendAudit({ event: 'token_issued', assignId, receiverId, procInstId: item.procInstId })
  res.json({ ok: true, token, url, expiresIn: cfg.tokenTtlSeconds })
})

app.post('/api/internal/push-messages', async (req, res) => {
  try {
    const yzjCfg = yunzhijiaConfig(process.env)
    const contactClient = yzjCfg.contactToken ? new YunzhijiaClient(yzjCfg) : null
    const result = await pushMessages({
      store,
      userMapFile: cfg.userMapFile,
      contactClient,
      tokenSecret: cfg.tokenSecret,
      publicBaseUrl: cfg.publicBaseUrl || `${req.protocol}://${req.get('host')}`,
      ttlSeconds: cfg.messageTokenTtlSeconds,
      mode: req.body?.mode || 'dry_run',
      limit: Number(req.body?.limit || 10),
      assignId: String(req.body?.assignId || ''),
      force: Boolean(req.body?.force)
    })
    res.json(result)
  } catch (err) {
    res.status(502).json({ error: { code: 'PUSH_FAILED', message: err.message } })
  }
})

app.post('/api/internal/sync', async (req, res) => {
  try {
    res.json({ ok: true, ...(await runSync()) })
  } catch (err) {
    lastSyncError = err.message
    res.status(502).json({ error: { code: 'SYNC_FAILED', message: err.message } })
  }
})

// 方案 A 同形变形入口：沿用星空现有链接格式，仅在带 bridge_token 时渲染复刻页
app.use(async (req, res, next) => {
  if (req.method !== 'GET') return next()
  try {
    const snapshot = await store.readSnapshot()
    const origin = cfg.publicBaseUrl || `${req.protocol}://${req.get('host')}`

    if (req.query?.[BRIDGE_TOKEN_PARAM] || req.query?.bridgeToken) {
      const page = resolveBridgePage({
        path: req.path,
        query: req.query,
        items: snapshot.items,
        tokenSecret: cfg.tokenSecret
      })
      if (page.reason === 'NOT_ENTRY_PATH') return next()
      const token = String(req.query[BRIDGE_TOKEN_PARAM] || req.query.bridgeToken)
      if (!page.ok) {
        // 已处理待办不在在审快照中：令牌验签通过后按 assignId 回源，第二人仍可只读打开单据
        if (page.reason === 'ASSIGN_NOT_FOUND' && page.payload?.assignId) {
          const handled = await loadApprovalItem(page.payload.assignId)
          if (handled) {
            return await renderApprovalPage(res, { token, item: handled, payload: page.payload })
          }
        }
        await store.appendAudit({
          event: 'k3_entry_rejected',
          pkId: String(req.query?.pkId || ''),
          reason: page.reason,
          ip: req.ip
        }).catch(err => console.error('[audit]', err.message))
        return res.status(page.status).type('text/html; charset=utf-8')
          .send(`<!doctype html><meta charset="utf-8"><title>审批链接无效</title><p style="font:16px sans-serif;padding:24px">${page.message}，请联系流程发起人重新发送。</p>`)
      }
      const fresh = await loadApprovalItem(page.item.assignId)
      if (!fresh) return sendProcessedPage(res)
      return await renderApprovalPage(res, { token, item: fresh, payload: page })
    }

    const entryArgs = {
      path: req.path,
      query: req.query,
      items: snapshot.items,
      acctId: cfg.k3.acctId,
      tokenSecret: cfg.tokenSecret,
      ttlSeconds: cfg.messageTokenTtlSeconds,
      origin,
      prefix: cfg.k3PublicPathPrefix
    }
    let result = resolveEntry(entryArgs)
    // 云之家消息即时到达，而快照按 SYNC_INTERVAL_MS 周期同步：入口未命中时按 pkId 实时回源一次，
    // 避免刚发起的单据在同步间隔内被误判“已处理”，同时兜底待办数超过 SYNC_LIMIT 的老单。
    if (!result.ok && result.reason === 'ASSIGN_NOT_FOUND' && result.pkId) {
      let targetAssignId = result.pkId
      let fresh = await fetchPendingByAssignId({ webApi, assignId: targetAssignId })
        .catch(err => { console.error('[entry] 回源待办失败', err.message); return null })
      if (fresh) fresh = applyTestApproverOverride(fresh, cfg.testApproverOverride) || fresh
      if (!fresh) {
        // pkId 可能是流程实例 ID（FPROCINSTID）：WF_MyProcInst → 单据编号 → 待办/已办任务
        const resolved = await resolveAssignByProcInstId({ webApi, procInstId: result.pkId })
          .catch(err => { console.error('[entry] 按流程实例回源失败', err.message); return { assignId: '', ambiguous: false } })
        if (resolved.ambiguous) {
          return res.status(409).type('text/html; charset=utf-8')
            .send('<!doctype html><meta charset="utf-8"><title>审批链接无效</title><p style="font:16px sans-serif;padding:24px">该流程存在多个在审任务，请从云之家待办消息重新进入。</p>')
        }
        if (resolved.assignId && resolved.assignId !== targetAssignId) {
          targetAssignId = resolved.assignId
          fresh = await fetchPendingByAssignId({ webApi, assignId: targetAssignId })
            .catch(err => { console.error('[entry] 回源待办失败', err.message); return null })
          if (fresh) fresh = applyTestApproverOverride(fresh, cfg.testApproverOverride) || fresh
        }
      }
      if (fresh) {
        await store.mergeSnapshotItem(fresh).catch(err => console.error('[entry] 合并快照失败', err.message))
        result = resolveEntry({ ...entryArgs, items: { ...snapshot.items, [fresh.assignId]: fresh } })
        if (result.ok) {
          await store.appendAudit({
            event: 'k3_entry_refreshed',
            pkId: result.pkId,
            assignId: result.assignId,
            ip: req.ip
          }).catch(err => console.error('[audit]', err.message))
        }
      } else {
        // 任务已处理（或签他人已审/会签已完成）：允许第二人继续进入只读“已审核”页面
        const handled = await fetchAssignByAssignId({ webApi, assignId: targetAssignId })
          .catch(err => { console.error('[entry] 回源已处理待办失败', err.message); return null })
        if (handled) {
          result = resolveEntry({ ...entryArgs, items: { ...snapshot.items, [handled.assignId]: handled } })
          if (result.ok) {
            await store.appendAudit({
              event: 'k3_entry_processed',
              pkId: result.pkId,
              assignId: result.assignId,
              ip: req.ip
            }).catch(err => console.error('[audit]', err.message))
          }
        }
      }
    }
    if (result.reason === 'NOT_ENTRY_PATH') return next()
    if (!result.ok) {
      await store.appendAudit({
        event: 'k3_entry_rejected',
        pkId: String(req.query?.pkId || req.query?.pkid || ''),
        reason: result.reason,
        ip: req.ip
      }).catch(err => console.error('[audit]', err.message))
      return res.status(result.status).type('text/html; charset=utf-8')
        .send(`<!doctype html><meta charset="utf-8"><title>审批链接无效</title><p style="font:16px sans-serif;padding:24px">${result.message}，请联系流程发起人重新发送。</p>`)
    }
    await store.appendAudit({
      event: 'k3_entry_hit',
      pkId: result.pkId,
      assignId: result.assignId,
      acctId: result.acctId,
      receiverId: result.receiverId,
      multiReceiver: result.multiReceiver,
      ambiguous: result.ambiguous,
      ip: req.ip
    }).catch(err => console.error('[audit]', err.message))
    res.redirect(302, result.url)
  } catch (err) {
    next(err)
  }
})

if (process.env.DEBUG_UNKNOWN_ROUTES === '1') {
  app.use((req, res, next) => {
    store.appendAudit({
      event: 'unmatched_request',
      method: req.method,
      path: req.path,
      queryKeys: Object.keys(req.query || {}),
      ua: String(req.get('user-agent') || '').slice(0, 160),
      ip: req.ip
    }).catch(err => console.error('[audit]', err.message))
    next()
  })
}

// 统一 404：不返回框架默认文案（Cannot GET ...），避免暴露路由与方法信息
app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } })
})

// 统一错误处理：不向客户端暴露异常堆栈与内部路径（NODE_ENV 未设置时 Express 默认会输出堆栈）
app.use((err, req, res, next) => {
  console.error('[unhandled]', err?.stack || err?.message || err)
  if (res.headersSent) return next(err)
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } })
})

const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`[approval-bridge] listening ${cfg.host}:${cfg.port} writeMode=${cfg.writeMode}`)
})

if (cfg.syncIntervalMs > 0) {
  runSync().catch(err => { lastSyncError = err.message; console.error('[sync]', err.message) })
  setInterval(() => {
    runSync().catch(err => { lastSyncError = err.message; console.error('[sync]', err.message) })
  }, cfg.syncIntervalMs).unref()
}

export async function stop() {
  await new Promise(resolve => server.close(resolve))
}

async function shutdown() {
  await stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
