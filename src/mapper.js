// 待办/已办/在办映射（SQL 已停用）：
// - 标准 WebAPI ExecuteBillQuery(WF_AssignmentBill / WF_AssignmentHisBill / WF_AssignmentBillEndHis / WF_MyProcInst)
// - 纯函数保留原有最小 JSON 契约；xmobile 只读 LoadData 的按钮/轨迹/明细/附件由 xmobile-enrich.js 合并

export const ASSIGN_FORM = 'WF_AssignmentBill'
export const ASSIGN_HIS_FORM = 'WF_AssignmentHisBill'
export const ASSIGN_END_HIS_FORM = 'WF_AssignmentBillEndHis'
export const MY_PROC_FORM = 'WF_MyProcInst'

// 字段均经 2026-12-30 只读 ExecuteBillQuery 实测有效（见 docs 6.18 节）
export const ASSIGN_FIELDS = [
  'FASSIGNID', 'FReceiverId', 'FReceiverId.FName', 'FStatus', 'FObjectTypeId',
  'FBillNumber', 'FKeyValue', 'FTitle', 'FContent', 'FCreateTime', 'FSenderId.FName',
  'FPreResultName', 'FPreDisposition', 'FProcDefId.FDisplayName', 'FActName',
  'FActivityName', 'FTmpId.FName', 'FSummary', 'FIsLocked'
]

export const ASSIGN_HIS_FIELDS = [
  'FASSIGNID', 'FReceiverId', 'FReceiverId.FName', 'FStatus', 'FBillNo', 'FObjectTypeId',
  'FCompletedTime', 'FCreateTime', 'FPreResultName', 'FPreDisposition', 'FTitle',
  'FContent', 'FSenderId.FName', 'FIsLocked', 'FProcDefId'
]

export const MY_PROC_FIELDS = [
  'FPROCINSTID', 'FNUMBER', 'FBILLNUMBER', 'FOBJECTTYPEID', 'FSTATUS', 'FORIGINATORID',
  'FOriginatorId.FName', 'FProcDefId.FDisplayName', 'FSUMMARY', 'FTITLE'
]

const ACTION_IDS = new Set(['Consent', 'Reject'])

function escapeFilterValue(value) {
  return String(value ?? '').replace(/'/g, "''")
}

// ExecuteBillQuery 返回按 FieldKeys 顺序的值数组，转为对象行
export function toObjectRows(rows, fields) {
  const keys = (Array.isArray(fields) ? fields : String(fields || '').split(',')).map(s => String(s).trim()).filter(Boolean)
  return (Array.isArray(rows) ? rows : []).map(row => {
    if (!Array.isArray(row)) return row && typeof row === 'object' ? row : {}
    const out = {}
    keys.forEach((key, idx) => { out[key] = row[idx] })
    return out
  })
}

export function groupByAssignId(rows = []) {
  const map = new Map()
  for (const row of rows) {
    const id = String(row?.FASSIGNID || '').trim()
    if (!id) continue
    if (!map.has(id)) map.set(id, [])
    map.get(id).push(row)
  }
  return map
}

function collectReceivers(rows = []) {
  const receiverIds = []
  const receiverUsers = {}
  for (const row of rows) {
    const id = String(row.FReceiverId ?? '').trim()
    if (!id) continue
    if (!receiverIds.includes(id)) receiverIds.push(id)
    const name = String(row['FReceiverId.FName'] ?? '').trim()
    if (name && !receiverUsers[id]) receiverUsers[id] = name
  }
  return { receiverIds, receiverUsers }
}

// 将 WF_AssignmentBill 同一 FASSIGNID 的多行（多接收人各一行）聚合为内部行
export function buildPendingRow(rows = []) {
  if (!Array.isArray(rows) || !rows.length) return null
  const first = rows[0]
  const { receiverIds, receiverUsers } = collectReceivers(rows)
  const factName = String(first.FActName || first.FActivityName || '').trim()
  const procDefName = String(first['FProcDefId.FDisplayName'] || first['FTmpId.FName'] || '').trim()
  const billNo = String(first.FBillNumber || first.FKeyValue || '').trim()
  const summary = String(first.FSummary || first.FTitle || first.FContent || '').trim()
  return {
    FASSIGNID: String(first.FASSIGNID || ''),
    FPROCINSTID: '',
    FACTINSTID: '',
    FPROCDEFID: String(first.FProcDefId || ''),
    procNumber: '',
    procBillNo: billNo,
    FOBJECTTYPEID: String(first.FObjectTypeId || ''),
    FKEYVALUE: String(first.FKeyValue || ''),
    FACTNAME: factName,
    procDefName,
    initiatorName: String(first['FSenderId.FName'] || '').trim(),
    procCreateTime: first.FCreateTime || '',
    FRECEIVERNAMES: receiverIds.map(id => receiverUsers[id]).filter(Boolean).join(','),
    receiverIds: receiverIds.join(','),
    receiverUsers: receiverIds.map(id => `${id}:${receiverUsers[id] || ''}`).join('|'),
    approvalItems: '',
    FPOLICYXML: '',
    FAPPROVALACTION: '',
    FISALLOWADDSIGN: 0,
    FISALLOWFORWARD: 0,
    FISALLOWBATCHDEAL: 0,
    FISALLOWPASSROUND: 0,
    FISREJECTSTARTNODE: 0,
    FISLOCKED: Number(first.FIsLocked || 0) === 1 || first.FIsLocked === true ? 1 : 0,
    FDEFAULTRESULT: '',
    FOPERATIONNUMBER: '',
    FSUMMARY: summary,
    content: String(first.FContent || '').trim(),
    preResultName: String(first.FPreResultName || '').trim(),
    procInstStatus: 'Running'
  }
}

// 将 WF_AssignmentHisBill / WF_AssignmentBillEndHis 同一 FASSIGNID 的行聚合为已处理内部行
export function buildProcessedRow(rows = []) {
  if (!Array.isArray(rows) || !rows.length) return null
  const first = rows[0]
  const { receiverIds, receiverUsers } = collectReceivers(rows)
  const resultName = String(first.FPreResultName || '').trim()
  const completedAt = formatTime(first.FCompletedTime)
  const billNo = String(first.FBillNo || '').trim()
  return {
    FASSIGNID: String(first.FASSIGNID || ''),
    FPROCINSTID: '',
    FACTINSTID: '',
    FPROCDEFID: String(first.FProcDefId || ''),
    procNumber: '',
    procBillNo: billNo,
    FOBJECTTYPEID: String(first.FObjectTypeId || ''),
    FKEYVALUE: '',
    FACTNAME: '',
    initiatorName: String(first['FSenderId.FName'] || '').trim(),
    procCreateTime: first.FCreateTime || '',
    FRECEIVERNAMES: receiverIds.map(id => receiverUsers[id]).filter(Boolean).join(','),
    receiverIds: receiverIds.join(','),
    receiverUsers: receiverIds.map(id => `${id}:${receiverUsers[id] || ''}`).join('|'),
    approvalItems: receiverIds.map(id => `${id}:1:${resultName}:${completedAt}`).join('|'),
    FPOLICYXML: '',
    FAPPROVALACTION: '',
    FISALLOWADDSIGN: 0,
    FISALLOWFORWARD: 0,
    FISALLOWBATCHDEAL: 0,
    FISALLOWPASSROUND: 0,
    FISREJECTSTARTNODE: 0,
    FISLOCKED: 0,
    FDEFAULTRESULT: '',
    FOPERATIONNUMBER: '',
    FSUMMARY: String(first.FTitle || first.FContent || '').trim(),
    content: String(first.FContent || '').trim(),
    assignStatus: '1',
    approvalResult: resultName,
    approvalDealTime: completedAt,
    assignCompletedTime: first.FCompletedTime || '',
    preDisposition: String(first.FPreDisposition || '').trim(),
    processedBy: receiverIds.map(id => receiverUsers[id]).filter(Boolean).join('、') || String(first['FReceiverId.FName'] || '')
  }
}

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

// 当前可操作身份：单接收人/或签=未完成项；串行会签=仅当前激活项；并行会签=非完成/跳过项
export function eligibleReceiverIds(states = [], mode = 'single') {
  const list = Array.isArray(states) ? states : []
  if (!list.length) return []
  const notFinished = s => s.state !== 'done' && s.state !== 'skipped'
  if (mode === 'single' || mode === 'or') return list.filter(s => notFinished(s) && s.state !== 'waiting').map(s => s.receiverId)
  if (mode === 'countersign_serial') return list.filter(s => s.state === 'active').map(s => s.receiverId)
  if (mode === 'countersign_parallel') {
    return list.filter(notFinished).map(s => s.receiverId)
  }
  return list.map(s => s.receiverId)
}

export function toApprovalJson(row) {
  const buttons = Array.isArray(row.buttons) ? row.buttons : parseApprovalActions(row.FAPPROVALACTION)
  const receiverIds = (Array.isArray(row.receiverIds) ? row.receiverIds : String(row.receiverIds || '').split(','))
    .map(s => String(s).trim()).filter(Boolean)
  const receiverUsers = row.receiverUsers && typeof row.receiverUsers === 'object'
    ? row.receiverUsers
    : parseReceiverUsers(row.receiverUsers)
  const approvalMode = row.approvalMode || parseApprovalMode({ policyXml: row.FPOLICYXML, receiverCount: receiverIds.length })
  const receiverStates = Array.isArray(row.receiverStates)
    ? row.receiverStates
    : buildReceiverStates({
      receiverIds,
      receiverUsers,
      approvalItems: parseApprovalItems(row.approvalItems),
      mode: approvalMode
    })
  const eligible = Array.isArray(row.eligibleReceiverIds)
    ? row.eligibleReceiverIds
    : eligibleReceiverIds(receiverStates, approvalMode)
  const billNo = row.procBillNo || row.FKEYVALUE || ''
  const factName = row.FACTNAME || ''
  const summary = [
    { label: '单据编号', value: String(billNo) },
    { label: '流程编号', value: String(row.procNumber || '') },
    { label: '当前节点', value: factName },
    { label: '单据摘要', value: String(row.FSUMMARY || '') }
  ]
  if (row.procDefName) summary.splice(1, 0, { label: '流程名称', value: String(row.procDefName) })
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
    eligibleReceiverIds: eligible,
    actionPermissions: {
      allowAddSign: Number(row.FISALLOWADDSIGN || 0) === 1,
      allowForward: Number(row.FISALLOWFORWARD || 0) === 1,
      allowBatch: Number(row.FISALLOWBATCHDEAL || 0) === 1,
      allowPassRound: Number(row.FISALLOWPASSROUND || 0) === 1,
      rejectToStart: Number(row.FISREJECTSTARTNODE || 0) === 1,
      allowReject: buttons.some(b => b.key === 'Reject')
    },
    buttons,
    billSummary: summary,
    billEntries: row.billEntries || { columns: [], rows: [] },
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    trace: Array.isArray(row.trace) ? row.trace : [],
    defaultResult: String(row.FDEFAULTRESULT || ''),
    operationNumber: String(row.FOPERATIONNUMBER || ''),
    locked: Number(row.FISLOCKED || 0) === 1,
    preResultName: String(row.preResultName || ''),
    procInstStatus: String(row.procInstStatus || '')
  }
}

function formatTime(v) {
  if (!v) return ''
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19)
  return String(v).replace('T', ' ').slice(0, 19)
}

async function queryFormObjects(webApi, formId, fields, options = {}) {
  const rows = await webApi.queryAll(formId, fields, options)
  return toObjectRows(rows, fields)
}

// 全量同步在审待办：分页拉取 WF_AssignmentBill(FStatus=0)，按 FASSIGNID 聚合多接收人行
export async function syncPending({ webApi, store, limit = 2000, pageSize = 2000, transform } = {}) {
  if (!webApi || typeof webApi.queryAll !== 'function') throw new Error('syncPending 缺少标准 WebAPI 客户端')
  const rows = await queryFormObjects(webApi, ASSIGN_FORM, ASSIGN_FIELDS, {
    filter: 'FStatus=0',
    orderBy: 'FCreateTime DESC',
    limit: Number(limit) || 2000,
    pageSize: Number(pageSize) || 2000
  })
  const items = {}
  for (const [assignId, group] of groupByAssignId(rows)) {
    let item = toApprovalJson(buildPendingRow(group))
    if (typeof transform === 'function') item = transform(item) || item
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

// 单条待办实时回源：WF_AssignmentBill 按 FASSIGNID + FStatus=0 精确查询
export async function fetchPendingByAssignId({ webApi, assignId } = {}) {
  const id = String(assignId || '').trim()
  if (!id || !webApi) return null
  const rows = await queryFormObjects(webApi, ASSIGN_FORM, ASSIGN_FIELDS, {
    filter: `FASSIGNID='${escapeFilterValue(id)}' AND FStatus=0`,
    orderBy: 'FCreateTime DESC',
    limit: 100,
    pageSize: 100
  })
  const group = groupByAssignId(rows).get(id)
  if (!group) return null
  const item = toApprovalJson(buildPendingRow(group))
  return item.assignId ? item : null
}

export function processedResultLabel(result) {
  const r = String(result || '').trim()
  if (r === 'Consent' || r === '审核通过') return '已审核'
  if (r === 'Reject' || r === '驳回重审') return '已驳回'
  if (r === 'Cancel' || r === '终止流程') return '已终止'
  if (r === '重新提交' || r === 'Submit') return '已重新提交'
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
    processedBy: row.processedBy || actedStates.map(s => s.name || s.receiverId).join('、'),
    processedAt: formatTime(row.assignCompletedTime || row.approvalDealTime)
  }
}

// 已处理任务回源：先查已办 WF_AssignmentHisBill，再查归档 WF_AssignmentBillEndHis
export async function fetchAssignByAssignId({ webApi, assignId } = {}) {
  const id = String(assignId || '').trim()
  if (!id || !webApi) return null
  for (const formId of [ASSIGN_HIS_FORM, ASSIGN_END_HIS_FORM]) {
    const rows = await queryFormObjects(webApi, formId, ASSIGN_HIS_FIELDS, {
      filter: `FASSIGNID='${escapeFilterValue(id)}'`,
      orderBy: 'FCompletedTime DESC',
      limit: 100,
      pageSize: 100
    })
    const group = groupByAssignId(rows).get(id)
    if (!group) continue
    const processed = toProcessedApproval(buildProcessedRow(group))
    if (processed) return processed
  }
  return null
}

// 入口 pkId=FPROCINSTID 兜底：WF_MyProcInst → 单据类型+单据编号 → 在审/已办任务
export async function resolveAssignByProcInstId({ webApi, procInstId } = {}) {
  const id = String(procInstId || '').trim()
  if (!id || !webApi) return { assignId: '', ambiguous: false }
  const procRows = await queryFormObjects(webApi, MY_PROC_FORM, MY_PROC_FIELDS, {
    filter: `FPROCINSTID='${escapeFilterValue(id)}'`,
    limit: 5,
    pageSize: 5
  })
  if (!procRows.length) return { assignId: '', ambiguous: false }
  const objectTypeId = String(procRows[0].FOBJECTTYPEID || '').trim()
  const billNo = String(procRows[0].FBILLNUMBER || '').trim()
  if (!billNo) return { assignId: '', ambiguous: false }
  const candidates = [
    { formId: ASSIGN_FORM, fields: ASSIGN_FIELDS, billField: 'FBillNumber', extra: ' AND FStatus=0' },
    { formId: ASSIGN_HIS_FORM, fields: ASSIGN_HIS_FIELDS, billField: 'FBillNo', extra: '' },
    { formId: ASSIGN_END_HIS_FORM, fields: ASSIGN_HIS_FIELDS, billField: 'FBillNo', extra: '' }
  ]
  for (const c of candidates) {
    const filter = `${objectTypeId ? `FObjectTypeId='${escapeFilterValue(objectTypeId)}' AND ` : ''}${c.billField}='${escapeFilterValue(billNo)}'${c.extra}`
    const rows = await queryFormObjects(webApi, c.formId, c.fields, { filter, limit: 100, pageSize: 100 })
    const ids = [...new Set(rows.map(r => String(r.FASSIGNID || '').trim()).filter(Boolean))]
    if (ids.length === 1) return { assignId: ids[0], ambiguous: false }
    if (ids.length > 1) return { assignId: '', ambiguous: true, assignIds: ids }
  }
  return { assignId: '', ambiguous: false }
}
