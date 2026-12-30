import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { issueToken } from '../src/token.js'
import { submitDecision, ApprovalError } from '../src/approval.js'
import { LocalStore } from '../src/store.js'

const SECRET = 'test-secret-with-at-least-32-characters-long'
const ITEM = {
  assignId: 'a1', procInstId: 'p1', receiverIds: ['100077'],
  buttons: [{ key: 'Consent', text: '审核通过', visible: true }, { key: 'Reject', text: '驳回重审', visible: true }]
}

function createStore(initial = undefined) {
  let snapshot = { items: initial || { a1: ITEM } }
  let decisions = {}
  const audits = []
  return {
    readSnapshot: async () => snapshot,
    writeSnapshot: async (items) => { snapshot = { items } },
    setItems: (items) => { snapshot = { items: { ...snapshot.items, ...items } } },
    readDecisions: async () => decisions,
    writeDecisions: async (d) => { decisions = d },
    appendAudit: async (e) => { audits.push(e) },
    getDecisions: () => decisions,
    getAudits: () => audits
  }
}

function issue(receiverId = '100077') {
  return issueToken({ assignId: 'a1', procInstId: 'p1', receiverId, secret: SECRET, ttlSeconds: 300 })
}

function issueFor(assignId, receiverId = '') {
  return issueToken({ assignId, procInstId: 'p1', receiverId, secret: SECRET, ttlSeconds: 300 })
}

const MULTI_BUTTONS = [
  { key: 'Consent', text: '审核通过', visible: true },
  { key: 'Reject', text: '驳回重审', visible: true }
]

test('Consent 与 Reject 提交成功并写入审计，dry_run 状态正确', async () => {
  const store = createStore()
  const writer = { submit: async (item, rec) => ({ status: 'dry_run', mode: 'dry_run', preview: { action: rec.actionResult } }) }
  const rec = await submitDecision({ token: issue(), actionResult: 'Consent', disposition: '同意', secret: SECRET, store, writer })
  assert.equal(rec.status, 'dry_run')
  assert.equal(rec.actionResult, 'Consent')
  assert.equal(store.getDecisions().a1.status, 'dry_run')
  assert.equal(store.getAudits().length, 2)
})

test('同一待办不可重复提交', async () => {
  const store = createStore()
  const writer = { submit: async () => ({ status: 'submitted' }) }
  const token = issue()
  await submitDecision({ token, actionResult: 'Consent', secret: SECRET, store, writer })
  await assert.rejects(
    () => submitDecision({ token, actionResult: 'Reject', secret: SECRET, store, writer }),
    err => err instanceof ApprovalError && err.code === 'ALREADY_DECIDED'
  )
})

test('拒绝不支持的动作、意见过长与身份不符', async () => {
  const store = createStore()
  const writer = { submit: async () => ({ status: 'submitted' }) }
  await assert.rejects(() => submitDecision({ token: issue(), actionResult: 'Dissent', secret: SECRET, store, writer }),
    err => err.code === 'ACTION_NOT_ALLOWED')
  await assert.rejects(() => submitDecision({ token: issue(), actionResult: 'Consent', disposition: 'x'.repeat(501), secret: SECRET, store, writer }),
    err => err.code === 'OPINION_TOO_LONG')
  await assert.rejects(() => submitDecision({ token: issue('999999'), actionResult: 'Consent', secret: SECRET, store, writer }),
    err => err.code === 'RECEIVER_MISMATCH')
})

test('退回后的重新提交任务不允许经中转提交', async () => {
  const resubmitItem = {
    assignId: 'a1', procInstId: 'p1', receiverIds: ['100077'],
    buttons: [{ key: 'Consent', text: '重新提交', operationKey: 'Submit', resubmit: true, visible: true }]
  }
  let snapshot = { items: { a1: resubmitItem } }
  const store = {
    readSnapshot: async () => snapshot,
    readDecisions: async () => ({}),
    writeDecisions: async () => {},
    appendAudit: async () => {}
  }
  const writer = { submit: async () => { throw new Error('should not submit') } }
  await assert.rejects(
    () => submitDecision({ token: issue(), actionResult: 'Consent', secret: SECRET, store, writer }),
    err => err instanceof ApprovalError && err.code === 'ACTION_NOT_ALLOWED' && /重新提交任务/.test(err.message)
  )
})

test('已处理只读待办不可再次提交', async () => {
  const processed = {
    assignId: 'a1', procInstId: 'p1', receiverIds: ['100077'],
    processed: true, processedLabel: '已审核', buttons: []
  }
  const store = createStore({ a1: processed })
  const writer = { submit: async () => { throw new Error('should not submit') } }
  await assert.rejects(
    () => submitDecision({ token: issue(), actionResult: 'Consent', secret: SECRET, store, writer }),
    err => err instanceof ApprovalError && err.code === 'BUTTON_UNAVAILABLE'
  )
})

test('演示或签单审核后快照项转为只读已审核且不写回星空', async () => {
  const demoItem = {
    assignId: 'demo_orsign_001', procInstId: 'demo_proc_001', demo: true,
    approvalMode: 'or', receiverIds: ['demo_u1', 'demo_u2', 'demo_u3'],
    eligibleReceiverIds: ['demo_u1', 'demo_u2', 'demo_u3'],
    receiverStates: [
      { receiverId: 'demo_u1', name: '演示审批人甲', state: 'active', itemStatus: '' },
      { receiverId: 'demo_u2', name: '演示审批人乙', state: 'active', itemStatus: '' },
      { receiverId: 'demo_u3', name: '演示审批人丙', state: 'active', itemStatus: '' }
    ],
    buttons: MULTI_BUTTONS
  }
  let snapshot = { items: { demo_orsign_001: demoItem } }
  let decisions = {}
  const store = {
    readSnapshot: async () => snapshot,
    readDecisions: async () => decisions,
    writeDecisions: async (d) => { decisions = d },
    replaceSnapshotItem: async (item) => { snapshot = { items: { ...snapshot.items, [item.assignId]: item } } },
    appendAudit: async () => {}
  }
  const writer = { submit: async () => ({ status: 'dry_run', mode: 'demo' }) }
  const rec = await submitDecision({
    token: issueFor('demo_orsign_001', ''),
    actionResult: 'Consent',
    disposition: '演示通过',
    receiverId: 'demo_u2',
    secret: SECRET,
    store,
    writer
  })
  assert.equal(rec.status, 'dry_run')
  const item = snapshot.items.demo_orsign_001
  assert.equal(item.processed, true)
  assert.equal(item.processedLabel, '已审核')
  assert.equal(item.processedBy, '演示审批人乙')
  assert.deepEqual(item.buttons, [])
  assert.deepEqual(item.eligibleReceiverIds, [])
  assert.equal(item.receiverStates.find(s => s.receiverId === 'demo_u2').state, 'done')
  assert.equal(item.receiverStates.find(s => s.receiverId === 'demo_u1').state, 'skipped')
})

test('回写失败标记 failed 并记录错误', async () => {
  const store = createStore()
  const writer = { submit: async () => { throw new Error('xmobile 502') } }
  await assert.rejects(() => submitDecision({ token: issue(), actionResult: 'Reject', disposition: '手续不全', secret: SECRET, store, writer }),
    err => err.code === 'WRITE_FAILED')
  assert.equal(store.getDecisions().a1.status, 'failed')
  assert.match(store.getDecisions().a1.error, /xmobile 502/)
})

test('或签：必须选择本人身份，第一人提交后按 assignId 锁定任务', async () => {
  const item = {
    assignId: 'o1', procInstId: 'p1', approvalMode: 'or',
    receiverIds: ['2001', '2002'], eligibleReceiverIds: ['2001', '2002'],
    buttons: MULTI_BUTTONS
  }
  const store = createStore({ o1: item })
  const seen = []
  const writer = { submit: async (it, rec) => { seen.push(rec); return { status: 'submitted' } } }
  await assert.rejects(
    () => submitDecision({ token: issueFor('o1', ''), actionResult: 'Consent', secret: SECRET, store, writer }),
    err => err instanceof ApprovalError && err.code === 'RECEIVER_REQUIRED'
  )
  await assert.rejects(
    () => submitDecision({ token: issueFor('o1', ''), actionResult: 'Consent', receiverId: '9999', secret: SECRET, store, writer }),
    err => err.code === 'RECEIVER_MISMATCH'
  )
  const rec = await submitDecision({ token: issueFor('o1', ''), actionResult: 'Consent', receiverId: '2002', secret: SECRET, store, writer })
  assert.equal(rec.receiverId, '2002')
  assert.equal(rec.selectedReceiverId, '2002')
  assert.equal(rec.decisionKey, 'o1')
  assert.equal(seen[0].receiverId, '2002')
  assert.equal(store.getDecisions().o1.receiverId, '2002')
  // 另一接收人使用新令牌再次提交也被任务级幂等拦截
  await assert.rejects(
    () => submitDecision({ token: issueFor('o1', ''), actionResult: 'Consent', receiverId: '2001', secret: SECRET, store, writer }),
    err => err.code === 'ALREADY_DECIDED'
  )
})

test('串行会签：仅当前激活身份可提交，按 assignId:receiverId 逐人幂等', async () => {
  const base = {
    assignId: 's1', procInstId: 'p1', approvalMode: 'countersign_serial',
    receiverIds: ['3001', '3002'], eligibleReceiverIds: ['3001'],
    buttons: MULTI_BUTTONS
  }
  const store = createStore({ s1: base })
  const seen = []
  const writer = { submit: async (it, rec) => { seen.push(rec); return { status: 'submitted' } } }
  // 等待前序的接收人不可提交
  await assert.rejects(
    () => submitDecision({ token: issueFor('s1', ''), actionResult: 'Consent', receiverId: '3002', secret: SECRET, store, writer }),
    err => err.code === 'RECEIVER_NOT_ACTIVE'
  )
  const first = await submitDecision({ token: issueFor('s1', ''), actionResult: 'Consent', receiverId: '3001', secret: SECRET, store, writer })
  assert.equal(first.decisionKey, 's1:3001')
  assert.equal(seen[0].receiverId, '3001')
  // 同一人重复提交（即使当前状态仍允许）被逐人幂等拦截
  await assert.rejects(
    () => submitDecision({ token: issueFor('s1', ''), actionResult: 'Reject', receiverId: '3001', secret: SECRET, store, writer }),
    err => err.code === 'ALREADY_DECIDED'
  )
  // 前序完成后轮到第二人
  store.setItems({ s1: { ...base, eligibleReceiverIds: ['3002'] } })
  const second = await submitDecision({ token: issueFor('s1', ''), actionResult: 'Consent', receiverId: '3002', secret: SECRET, store, writer })
  assert.equal(second.decisionKey, 's1:3002')
  assert.equal(seen[1].receiverId, '3002')
  assert.equal(store.getDecisions()['s1:3001'].receiverId, '3001')
  assert.equal(store.getDecisions()['s1:3002'].receiverId, '3002')
})

test('令牌已绑定单接收人时不可通过请求体改写身份', async () => {
  const store = createStore()
  const writer = { submit: async () => ({ status: 'submitted' }) }
  await assert.rejects(
    () => submitDecision({ token: issue('100077'), actionResult: 'Consent', receiverId: '100088', secret: SECRET, store, writer }),
    err => err.code === 'RECEIVER_MISMATCH' && /不可更改/.test(err.message)
  )
})

test('回写失败时释放本次令牌，允许使用同一链接重试', async () => {
  const store = createStore()
  let attempts = 0
  const writer = {
    submit: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('下一步处理人为空，请手工指定！')
      return { status: 'submitted' }
    }
  }
  const token = issue()
  await assert.rejects(
    () => submitDecision({ token, actionResult: 'Consent', secret: SECRET, store, writer }),
    err => err instanceof ApprovalError && err.code === 'WRITE_FAILED' && /下一步处理人为空/.test(err.message)
  )
  const failed = store.getDecisions()
  assert.equal(failed.a1.status, 'failed')
  assert.deepEqual(failed.__usedTokens || {}, {})
  const rec = await submitDecision({ token, actionResult: 'Consent', secret: SECRET, store, writer })
  assert.equal(rec.status, 'submitted')
  assert.equal(rec.attempt, undefined)
  assert.equal(attempts, 2)
})

test('并发提交同一待办：LocalStore 决策锁保证只有一次通过幂等检查并只回写一次', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3-approval-'))
  try {
    const store = new LocalStore(dir)
    await store.writeSnapshot({ a1: ITEM })
    let calls = 0
    const writer = {
      submit: async () => {
        calls += 1
        await new Promise(resolve => setTimeout(resolve, 30))
        return { status: 'submitted' }
      }
    }
    const token1 = issueFor('a1', '100077')
    const token2 = issueFor('a1', '100077')
    const results = await Promise.allSettled([
      submitDecision({ token: token1, actionResult: 'Consent', secret: SECRET, store, writer }),
      submitDecision({ token: token2, actionResult: 'Consent', secret: SECRET, store, writer })
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason instanceof ApprovalError, true)
    assert.equal(rejected[0].reason.code, 'ALREADY_DECIDED')
    assert.equal(calls, 1)
    const decisions = await store.readDecisions()
    assert.equal(decisions.a1.status, 'submitted')
    assert.equal(Object.keys(decisions.__usedTokens || {}).length, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
