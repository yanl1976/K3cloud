import crypto from 'node:crypto'
import { verifyToken } from './token.js'
import { processedResultLabel } from './mapper.js'

export const ALLOWED_ACTIONS = new Set(['Consent', 'Reject'])

export class ApprovalError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

// 决策读-改-写统一入口：LocalStore 走 withDecisionsLock 串行化；测试/其他 store 回退普通读写
async function updateDecisions(store, fn) {
  if (typeof store.withDecisionsLock === 'function') return store.withDecisionsLock(fn)
  const decisions = await store.readDecisions()
  const result = await fn(decisions)
  await store.writeDecisions(decisions)
  return result
}

export async function submitDecision({ token, actionResult, disposition, receiverId: requestedReceiverId, secret, store, writer, nowSec = Math.floor(Date.now() / 1000) }) {
  const v = verifyToken(token, secret, nowSec)
  if (!v.ok) {
    throw new ApprovalError(v.reason === 'expired' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID',
      v.reason === 'expired' ? '审批链接已过期' : '审批链接无效', 401)
  }
  const { assignId, receiverId: tokenReceiverId, jti } = v.payload
  if (!ALLOWED_ACTIONS.has(actionResult)) {
    throw new ApprovalError('ACTION_NOT_ALLOWED', '一期仅支持审核通过(Consent)与驳回重审(Reject)', 400)
  }
  const opinion = String(disposition || '').trim()
  if (opinion.length > 500) {
    throw new ApprovalError('OPINION_TOO_LONG', '审批意见不能超过 500 字', 400)
  }

  const snapshot = await store.readSnapshot()
  const item = snapshot.items[assignId]
  if (!item) {
    throw new ApprovalError('ASSIGN_NOT_FOUND', '该待办已处理或不在当前在审快照中，请刷新后重试', 409)
  }
  if (!item.buttons.some(b => b.key === actionResult && b.visible)) {
    throw new ApprovalError('BUTTON_UNAVAILABLE', '当前节点不允许该审批动作', 403)
  }
  const actionButton = item.buttons.find(b => b.key === actionResult && b.visible)
  if (actionButton?.resubmit || actionButton?.operationKey === 'Submit' || String(actionButton?.text || '').includes('重新提交')) {
    throw new ApprovalError('ACTION_NOT_ALLOWED', '该待办为退回后的重新提交任务，中转仅承接审核与驳回，请在星空或云之家待办中处理', 403)
  }

  // 多接收人身份确认：令牌已绑定单接收人时不得改写；或签/会签必须显式选定接收人
  const receiverIds = (Array.isArray(item.receiverIds) ? item.receiverIds : []).map(String)
  const mode = item.approvalMode || (receiverIds.length > 1 ? 'or' : 'single')
  const countersign = mode === 'countersign_serial' || mode === 'countersign_parallel'
  const requested = String(requestedReceiverId || '').trim()
  let effectiveReceiverId = String(tokenReceiverId || '').trim()
  if (effectiveReceiverId) {
    if (requested && requested !== effectiveReceiverId) {
      throw new ApprovalError('RECEIVER_MISMATCH', '令牌已绑定审批人身份，不可更改', 403)
    }
  } else {
    effectiveReceiverId = requested
  }
  if (!effectiveReceiverId && receiverIds.length === 1) effectiveReceiverId = receiverIds[0]
  if (receiverIds.length > 1 && !effectiveReceiverId) {
    throw new ApprovalError('RECEIVER_REQUIRED', '请选择本人身份后再提交审批', 400)
  }
  if (effectiveReceiverId && receiverIds.length && !receiverIds.includes(effectiveReceiverId)) {
    throw new ApprovalError('RECEIVER_MISMATCH', '所选身份不是该待办的接收人', 403)
  }
  const eligible = (Array.isArray(item.eligibleReceiverIds) ? item.eligibleReceiverIds : receiverIds).map(String)
  if (effectiveReceiverId && eligible.length && !eligible.includes(effectiveReceiverId)) {
    throw new ApprovalError('RECEIVER_NOT_ACTIVE', '当前身份不在可操作状态（可能已提交或尚未轮到）', 409)
  }

  // 幂等键：单接收人/或签按 assignId 锁定任务；会签按 assignId:receiverId 逐人一次
  const decisionKey = countersign ? `${assignId}:${effectiveReceiverId}` : assignId
  const decisionId = crypto.randomUUID()
  const record = {
    decisionId,
    decisionKey,
    assignId,
    procInstId: item.procInstId,
    receiverId: effectiveReceiverId,
    selectedReceiverId: requested || effectiveReceiverId,
    approvalMode: mode,
    actionResult,
    disposition: opinion,
    status: 'pending',
    createdAt: new Date().toISOString()
  }
  // 阶段一（锁内）：校验幂等与令牌、写入 pending 与已用令牌，防止并发重复提交
  await updateDecisions(store, decisions => {
    const blockingStatuses = ['pending', 'submitted', 'dry_run']
    let existing = decisions[decisionKey]
    if (!existing && decisionKey !== assignId) {
      const legacy = decisions[assignId]
      if (legacy && blockingStatuses.includes(legacy.status) && String(legacy.receiverId || '') === effectiveReceiverId) {
        existing = legacy
      }
    }
    if (existing && blockingStatuses.includes(existing.status)) {
      throw new ApprovalError('ALREADY_DECIDED', countersign
        ? '该审批人已提交过审批结论，不可重复提交'
        : '该待办已提交过审批结论，不可重复提交', 409)
    }
    if (decisions.__usedTokens?.[jti]) {
      throw new ApprovalError('TOKEN_USED', '该审批链接已使用', 409)
    }
    decisions[decisionKey] = record
    decisions.__usedTokens = { ...(decisions.__usedTokens || {}), [jti]: decisionId }
    return record
  })
  await store.appendAudit({ event: 'decision_received', ...record })

  try {
    const result = await writer.submit(item, record)
    record.status = ['submitted', 'dry_run'].includes(result.status) ? result.status : 'failed'
    record.writerResult = result
    record.finishedAt = new Date().toISOString()
    // 演示/测试待办（demo=true）：不依赖星空流程引擎，提交后直接把快照项转为只读已处理状态
    if (item.demo === true && ['submitted', 'dry_run'].includes(record.status) && typeof store.replaceSnapshotItem === 'function') {
      const nowText = record.finishedAt.replace('T', ' ').slice(0, 19)
      const receiverStates = (Array.isArray(item.receiverStates) ? item.receiverStates : []).map(st => {
        const mine = String(st.receiverId) === String(record.receiverId)
        return mine
          ? { ...st, itemStatus: '1', state: 'done', actionResult: record.actionResult, completedTime: nowText }
          : { ...st, itemStatus: '3', state: 'skipped' }
      })
      const acted = receiverStates.find(st => st.state === 'done')
      await store.replaceSnapshotItem({
        ...item,
        receiverStates,
        eligibleReceiverIds: [],
        buttons: [],
        processed: true,
        processedResult: record.actionResult,
        processedLabel: processedResultLabel(record.actionResult),
        processedBy: acted ? (acted.name || acted.receiverId) : record.receiverId,
        processedAt: nowText
      })
    }
    // 阶段三（锁内）：重新读盘写入最终状态，避免覆盖锁外期间其他待办的决策
    await updateDecisions(store, decisions => {
      decisions[decisionKey] = record
      return record
    })
    await store.appendAudit({ event: 'decision_finished', ...record })
    return record
  } catch (err) {
    record.status = 'failed'
    record.error = String(err.message || err)
    record.finishedAt = new Date().toISOString()
    // 回写失败时释放本次令牌：链接本身未被成功使用，允许用户用同一链接重试
    await updateDecisions(store, decisions => {
      decisions[decisionKey] = record
      if (decisions.__usedTokens?.[jti] === decisionId) {
        const usedTokens = { ...decisions.__usedTokens }
        delete usedTokens[jti]
        decisions.__usedTokens = usedTokens
      }
      return record
    })
    await store.appendAudit({ event: 'decision_failed', ...record })
    throw new ApprovalError('WRITE_FAILED', `审批结论提交失败：${record.error}`, 502)
  }
}
