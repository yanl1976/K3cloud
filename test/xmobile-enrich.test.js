import test from 'node:test'
import assert from 'node:assert/strict'
import { applyXmobileToItem } from '../src/xmobile-enrich.js'
import { isResubmitOnly, toApprovalJson } from '../src/mapper.js'

const baseItem = toApprovalJson({
  FASSIGNID: 'a1', FPROCINSTID: '', FACTINSTID: '', FPROCDEFID: '',
  procNumber: '', procBillNo: 'CGSQ202612300001', FOBJECTTYPEID: 'PUR_Requisition', FKEYVALUE: '114069',
  FACTNAME: '负责人审核', procDefName: '采购申请单审批流程', initiatorName: '吕颖',
  procCreateTime: '2026-12-30T10:00:00Z', FRECEIVERNAMES: '严浪',
  receiverIds: '100077', receiverUsers: '100077:严浪', FSUMMARY: '服务器维修'
})

const detail = {
  header: [{ label: '申请部门', value: '电传部' }],
  entries: { columns: [{ key: 'FMaterialName', label: '物料名称' }], rows: [{ FMaterialName: '螺栓' }] },
  attachments: [{ attId: '849002', name: '签收单.jpg', ext: 'jpg', kind: 'image' }],
  trace: [{ node: '提交', approver: '吕颖', action: '已提交', opinion: '', time: '2026-12-30 10:00:00' }],
  currentReceivers: [{ receiverId: '100077', name: '严浪', actionResult: '', state: 'active' }],
  procInstStatus: 'Running',
  procInstNumber: 'CGSQ202612300001_20261230100000',
  buttons: [
    { key: 'Consent', text: '审核通过', operationKey: 'Audit', resubmit: false, visible: true },
    { key: 'Reject', text: '驳回重审', operationKey: 'Reject', resubmit: false, visible: true }
  ]
}

test('applyXmobileToItem 合并单据头/明细/附件/轨迹，并以本人按钮生成可操作按钮', () => {
  const out = applyXmobileToItem(baseItem, [{ receiverId: '100077', username: '严浪', ok: true, detail }], null)
  assert.deepEqual(out.buttons.map(b => b.key), ['Consent', 'Reject'])
  assert.equal(out.actionPermissions.allowReject, true)
  assert.equal(out.approvalMode, 'single')
  assert.equal(out.eligibleReceiverIds[0], '100077')
  assert.equal(out.billSummary.find(r => r.label === '申请部门').value, '电传部')
  assert.equal(out.billEntries.rows[0].FMaterialName, '螺栓')
  assert.equal(out.attachments[0].attId, '849002')
  assert.equal(out.trace[0].node, '提交')
  assert.equal(out.procInstNumber, 'CGSQ202612300001_20261230100000')
  assert.equal(out.actionNotice, '')
})

test('多接收人串行会签：本人按钮无审核动作视为等待，仅激活接收人可操作', () => {
  const multi = toApprovalJson({
    FASSIGNID: 'a2', procBillNo: 'FHTZ202612300002', FOBJECTTYPEID: 'SAL_DELIVERYNOTICE', FKEYVALUE: '1',
    FACTNAME: '财务部负责人', FRECEIVERNAMES: '郭继芳,马家梅', receiverIds: '101602,101604',
    receiverUsers: '101602:郭继芳|101604:马家梅'
  })
  const activeDetail = { ...detail, buttons: detail.buttons, currentReceivers: [
    { receiverId: '101602', name: '郭继芳', actionResult: '', state: 'active' },
    { receiverId: '101604', name: '马家梅', actionResult: '', state: 'active' }
  ] }
  const readonlyDetail = { ...detail, buttons: [], currentReceivers: activeDetail.currentReceivers }
  const out = applyXmobileToItem(multi, [
    { receiverId: '101602', username: '郭继芳', ok: true, detail: activeDetail },
    { receiverId: '101604', username: '马家梅', ok: true, detail: readonlyDetail }
  ], null)
  assert.equal(out.approvalMode, 'countersign_serial')
  assert.deepEqual(out.receiverStates.map(s => [s.receiverId, s.state]), [['101602', 'active'], ['101604', 'waiting']])
  assert.deepEqual(out.eligibleReceiverIds, ['101602'])
  assert.deepEqual(out.buttons.map(b => b.key), ['Consent', 'Reject'])
})

test('多接收人已完成项标为 done 并排除在可操作身份外', () => {
  const multi = toApprovalJson({
    FASSIGNID: 'a3', procBillNo: 'FHTZ202612300003', FOBJECTTYPEID: 'SAL_DELIVERYNOTICE', FKEYVALUE: '1',
    FACTNAME: '财务部负责人', FRECEIVERNAMES: '郭继芳,马家梅', receiverIds: '101602,101604',
    receiverUsers: '101602:郭继芳|101604:马家梅'
  })
  const doneDetail = {
    ...detail,
    currentReceivers: [
      { receiverId: '101602', name: '郭继芳', actionResult: '审核通过', state: 'done' },
      { receiverId: '101604', name: '马家梅', actionResult: '', state: 'active' }
    ]
  }
  const out = applyXmobileToItem(multi, [
    { receiverId: '101602', username: '郭继芳', ok: true, detail: { ...doneDetail, buttons: [] } },
    { receiverId: '101604', username: '马家梅', ok: true, detail: doneDetail }
  ], null)
  assert.equal(out.approvalMode, 'countersign_parallel')
  assert.equal(out.receiverStates[0].state, 'done')
  assert.equal(out.receiverStates[0].actionResult, '审核通过')
  assert.deepEqual(out.eligibleReceiverIds, ['101604'])
})

test('已处理待办只读：不提供按钮，仍合并明细与轨迹', () => {
  const processed = {
    ...baseItem,
    processed: true,
    processedLabel: '已审核',
    processedBy: '严浪'
  }
  const out = applyXmobileToItem(processed, [], { ok: true, detail })
  assert.deepEqual(out.buttons, [])
  assert.equal(out.processed, true)
  assert.equal(out.billEntries.rows[0].FMaterialName, '螺栓')
  assert.equal(out.trace.length, 1)
})

test('无法以本人身份加载按钮时给出提示；重新提交任务识别为 exitOnly', () => {
  const noButtons = applyXmobileToItem(baseItem, [{ receiverId: '100077', username: '严浪', ok: false, error: '云通行证未激活' }], { ok: true, detail: { ...detail, buttons: [] } })
  assert.deepEqual(noButtons.buttons, [])
  assert.match(noButtons.actionNotice, /云通行证未激活/)

  const resubmitDetail = { ...detail, buttons: [{ key: 'Consent', text: '重新提交', operationKey: 'Submit', resubmit: true, visible: true }] }
  const resubmit = applyXmobileToItem(baseItem, [{ receiverId: '100077', username: '严浪', ok: true, detail: resubmitDetail }], null)
  assert.equal(isResubmitOnly(resubmit), true)
})
