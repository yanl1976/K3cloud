// 权威映射链路：T_WF_ACTINST/ASSIGN + T_WF_PROCINST + T_WF_PIBIMAP + T_WF_APPROVALASSIGN
// 口径与 docs/审批中间件-业务单据映射与流程分析.md 2.2/4.1/4.2 节一致

export const PENDING_SQL = `
SELECT TOP (@limit)
  a.FASSIGNID, a.FACTINSTID, a.FPROCINSTID, a.FSENDERID,
  a.FCREATETIME AS assignCreateTime, a.FCOMPLETEDTIME AS assignCompletedTime,
  a.FRECEIVERNAMES, a.FATTACHCOUNT,
  act.FACTIVITYID, act.FSTATUS AS actStatus,
  al.FACTNAME,
  p.FPROCDEFID, p.FNUMBER AS procNumber, p.FBILLNO AS procBillNo,
  p.FSTATUS AS procStatus, p.FORIGINATORID, ui.FNAME AS initiatorName,
  p.FCREATETIME AS procCreateTime, p.FSUMMARY,
  m.FOBJECTTYPEID, m.FKEYVALUE,
  aa.FAPPROVALACTION, aa.FISALLOWFORWARD, aa.FISALLOWBATCHDEAL,
  aa.FISALLOWADDSIGN, aa.FISALLOWPASSROUND, aa.FREJECTRETURNACT,
  aa.FISREJECTSTARTNODE, aa.FDEFAULTRESULT, aa.FISLOCKED, aa.FOPERATIONNUMBER,
  aa.FPOLICYXML,
  STUFF((SELECT ',' + CAST(r2.FRECEIVERID AS VARCHAR(50))
         FROM T_WF_RECEIVER r2 WHERE r2.FASSIGNID = a.FASSIGNID
         FOR XML PATH('')), 1, 1, '') AS receiverIds,
  STUFF((SELECT '|' + CAST(r2.FRECEIVERID AS VARCHAR(50)) + ':' + ISNULL(u2.FNAME, '')
         FROM T_WF_RECEIVER r2 LEFT JOIN T_SEC_USER u2 ON u2.FUSERID = r2.FRECEIVERID
         WHERE r2.FASSIGNID = a.FASSIGNID
         FOR XML PATH('')), 1, 1, '') AS receiverUsers,
  STUFF((SELECT '|' + CAST(ai.FRECEIVERID AS VARCHAR(50)) + ':' + ISNULL(CAST(ai.FSTATUS AS VARCHAR(10)), '') + ':' + ISNULL(ai.FACTIONRESULT, '') + ':' + ISNULL(CONVERT(VARCHAR(19), ai.FCOMPLETEDTIME, 120), '')
         FROM T_WF_APPROVALITEM ai WHERE ai.FAPPROVALASSIGNID = aa.FAPPROVALASSIGNID
         FOR XML PATH('')), 1, 1, '') AS approvalItems
FROM T_WF_ASSIGN a
INNER JOIN T_WF_ACTINST act ON act.FACTINSTID = a.FACTINSTID
INNER JOIN T_WF_PROCINST p ON p.FPROCINSTID = act.FPROCINSTID
INNER JOIN T_WF_PIBIMAP m ON m.FPROCINSTID = p.FPROCINSTID
LEFT JOIN T_WF_ACTINST_L al ON al.FACTINSTID = act.FACTINSTID AND al.FLOCALEID = 2052
LEFT JOIN T_SEC_USER ui ON ui.FUSERID = p.FORIGINATORID
LEFT JOIN T_WF_APPROVALASSIGN aa ON aa.FASSIGNID = a.FASSIGNID
WHERE act.FSTATUS = '2' AND a.FSTATUS = '0' AND p.FSTATUS = '2'
  AND m.FOBJECTTYPEID IS NOT NULL AND m.FKEYVALUE IS NOT NULL
ORDER BY a.FCREATETIME DESC
`

// 单条待办实时回源：云之家消息即时到达，而快照按 SYNC_INTERVAL_MS 周期同步，
// 入口未命中快照时必须按 FASSIGNID 直接查一次数据库，避免刚发起的单据在同步间隔内被误判“已处理”。
export const PENDING_BY_ASSIGN_SQL = PENDING_SQL
  .replace('SELECT TOP (@limit)', 'SELECT TOP (1)')
  .replace('ORDER BY a.FCREATETIME DESC', '  AND a.FASSIGNID = @assignId\nORDER BY a.FCREATETIME DESC')

// 已处理待办：按 FASSIGNID 查询任务本身（含已完成状态），用于或签/会签他人已处理后
// 第二人仍能只读打开单据，页面底部按钮显示「已审核」而非报“已处理”。
export const ASSIGN_BY_ASSIGN_SQL = PENDING_SQL
  .replace('SELECT TOP (@limit)', 'SELECT TOP (1)')
  .replace(
    '  aa.FPOLICYXML,',
    '  aa.FPOLICYXML, a.FSTATUS AS assignStatus, aa.FRESULT AS approvalResult,'
  )
  .replace(
    "WHERE act.FSTATUS = '2' AND a.FSTATUS = '0' AND p.FSTATUS = '2'\n  AND m.FOBJECTTYPEID IS NOT NULL AND m.FKEYVALUE IS NOT NULL\nORDER BY a.FCREATETIME DESC",
    'WHERE a.FASSIGNID = @assignId\n  AND m.FOBJECTTYPEID IS NOT NULL AND m.FKEYVALUE IS NOT NULL\nORDER BY a.FCREATETIME DESC'
  )

const ACTION_IDS = new Set(['Consent', 'Reject'])

export function actionLabel(name) {
  const s = String(name || '')
  const m = s.match(/\/2052\/([^/]+)/)
  return m ? m[1] : s
}

export function parseApprovalActions(xml) {
  const text = String(xml || '')
  const actions = []
  const blockRe = /<AssignResult>([\s\S]*?)<\/AssignResult>/g
  let match
  while ((match = blockRe.exec(text)) !== null) {
    const body = match[1]
    const pick = tag => {
      const m = body.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`))
      return m ? m[1].trim() : ''
    }
    const id = pick('Id')
    if (!ACTION_IDS.has(id)) continue
    const text = actionLabel(pick('Name'))
    const operationKey = pick('OperationKey')
    actions.push({
      key: id,
      text,
      operationKey,
      approvalType: pick('ApprovalType'),
      // 驳回退回开始节点后，发起人收到的 Consent 变成「重新提交（OperationKey=Submit）」，
      // 它不是审核动作，中转不复刻重新提交，只做审批/驳回。
      resubmit: operationKey === 'Submit' || text.includes('重新提交'),
      visible: true
    })
  }
  return actions
}

// 判断是否为「退回后重新提交」类任务（仅重新提交按钮，没有真正的审核/驳回动作）
export function isResubmitOnly(item) {
  const buttons = Array.isArray(item?.buttons) ? item.buttons : []
  if (!buttons.length) return false
  return buttons.every(b => b.resubmit || b.operationKey === 'Submit' || String(b.text || '').includes('重新提交'))
}

export function parseReceiverUsers(raw) {
  const users = {}
  for (const part of String(raw || '').split('|')) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const id = part.slice(0, idx).trim()
    if (id) users[id] = part.slice(idx + 1).trim()
  }
  return users
}

// 多接收人模式判定（口径见 docs 6.14.1）：
// 单接收人 = single；多接收人且非会签 = or（或签）；会签按 IsSerialModel 区分串行/并行。
export function parseApprovalMode({ policyXml = '', receiverCount = 0 } = {}) {
  if (Number(receiverCount) <= 1) return 'single'
  const xml = String(policyXml || '')
  const countersign = /<IsCountersign>\s*(true|1)\s*<\/IsCountersign>/i.test(xml)
  if (!countersign) return 'or'
  const serial = /<IsSerialModel>\s*(true|1)\s*<\/IsSerialModel>/i.test(xml)
  return serial ? 'countersign_serial' : 'countersign_parallel'
}

// 审批项聚合格式：receiverId:itemStatus:actionResult:completedTime（按 | 分隔多名接收人）
export function parseApprovalItems(raw) {
  const items = []
  for (const part of String(raw || '').split('|')) {
    if (!part) continue
    const seg = part.split(':')
    const receiverId = String(seg[0] || '').trim()
    if (!receiverId) continue
    items.push({
      receiverId,
      itemStatus: String(seg[1] || '').trim(),
      actionResult: String(seg[2] || '').trim(),
      completedTime: seg.slice(3).join(':').trim()
    })
  }
  return items
}

// 逐人状态：0=当前激活 active、4=串行等待 waiting、1=已处理 done、3=系统跳过 skipped
export function buildReceiverStates({ receiverIds = [], receiverUsers = {}, approvalItems = [], mode = 'single' } = {}) {
  const ids = []
  for (const rid of receiverIds) {
    const id = String(rid || '').trim()
    if (id && !ids.includes(id)) ids.push(id)
  }
  const itemByReceiver = new Map()
  for (const it of approvalItems) {
    const prev = itemByReceiver.get(it.receiverId)
    if (!prev || it.itemStatus === '0' || (prev.itemStatus !== '0' && it.itemStatus === '4')) {
      itemByReceiver.set(it.receiverId, it)
    }
  }
  const hasItems = approvalItems.length > 0
  return ids.map(receiverId => {
    const it = itemByReceiver.get(receiverId)
    const itemStatus = it ? String(it.itemStatus || '') : ''
    let state
    if (itemStatus === '0') state = 'active'
    else if (itemStatus === '4') state = 'waiting'
    else if (itemStatus === '1') state = 'done'
    else if (itemStatus === '3') state = 'skipped'
    else if (mode === 'countersign_serial' && hasItems) state = 'waiting'
    else state = 'active'
    return {
      receiverId,
      name: String(receiverUsers?.[receiverId] || ''),
      itemStatus,
      state,
      actionResult: it ? String(it.actionResult || '') : '',
      completedTime: it ? String(it.completedTime || '') : ''
    }
  })
}

// 当前可操作身份：单接收人=本人；或签=全部；并行会签=非完成/跳过项（无审批项时回退全部）；串行会签=仅当前激活项
export function eligibleReceiverIds(states = [], mode = 'single') {
  const list = Array.isArray(states) ? states : []
  if (!list.length) return []
  if (mode === 'single' || mode === 'or') return list.map(s => s.receiverId)
  if (mode === 'countersign_serial') return list.filter(s => s.state === 'active').map(s => s.receiverId)
  if (mode === 'countersign_parallel') {
    if (list.every(s => !s.itemStatus)) return list.map(s => s.receiverId)
    return list.filter(s => s.state !== 'done' && s.state !== 'skipped').map(s => s.receiverId)
  }
  return list.map(s => s.receiverId)
}

export function toApprovalJson(row) {
  const buttons = parseApprovalActions(row.FAPPROVALACTION)
  const receiverIds = String(row.receiverIds || '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const receiverUsers = parseReceiverUsers(row.receiverUsers)
  const approvalMode = parseApprovalMode({ policyXml: row.FPOLICYXML, receiverCount: receiverIds.length })
  const receiverStates = buildReceiverStates({
    receiverIds,
    receiverUsers,
    approvalItems: parseApprovalItems(row.approvalItems),
    mode: approvalMode
  })
  const billNo = row.procBillNo || row.FKEYVALUE || ''
  const factName = row.FACTNAME || ''
  return {
    procInstId: String(row.FPROCINSTID || ''),
    assignId: String(row.FASSIGNID || ''),
    factInstId: String(row.FACTINSTID || ''),
    procDefId: String(row.FPROCDEFID || ''),
    procNumber: String(row.procNumber || ''),
    billNo: String(billNo),
    objectTypeId: String(row.FOBJECTTYPEID || ''),
    keyValue: String(row.FKEYVALUE || ''),
    billTitle: `${factName || '审批'}`.trim(),
    initiatorName: String(row.initiatorName || ''),
    createTime: formatTime(row.procCreateTime),
    factName,
    pendingApprovers: String(row.FRECEIVERNAMES || '').split(/[,;，；]/).map(s => s.trim()).filter(Boolean),
    receiverIds,
    receiverUsers,
    approvalMode,
    receiverStates,
    eligibleReceiverIds: eligibleReceiverIds(receiverStates, approvalMode),
    actionPermissions: {
      allowAddSign: Number(row.FISALLOWADDSIGN || 0) === 1,
      allowForward: Number(row.FISALLOWFORWARD || 0) === 1,
      allowBatch: Number(row.FISALLOWBATCHDEAL || 0) === 1,
      allowPassRound: Number(row.FISALLOWPASSROUND || 0) === 1,
      rejectToStart: Number(row.FISREJECTSTARTNODE || 0) === 1,
      allowReject: buttons.some(b => b.key === 'Reject')
    },
    buttons,
    billSummary: [
      { label: '单据编号', value: String(billNo) },
      { label: '流程编号', value: String(row.procNumber || '') },
      { label: '当前节点', value: factName },
      { label: '单据摘要', value: String(row.FSUMMARY || '') }
    ],
    billEntries: { columns: [], rows: [] },
    attachments: [],
    trace: [],
    defaultResult: String(row.FDEFAULTRESULT || ''),
    operationNumber: String(row.FOPERATIONNUMBER || ''),
    locked: Number(row.FISLOCKED || 0) === 1
  }
}

function formatTime(v) {
  if (!v) return ''
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19)
  return String(v).replace('T', ' ').slice(0, 19)
}

export async function syncPending({ dbQuery, store, limit = 2000 }) {
  const rows = await dbQuery(PENDING_SQL, { limit: Number(limit) || 2000 })
  const items = {}
  for (const row of rows) {
    const item = toApprovalJson(row)
    if (item.assignId) items[item.assignId] = item
  }
  // 演示/测试待办（demo=true）不来自星空，全量同步时保留，避免被覆盖丢弃
  if (typeof store.readSnapshot === 'function') {
    try {
      const previous = await store.readSnapshot()
      for (const [assignId, item] of Object.entries(previous?.items || {})) {
        if (item?.demo === true && !items[assignId]) items[assignId] = item
      }
    } catch (err) {
      console.error('[sync] 读取旧快照保留演示待办失败:', err.message)
    }
  }
  await store.writeSnapshot(items)
  return { total: rows.length, unique: Object.keys(items).length }
}

export async function fetchPendingByAssignId({ dbQuery, assignId }) {
  const id = String(assignId || '').trim()
  if (!id) return null
  const rows = await dbQuery(PENDING_BY_ASSIGN_SQL, { assignId: id })
  if (!Array.isArray(rows) || rows.length === 0) return null
  const item = toApprovalJson(rows[0])
  return item.assignId ? item : null
}

export function processedResultLabel(result) {
  const r = String(result || '')
  if (r === 'Consent') return '已审核'
  if (r === 'Reject') return '已驳回'
  if (r === 'Cancel') return '已终止'
  return '已处理'
}

// 已处理待办转换为只读页面数据：保留单据摘要/明细依据，清空可操作按钮，标明处理结果。
export function toProcessedApproval(row) {
  const item = toApprovalJson(row)
  if (!item.assignId) return null
  const assignStatus = String(row.assignStatus ?? '')
  const procStatus = String(row.procStatus ?? '')
  let result = String(row.approvalResult || '')
  if (!result) {
    const acted = (item.receiverStates || []).find(s => s.actionResult)
    if (acted) result = acted.actionResult
  }
  // 仍在运行且任务未完成的异常查不到情况不冒充已处理
  if (assignStatus === '0' && !result && procStatus === '2') return null
  const actedStates = (item.receiverStates || []).filter(s => s.actionResult || s.state === 'done')
  return {
    ...item,
    buttons: [],
    processed: true,
    processedResult: result,
    processedLabel: processedResultLabel(result),
    processedBy: actedStates.map(s => s.name || s.receiverId).join('、'),
    processedAt: formatTime(row.assignCompletedTime || row.approvalDealTime)
  }
}

export async function fetchAssignByAssignId({ dbQuery, assignId }) {
  const id = String(assignId || '').trim()
  if (!id) return null
  const rows = await dbQuery(ASSIGN_BY_ASSIGN_SQL, { assignId: id })
  if (!Array.isArray(rows) || rows.length === 0) return null
  return toProcessedApproval(rows[0])
}
