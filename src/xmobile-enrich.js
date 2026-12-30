// 将 xmobile 只读 LoadData 结果合并进待办项：
// - 单据头摘要 / 明细表 / 附件列表 / 审批轨迹 / 流程编号来自 LoadData
// - 按钮与逐人状态：以各接收人本人登录加载得到的按钮树为准（集成用户只读加载仅提供单据内容）
// - 串行会签：本人按钮无 Consent/Reject 视为等待；全部可操作或无法判定时按或签/并行会签处理
import { eligibleReceiverIds } from './mapper.js'

function mergeSummary(baseSummary = [], header = []) {
  const summary = [...(Array.isArray(baseSummary) ? baseSummary : [])]
  const seen = new Set(summary.map(row => row?.label))
  for (const row of header || []) {
    if (!row?.value || !row?.label || seen.has(row.label)) continue
    seen.add(row.label)
    summary.push(row)
  }
  return summary
}

function unionButtons(details = []) {
  const map = new Map()
  for (const d of details) {
    for (const b of d?.detail?.buttons || []) {
      if (!b?.key) continue
      const prev = map.get(b.key)
      if (!prev) map.set(b.key, { ...b })
      // 同一任务里若既有「重新提交」又有正常审核按钮，优先展示正常审核按钮
      else if (prev.resubmit && !b.resubmit) map.set(b.key, { ...b })
    }
  }
  return ['Consent', 'Reject'].map(key => map.get(key)).filter(Boolean)
}

export function applyXmobileToItem(item, userDetails = [], integration = null) {
  if (!item || typeof item !== 'object') return item
  const okDetails = (Array.isArray(userDetails) ? userDetails : []).filter(d => d?.ok && d.detail)
  const detail = okDetails[0]?.detail || (integration?.ok ? integration.detail : null)

  const merged = {
    ...item,
    billSummary: mergeSummary(item.billSummary, detail?.header),
    billEntries: detail?.entries?.columns?.length ? detail.entries : (item.billEntries || { columns: [], rows: [] }),
    attachments: Array.isArray(detail?.attachments) ? detail.attachments : (item.attachments || []),
    trace: Array.isArray(detail?.trace) ? detail.trace : (item.trace || []),
    procInstStatus: detail?.procInstStatus || item.procInstStatus || '',
    procInstNumber: detail?.procInstNumber || item.procInstNumber || '',
    currentReceivers: Array.isArray(detail?.currentReceivers) ? detail.currentReceivers : (item.currentReceivers || []),
    xmobileAt: new Date().toISOString()
  }

  if (item.processed) {
    return {
      ...merged,
      buttons: [],
      processed: true,
      actionNotice: ''
    }
  }

  const receiverIds = (Array.isArray(item.receiverIds) ? item.receiverIds : []).map(String)
  const baseStates = Array.isArray(item.receiverStates) && item.receiverStates.length
    ? item.receiverStates.map(st => ({ ...st }))
    : receiverIds.map(id => ({
      receiverId: id,
      name: String(item.receiverUsers?.[id] || ''),
      itemStatus: '',
      state: 'active',
      actionResult: '',
      completedTime: ''
    }))

  const currentById = new Map((detail?.currentReceivers || []).map(r => [String(r.receiverId), r]))
  for (const st of baseStates) {
    const cur = currentById.get(String(st.receiverId))
    if (!cur) continue
    if (cur.name && !st.name) st.name = cur.name
    if (cur.actionResult) {
      st.state = 'done'
      st.actionResult = cur.actionResult
      st.completedTime = cur.completedTime || st.completedTime || ''
    }
  }

  const byReceiver = new Map()
  for (const d of Array.isArray(userDetails) ? userDetails : []) {
    if (d?.receiverId) byReceiver.set(String(d.receiverId), d)
  }
  for (const st of baseStates) {
    if (st.state === 'done' || st.state === 'skipped') continue
    const d = byReceiver.get(String(st.receiverId))
    if (!d) continue
    if (!d.ok) {
      // 云通行证未激活等导致无法以本人身份加载：状态未知，保持乐观可操作，提交时由星空校验
      st.unknown = true
      continue
    }
    const buttons = Array.isArray(d.detail?.buttons) ? d.detail.buttons : []
    const hasAction = buttons.some(b => b.key === 'Consent' || b.key === 'Reject')
    const resubmitOnly = buttons.length > 0 && buttons.every(b => b.resubmit)
    st.state = hasAction || resubmitOnly ? 'active' : 'waiting'
  }

  const multi = baseStates.length > 1
  let mode = 'single'
  if (multi) {
    if (baseStates.some(s => s.state === 'waiting')) {
      mode = 'countersign_serial'
    } else if (baseStates.some(s => s.state === 'done' && s.actionResult)) {
      // 任务仍在审但已有接收人处理过：或签会直接完成任务，仍在审说明是会签（并行）
      mode = 'countersign_parallel'
    } else {
      mode = 'or'
    }
  }
  const buttons = unionButtons(okDetails)
  const eligible = eligibleReceiverIds(baseStates, mode)
  const actionNotice = buttons.length
    ? ''
    : '未能以您的身份读取当前审批按钮（可能云通行证未激活或任务状态已变化），请返回云之家待办列表重新进入'

  return {
    ...merged,
    buttons,
    approvalMode: mode,
    receiverStates: baseStates,
    eligibleReceiverIds: eligible,
    actionPermissions: { ...(item.actionPermissions || {}), allowReject: buttons.some(b => b.key === 'Reject') },
    actionNotice
  }
}
