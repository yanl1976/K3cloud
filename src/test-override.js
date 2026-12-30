// 测试期审批人覆盖（仅 TEST_APPROVER_ID/NAME 配置后启用；默认关闭，生产不得启用）：
// - 中转快照/页面展示的审批人替换为指定测试人（如严浪 100077），方便在测试库验证其他单据类型；
// - 回写星空（XMobileWriter）仍使用原待办真实审批人姓名免登签名：xmobile 只会把审批动作记到真实接收人名下；
// - 仅作用于未处理待办，可用 TEST_APPROVER_SINCE（入库时间下限）与 TEST_APPROVER_OBJECT_TYPES（单据类型白名单）限定范围，
//   避免把测试库历史积压的 2000+ 旧待办全部改写为测试人；
// - 原始接收人字段保存在 item.testOverride，publicApproval 不向前端暴露。

function normalizeTime(value) {
  return String(value || '').replace('T', ' ').slice(0, 19)
}

export function normalizeTestApproverOverride(input = {}) {
  const id = String(input?.id || '').trim()
  const name = String(input?.name || '').trim()
  const since = String(input?.since || '').trim()
  const objectTypes = (Array.isArray(input?.objectTypes) ? input.objectTypes : String(input?.objectTypes || '').split(','))
    .map(s => String(s || '').trim())
    .filter(Boolean)
  if (!id || !name) return null
  return { id, name, since, objectTypes }
}

// 从已覆盖的展示项还原原始接收人视图（供 xmobile 只读加载真实审批人的按钮/状态）
export function resolveOriginalView(item) {
  if (!item || typeof item !== 'object' || !item.testOverride) return item
  const { testOverride, ...rest } = item
  return {
    ...rest,
    receiverIds: Array.isArray(testOverride.originalReceiverIds) ? [...testOverride.originalReceiverIds] : item.receiverIds,
    receiverUsers: testOverride.originalReceiverUsers && typeof testOverride.originalReceiverUsers === 'object'
      ? { ...testOverride.originalReceiverUsers }
      : item.receiverUsers,
    pendingApprovers: Array.isArray(testOverride.originalPendingApprovers)
      ? [...testOverride.originalPendingApprovers]
      : item.pendingApprovers,
    approvalMode: testOverride.originalApprovalMode || item.approvalMode,
    receiverStates: Array.isArray(testOverride.originalReceiverStates)
      ? testOverride.originalReceiverStates.map(st => ({ ...st }))
      : item.receiverStates,
    eligibleReceiverIds: Array.isArray(testOverride.originalEligibleReceiverIds)
      ? [...testOverride.originalEligibleReceiverIds]
      : item.eligibleReceiverIds
  }
}

function isOverrideExcluded(item, override) {
  if (!item || typeof item !== 'object') return true
  if (item.processed === true || item.demo === true) return true
  if (override.since && normalizeTime(item.createTime) < normalizeTime(override.since)) return true
  if (override.objectTypes.length && !override.objectTypes.includes(String(item.objectTypeId || ''))) return true
  return false
}

// 传入项应为「原始接收人视图」（enrichItem 内先 resolveOriginalView 再调 applyXmobileToItem，最后覆盖）
export function applyTestApproverOverride(item, override) {
  const cfg = normalizeTestApproverOverride(override)
  if (!cfg) return item
  const source = resolveOriginalView(item)
  if (isOverrideExcluded(source, cfg)) return item

  const originalReceiverIds = (Array.isArray(source.receiverIds) ? source.receiverIds : [])
    .map(id => String(id || '').trim())
    .filter(Boolean)
  if (!originalReceiverIds.length) return item
  const originalReceiverUsers = source.receiverUsers && typeof source.receiverUsers === 'object'
    ? { ...source.receiverUsers }
    : {}
  const originalReceiverStates = Array.isArray(source.receiverStates)
    ? source.receiverStates.map(st => ({ ...st }))
    : []
  const originalPendingApprovers = Array.isArray(source.pendingApprovers)
    ? [...source.pendingApprovers]
    : originalReceiverIds.map(id => originalReceiverUsers[id]).filter(Boolean)
  const originalApprovalMode = source.approvalMode || (originalReceiverIds.length > 1 ? 'or' : 'single')
  const originalEligibleReceiverIds = (Array.isArray(source.eligibleReceiverIds) && source.eligibleReceiverIds.length
    ? source.eligibleReceiverIds
    : originalReceiverIds).map(id => String(id))

  // 回写星空时以真实可操作审批人签名（或签/串行会签取当前 active 的那位；并行会签/或签取首位未完成）
  const stateById = new Map(originalReceiverStates.map(st => [String(st.receiverId), st]))
  const eligibleButNotFinished = id => {
    const st = stateById.get(String(id))
    if (!st) return true
    return st.state !== 'done' && st.state !== 'skipped' && st.state !== 'waiting'
  }
  let actorId = originalEligibleReceiverIds.find(eligibleButNotFinished) || ''
  if (!actorId) {
    actorId = originalReceiverIds.find(id => {
      const st = stateById.get(String(id))
      return !st || (st.state !== 'done' && st.state !== 'skipped')
    }) || ''
  }
  const actorName = actorId ? String(originalReceiverUsers[actorId] || '').trim() : ''
  if (!actorName) return item

  return {
    ...source,
    receiverIds: [cfg.id],
    receiverUsers: { [cfg.id]: cfg.name },
    pendingApprovers: [cfg.name],
    approvalMode: 'single',
    receiverStates: [{
      receiverId: cfg.id,
      name: cfg.name,
      itemStatus: '0',
      state: 'active',
      actionResult: '',
      completedTime: ''
    }],
    eligibleReceiverIds: [cfg.id],
    testOverride: {
      approverId: cfg.id,
      approverName: cfg.name,
      originalReceiverIds,
      originalReceiverUsers,
      originalPendingApprovers,
      originalApprovalMode,
      originalReceiverStates,
      originalEligibleReceiverIds,
      actorId,
      actorName
    }
  }
}
