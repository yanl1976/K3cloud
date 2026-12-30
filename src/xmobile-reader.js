// 星空移动审批页（xmobile）只读加载链解析：
// SignLogin → GetDynamicFormConfig → CallByUrl(loadUrl) → LoadData（不调用 ButtonClick，不写数据）
// 返回单据头摘要、明细表、附件列表、审批轨迹/当前节点接收人、当前登录人可见按钮。
// 说明：LoadData 的明细/表头模板由星空各单据类型移动表单元数据决定（逐类型不同），
// 对移动表单无明细的单据类型可在 config/bill-detail-map.json 用标准 WebAPI 配置覆盖。
import { buildMobileSign } from './writer/passport.js'

export function createCookieJar() {
  const jar = new Map()
  return {
    capture(res) {
      for (const raw of res.headers?.getSetCookie?.() || []) {
        const first = String(raw).split(';')[0]
        const idx = first.indexOf('=')
        if (idx > 0) jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim())
      }
    },
    header() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    },
    size() { return jar.size }
  }
}

export function parseLoadDataActions(text) {
  let json = null
  try { json = JSON.parse(text) } catch { return [] }
  return Array.isArray(json) ? json : []
}

function findAction(actions, name) {
  return (actions || []).find(a => a && a.actionname === name) || null
}

function findJsMethod(actions, actionNameRe) {
  const inv = findAction(actions, 'invokeMobileClientJsMethod')
  const params = Array.isArray(inv?.params) ? inv.params : []
  return params.find(p => p && actionNameRe.test(String(p.actionName || ''))) || null
}

function flattenButtonKeys(buttons, out = new Set()) {
  for (const b of buttons || []) {
    if (!b) continue
    if (b.key) out.add(String(b.key))
    if (Array.isArray(b.sub_button)) flattenButtonKeys(b.sub_button, out)
  }
  return out
}

function collectButtons(buttons, out = []) {
  for (const b of buttons || []) {
    if (!b) continue
    const key = String(b.key || '')
    if (key === 'Consent') {
      const text = String(b.name || '')
      const resubmit = text.includes('重新提交')
      out.push({
        key: 'Consent',
        text,
        operationKey: resubmit ? 'Submit' : 'Audit',
        approvalType: 'Forward',
        resubmit,
        visible: true
      })
    } else if (key === 'Reject') {
      out.push({
        key: 'Reject',
        text: String(b.name || '驳回重审'),
        operationKey: 'Reject',
        approvalType: 'Reject',
        resubmit: false,
        visible: true
      })
    }
    if (Array.isArray(b.sub_button)) collectButtons(b.sub_button, out)
  }
  return out
}

// 从 LoadData 的 UpdateControlStates.FTABMENUFIELD 解析当前登录用户可见按钮树
// 返回 { buttons: 仅 Consent/Reject（与一期能力一致）, buttonKeys: 全部按钮 key }
export function parseButtons(actions) {
  const ucs = findAction(actions, 'UpdateControlStates')
  const params = Array.isArray(ucs?.params) ? ucs.params : []
  const tab = params.find(p => p && p.key === 'FTABMENUFIELD')
  if (!tab || !tab.value) return { buttons: [], buttonKeys: [] }
  let tree = null
  try { tree = JSON.parse(tab.value) } catch { return { buttons: [], buttonKeys: [] } }
  const raw = Array.isArray(tree?.button) ? tree.button : []
  return {
    buttons: collectButtons(raw, []),
    buttonKeys: [...flattenButtonKeys(raw)]
  }
}

function cleanValue(value) {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

// 单据头摘要：loadBillHeaderListHtml 的 list + otherList
export function parseHeader(param) {
  const out = []
  const seen = new Set()
  for (const row of [...(param?.list || []), ...(param?.otherList || [])]) {
    const label = cleanValue(row?.title)
    const value = cleanValue(row?.value)
    if (!label || !value || seen.has(label)) continue
    seen.add(label)
    out.push({ label, value })
  }
  return out
}

// 明细：loadBillDetaileList 的 list[].table（cols/rows），多块按列并集合并
export function parseEntries(param, { maxRows = 200 } = {}) {
  const blocks = Array.isArray(param?.list) ? param.list : []
  const columns = []
  const colByLabel = new Map()
  const colKeys = new Set()
  const addColumn = (key, label) => {
    if (!key || colKeys.has(key)) return
    colKeys.add(key)
    columns.push({ key, label: label || key })
  }
  const rows = []
  for (const block of blocks) {
    const rawCols = block?.table?.cols
    const cols = Array.isArray(rawCols)
      ? (Array.isArray(rawCols[0]) ? rawCols[0] : rawCols)
      : []
    const blockLabelToKey = new Map()
    for (const col of cols) {
      const key = String(col?.colKey || col?.colCaption || '').trim()
      const label = String(col?.colCaption || col?.colKey || '').trim()
      if (!key) continue
      addColumn(key, label)
      if (label) blockLabelToKey.set(label, key)
    }
    const tableRows = Array.isArray(block?.table?.rows) ? block.table.rows : []
    if (tableRows.length) {
      for (const rawRow of tableRows) {
        if (rows.length >= maxRows) break
        const cells = Array.isArray(rawRow) ? rawRow : [rawRow]
        const row = {}
        for (const cell of cells) {
          if (!cell || typeof cell !== 'object') continue
          for (const [label, value] of Object.entries(cell)) {
            const key = blockLabelToKey.get(label) || label
            if (!colKeys.has(key)) addColumn(key, label)
            row[key] = cleanValue(value)
          }
        }
        if (Object.keys(row).length) rows.push(row)
      }
      continue
    }
    const dataRows = Array.isArray(block?.data) ? block.data : []
    for (const rawRow of dataRows) {
      if (rows.length >= maxRows) break
      const cells = Array.isArray(rawRow) ? rawRow : []
      const row = {}
      for (const cell of cells) {
        const label = cleanValue(cell?.title)
        if (!label) continue
        const key = blockLabelToKey.get(label) || label
        if (!colKeys.has(key)) addColumn(key, label)
        row[key] = cleanValue(cell?.text)
      }
      if (Object.keys(row).length) rows.push(row)
    }
  }
  return { columns, rows }
}

// 流程历史与当前节点：loadBillFlowList
export function parseFlow(param) {
  const nodes = Array.isArray(param?.flowList) ? param.flowList : []
  const trace = []
  const currentReceivers = []
  for (const node of nodes) {
    const nodeName = cleanValue(node?.activityName)
    const nodeAction = cleanValue(node?.actionResult)
    const nodeOpinion = cleanValue(node?.opinion)
    const nodeTime = [cleanValue(node?.flowDate), cleanValue(node?.flowTime)].filter(Boolean).join(' ')
    const receivers = Array.isArray(node?.receivers) ? node.receivers : []
    if (Number(node?.activityState) === 2 && receivers.length) {
      for (const r of receivers) {
        currentReceivers.push({
          receiverId: String(r?.id ?? '').trim(),
          name: cleanValue(r?.name),
          actionResult: cleanValue(r?.actionResult),
          disposition: cleanValue(r?.disPosition),
          completedTime: cleanValue(r?.completeTime),
          state: cleanValue(r?.actionResult) ? 'done' : 'active'
        })
      }
    }
    if (!receivers.length) {
      if (nodeName || nodeAction || nodeOpinion || nodeTime) {
        trace.push({ node: nodeName, approver: '', action: nodeAction, opinion: nodeOpinion, time: nodeTime })
      }
      continue
    }
    for (const r of receivers) {
      const action = cleanValue(r?.actionResult) || nodeAction
      const opinion = cleanValue(r?.disPosition) || nodeOpinion
      const time = cleanValue(r?.completeTime) || nodeTime
      if (!action && !opinion && !time && !cleanValue(r?.name)) continue
      trace.push({ node: nodeName, approver: cleanValue(r?.name), action, opinion, time })
    }
  }
  return {
    procInstStatus: cleanValue(param?.procInstStatus),
    procInstNumber: cleanValue(param?.procInstNumber),
    flowList: nodes,
    trace,
    currentReceivers
  }
}

// 附件列表：loadBillAttachmentList 的 imgList + fileList
export function parseAttachments(param) {
  const out = []
  const seen = new Set()
  const add = (item, kind) => {
    const attId = String(item?.attid ?? item?.attId ?? item?.id ?? '').trim()
    if (!attId || seen.has(attId)) return
    seen.add(attId)
    const name = cleanValue(item?.name ?? item?.attName ?? item?.fileName ?? item?.attname)
    const ext = cleanValue(item?.extdoc ?? item?.ext ?? item?.extName ?? '').replace(/^\./, '').toLowerCase()
    out.push({ attId, name: name || attId, ext, url: cleanValue(item?.url), kind })
  }
  for (const item of param?.imgList || []) add(item, 'image')
  for (const item of param?.fileList || []) add(item, 'file')
  return out
}

export function parseXmobileLoadData(text) {
  const actions = parseLoadDataActions(text)
  if (!actions.length) throw new Error('xmobile LoadData 返回为空或格式异常')
  const { buttons, buttonKeys } = parseButtons(actions)
  const headerParam = findJsMethod(actions, /loadBillHeaderListHtml/)?.param || null
  const detailParam = findJsMethod(actions, /loadBillDetaileList/)?.param || null
  const attachmentParam = findJsMethod(actions, /loadBillAttachmentList/)?.param || null
  const flowParam = findJsMethod(actions, /loadBillFlowList/)?.param || null
  const header = parseHeader(headerParam)
  const entries = parseEntries(detailParam)
  const attachments = parseAttachments(attachmentParam)
  const flow = parseFlow(flowParam)
  return {
    buttons,
    buttonKeys,
    header,
    entries,
    attachments,
    trace: flow.trace,
    currentReceivers: flow.currentReceivers,
    procInstStatus: flow.procInstStatus,
    procInstNumber: flow.procInstNumber,
    flowList: flow.flowList
  }
}

function buildCustparam(assignId) {
  return `fromDistribute@true;AssignId@${assignId};`
}

function createXmobileCaller({ base, handlerUrl, timeoutMs, fetchImpl }) {
  const jar = createCookieJar()
  const xm = async (body) => {
    const res = await fetchImpl(handlerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(jar.size() ? { Cookie: jar.header() } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
    jar.capture(res)
    return res.text()
  }
  return { jar, xm }
}

async function signLogin({ k3, xm, assignId, username }) {
  const { sign64 } = buildMobileSign({
    acctId: k3.acctId,
    username,
    appId: k3.appId,
    appSecret: k3.appSecret
  })
  const text = await xm({
    apiName: 'Login',
    loginType: 'SignLogin',
    lcid: Number(k3.lcId || 2052),
    entryRole: 'oo',
    acctId: k3.acctId,
    appId: '',
    formId: 'MOB_XWFBillDetail',
    formType: 'mobile',
    pkId: String(assignId),
    custparam: buildCustparam(assignId),
    userName: '',
    sign: sign64,
    timestamp: '',
    isDebug: ''
  })
  let json = null
  try { json = JSON.parse(text) } catch { /* ignore */ }
  if (Number(json?.LoginResultType) !== 1) {
    const msg = json?.Message || String(text || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 120) || '未知错误'
    throw new Error(`xmobile 免登失败（LoginResultType=${json?.LoginResultType ?? '?'}）：${msg}`)
  }
  return json
}

// 只读加载指定待办详情（username 为空时用配置的集成用户，返回只读视图）
export async function loadXmobileDetail({ cfg, assignId, username, fetchImpl = fetch, timeoutMs } = {}) {
  const k3 = cfg?.k3 || cfg || {}
  const base = String(k3.serverUrl || '').replace(/\/+$/, '')
  const id = String(assignId || '').trim()
  if (!base || !k3.acctId || !k3.appId || !k3.appSecret) throw new Error('xmobile 只读加载缺少 K3 配置')
  if (!id) throw new Error('xmobile 只读加载缺少 assignId')
  const user = String(username || k3.username || '').trim()
  if (!user) throw new Error('xmobile 只读加载缺少登录用户姓名')
  const timeout = Number(timeoutMs || cfg?.xmobileHttpTimeoutMs || 15000)
  const handlerUrl = `${base}/xmobile/XMobileHandler.ashx`
  const { jar, xm } = createXmobileCaller({ base, handlerUrl, timeoutMs: timeout, fetchImpl })
  // 先打开壳页面拿 ASP.NET 会话 Cookie（静态页不消耗 sign）
  try {
    const shell = await fetchImpl(`${base}/xmobile/cloud.html`, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeout)
    })
    jar.capture(shell)
    await shell.text().catch(() => '')
  } catch { /* 壳页面失败不阻断 */ }

  await signLogin({ k3, xm, assignId: id, username: user })

  const provisionalPageId = `MOB_XWFBillDetail-${Date.now()}`
  const custparam = buildCustparam(id)
  const configText = await xm({
    ApiName: 'Call',
    servicename: 'MobileFormMetaDataService',
    methodname: 'GetDynamicFormConfig',
    pageID: 'MOB_XWFBillDetail',
    pparams: [{ layoutID: '', formType: 'mobile', pageID: provisionalPageId, formID: 'MOB_XWFBillDetail', pk: id, custparam }]
  })
  let configJson = null
  try { configJson = JSON.parse(configText) } catch { /* ignore */ }
  const detailCfg = configJson?.params?.[0] || configJson || {}
  const pageId = detailCfg.pageId || provisionalPageId
  const serviceName = detailCfg.serviceName || 'service1400'
  if (detailCfg.loadUrl) await xm({ ApiName: 'CallByUrl', url: detailCfg.loadUrl })
  const loadText = await xm({ ApiName: 'Call', servicename: serviceName, methodname: 'LoadData', pageID: pageId, pparams: [] })
  const parsed = parseXmobileLoadData(loadText)
  return { ...parsed, loginUser: user, pageId }
}

// 原生移动附件流式下载（兼容文件服务器与数据库存储两种附件），以移动会话登录后按 attid 取文件
export async function downloadAttachmentNative({ cfg, attId, assignId, username, fetchImpl = fetch, timeoutMs } = {}) {
  const k3 = cfg?.k3 || cfg || {}
  const base = String(k3.serverUrl || '').replace(/\/+$/, '')
  const id = String(attId || '').trim()
  if (!base || !k3.acctId || !k3.appId || !k3.appSecret) throw new Error('原生附件下载缺少 K3 配置')
  if (!id) throw new Error('原生附件下载缺少附件内码')
  const user = String(username || k3.username || '').trim()
  const timeout = Number(timeoutMs || cfg?.xmobileHttpTimeoutMs || 15000)
  const handlerUrl = `${base}/xmobile/XMobileHandler.ashx`
  const { jar, xm } = createXmobileCaller({ base, handlerUrl, timeoutMs: timeout, fetchImpl })
  try {
    const shell = await fetchImpl(`${base}/xmobile/cloud.html`, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeout)
    })
    jar.capture(shell)
    await shell.text().catch(() => '')
  } catch { /* ignore */ }
  await signLogin({ k3, xm, assignId: String(assignId || id), username: user })
  const res = await fetchImpl(`${base}/xmobile/XMobileAttachmentHandler.ashx?method=getfile&attid=${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: { Cookie: jar.header() },
    signal: AbortSignal.timeout(timeout)
  })
  if (!res.ok) throw new Error(`原生附件下载失败（HTTP ${res.status}）`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (!buffer.length) throw new Error('原生附件下载返回空文件')
  return {
    buffer,
    contentType: String(res.headers?.get?.('content-type') || 'application/octet-stream'),
    contentDisposition: String(res.headers?.get?.('content-disposition') || '')
  }
}
