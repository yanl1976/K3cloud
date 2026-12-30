import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyTestApproverOverride, resolveOriginalView, normalizeTestApproverOverride } from '../src/test-override.js'
import { loadProtocol, XMobileWriter } from '../src/writer/xmobile.js'

const PROTOCOL_FILE = path.resolve(fileURLToPath(new URL('../config/xmobile-protocol.json', import.meta.url)))

const OVERRIDE = { id: '100077', name: '严浪', since: '', objectTypes: [] }

const rawItem = () => ({
  assignId: 'a1',
  procInstId: 'p1',
  objectTypeId: 'PUR_Requisition',
  createTime: '2026-12-30 21:40:00',
  receiverIds: ['101234'],
  receiverUsers: { '101234': '王五' },
  pendingApprovers: ['王五'],
  approvalMode: 'single',
  receiverStates: [{ receiverId: '101234', name: '王五', itemStatus: '0', state: 'active', actionResult: '', completedTime: '' }],
  eligibleReceiverIds: ['101234'],
  buttons: [{ key: 'Consent', text: '审核通过', visible: true }, { key: 'Reject', text: '驳回重审', visible: true }]
})

test('测试审批人覆盖：展示为严浪，保留原始接收人与回写签名人', () => {
  const item = applyTestApproverOverride(rawItem(), OVERRIDE)
  assert.deepEqual(item.receiverIds, ['100077'])
  assert.deepEqual(item.receiverUsers, { '100077': '严浪' })
  assert.deepEqual(item.pendingApprovers, ['严浪'])
  assert.deepEqual(item.eligibleReceiverIds, ['100077'])
  assert.equal(item.approvalMode, 'single')
  assert.equal(item.receiverStates.length, 1)
  assert.equal(item.receiverStates[0].name, '严浪')
  assert.equal(item.receiverStates[0].state, 'active')
  assert.equal(item.buttons.length, 2)
  assert.equal(item.testOverride.actorId, '101234')
  assert.equal(item.testOverride.actorName, '王五')
  assert.deepEqual(item.testOverride.originalReceiverIds, ['101234'])
})

test('测试审批人覆盖：SINCE / OBJECT_TYPES 范围外不生效', () => {
  const beforeSince = applyTestApproverOverride(rawItem(), { ...OVERRIDE, since: '2026-12-30 21:41:00' })
  assert.equal(beforeSince.receiverIds[0], '101234')
  assert.equal(beforeSince.testOverride, undefined)

  const otherType = applyTestApproverOverride(rawItem(), { ...OVERRIDE, objectTypes: ['CN_RECLAIMBILL'] })
  assert.equal(otherType.receiverIds[0], '101234')

  const inScope = applyTestApproverOverride(rawItem(), { ...OVERRIDE, since: '2026-12-30 21:00:00', objectTypes: ['PUR_Requisition'] })
  assert.equal(inScope.receiverIds[0], '100077')
})

test('测试审批人覆盖：已处理/演示待办不覆盖；配置不完整返回 null 视为关闭', () => {
  const processed = { ...rawItem(), processed: true }
  assert.equal(applyTestApproverOverride(processed, OVERRIDE).receiverIds[0], '101234')
  const demo = { ...rawItem(), demo: true }
  assert.equal(applyTestApproverOverride(demo, OVERRIDE).receiverIds[0], '101234')
  assert.equal(normalizeTestApproverOverride({}), null)
  assert.equal(normalizeTestApproverOverride({ id: '100077' }), null)
})

test('测试审批人覆盖：多接收人时按原始可操作状态选真实签名人（串行会签取当前 active）', () => {
  const multi = {
    ...rawItem(),
    receiverIds: ['u1', 'u2'],
    receiverUsers: { u1: '甲', u2: '乙' },
    pendingApprovers: ['甲', '乙'],
    approvalMode: 'countersign_serial',
    receiverStates: [
      { receiverId: 'u1', name: '甲', state: 'waiting' },
      { receiverId: 'u2', name: '乙', state: 'active' }
    ],
    eligibleReceiverIds: ['u2']
  }
  const item = applyTestApproverOverride(multi, OVERRIDE)
  assert.deepEqual(item.receiverIds, ['100077'])
  assert.equal(item.testOverride.actorId, 'u2')
  assert.equal(item.testOverride.actorName, '乙')
  // 覆盖后展示单接收人严浪，不再暴露多接收人状态
  assert.equal(item.receiverStates.length, 1)
  assert.equal(item.approvalMode, 'single')
})

test('resolveOriginalView 还原真实接收人视图供 xmobile 只读加载', () => {
  const overridden = applyTestApproverOverride(rawItem(), OVERRIDE)
  const restored = resolveOriginalView(overridden)
  assert.equal(restored.testOverride, undefined)
  assert.deepEqual(restored.receiverIds, ['101234'])
  assert.deepEqual(restored.receiverUsers, { '101234': '王五' })
  assert.deepEqual(restored.pendingApprovers, ['王五'])
  assert.equal(restored.approvalMode, 'single')
  assert.equal(restored.receiverStates[0].name, '王五')
})

test('回写签名人使用测试覆盖记录的真实审批人姓名（非展示用严浪）', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const cfg = {
    writeMode: 'dry_run',
    xmobileHttpTimeoutMs: 5000,
    k3: {
      serverUrl: 'http://198.168.6.14/k3cloud',
      acctId: '671b132d56e303',
      appId: '376798_5cfC1Zhs0kr84X9L6/0p4ZyH7M0cRrqp',
      appSecret: 'test-secret-value',
      username: '预设用户',
      lcId: 2052
    }
  }
  const writer = new XMobileWriter({ cfg, protocol })
  const overridden = applyTestApproverOverride(rawItem(), OVERRIDE)
  const result = await writer.submit(overridden, {
    assignId: 'a1', receiverId: '100077', actionResult: 'Consent', disposition: '同意'
  })
  assert.equal(result.status, 'dry_run')
  assert.equal(result.preview.loginUser, '王五')
})
