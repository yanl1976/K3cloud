import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { issueToken, verifyToken } from '../src/token.js'
import { buildPassportSign, buildMobileSign, buildMobileLoginUrl, buildH5Sign, buildH5LoginUrl } from '../src/writer/passport.js'
import {
  parseApprovalActions,
  toApprovalJson,
  syncPending,
  fetchPendingByAssignId,
  fetchAssignByAssignId,
  resolveAssignByProcInstId,
  toProcessedApproval,
  processedResultLabel,
  isResubmitOnly,
  parseApprovalMode,
  toObjectRows,
  buildPendingRow,
  ASSIGN_FORM,
  ASSIGN_HIS_FORM,
  ASSIGN_END_HIS_FORM,
  ASSIGN_FIELDS,
  ASSIGN_HIS_FIELDS,
  MY_PROC_FIELDS
} from '../src/mapper.js'
import { LocalStore } from '../src/store.js'
import { BLOCKED_DB_HOSTS, assertAllowedDbHost, assertAllowedUrl } from '../src/config.js'

const SECRET = 'test-secret-with-at-least-32-characters-long'

function rowToArray(fields, obj) {
  return fields.map(key => obj[key] ?? null)
}

function createMockWebApi(handler) {
  const calls = []
  return {
    calls,
    async queryAll(formId, fields, options = {}) {
      calls.push({ formId, fields, options })
      const out = typeof handler === 'function' ? handler(formId, fields, options) : (handler[formId] || [])
      return out
    }
  }
}

const assignObj = {
  FASSIGNID: 'a1', FReceiverId: 100077, 'FReceiverId.FName': '严浪', FStatus: 0,
  FObjectTypeId: 'PUR_Requisition', FBillNumber: 'CGSQ202612250018', FKeyValue: '114069',
  FTitle: '采购申请', FContent: '', FCreateTime: '2026-12-25T17:15:00Z', 'FSenderId.FName': '吕颖',
  FPreResultName: '', FPreDisposition: '', 'FProcDefId.FDisplayName': '采购申请单审批流程',
  FActName: '负责人审核', FActivityName: '负责人审核', 'FTmpId.FName': '采购申请单审批流程',
  FSummary: '服务器维修', FIsLocked: false
}

test('一次性令牌签发与验签', () => {
  const token = issueToken({ assignId: 'A1', procInstId: 'P1', receiverId: '100077', jti: 'j1', secret: SECRET, ttlSeconds: 60, nowSec: 1000 })
  const v = verifyToken(token, SECRET, 1001)
  assert.equal(v.ok, true)
  assert.deepEqual(v.payload, { assignId: 'A1', procInstId: 'P1', receiverId: '100077', jti: 'j1', exp: 1060 })
  assert.equal(verifyToken(token, SECRET, 1060).reason, 'expired')
  assert.equal(verifyToken(token, 'wrong-secret-with-at-least-32-characters', 1001).reason, 'bad_signature')
  assert.equal(verifyToken(token + 'x', SECRET, 1001).reason, 'bad_signature')
})

test('移动免登签名符合 Ordinal 排序 SHA-256 与 Base64 约定', () => {
  const params = { acctId: '659390e630308e', username: '严浪', appId: 'APP1', appSecret: 'SEC1', timestampSec: 1700000000 }
  const { sign, sign64 } = buildMobileSign(params)
  const expected = crypto.createHash('sha256')
    .update(['659390e630308e', '严浪', 'APP1', 'SEC1', '1700000000'].sort().join(''))
    .digest('hex')
  assert.equal(sign, expected)
  const decoded = JSON.parse(Buffer.from(sign64, 'base64').toString('utf8'))
  assert.equal(decoded.sign, expected)
  assert.equal(decoded.username, encodeURIComponent('严浪'))
  assert.equal(decoded.timestamp, '1700000000')

  const url = new URL(buildMobileLoginUrl({ serverUrl: 'http://k3.local:8899/K3Cloud/', acctId: params.acctId, lcId: 2052, formId: 'MOB_DistributionWFBill', pkId: 'A1', sign64 }))
  assert.equal(url.pathname, '/K3Cloud/xmobile/cloud.html')
  assert.equal(url.searchParams.get('entryrole'), 'oo')
  assert.equal(url.searchParams.get('pkid'), 'A1')
  assert.equal(url.searchParams.get('sign'), sign64)
})

test('后台测试链接签名同为 SHA-256，H5 URL 保留站点前缀', () => {
  const p = { dbId: '659390e630308e', userName: 'demo', appId: 'JCTest', appSecret: 'SEC1', timestampSec: '1700000000' }
  const sign = buildH5Sign(p)
  const expected = crypto.createHash('sha256')
    .update(['659390e630308e', 'demo', 'JCTest', 'SEC1', '1700000000'].sort().join(''))
    .digest('hex')
  assert.equal(sign, expected)
  assert.equal(buildH5Sign(p), buildMobileSign({ acctId: p.dbId, username: p.userName, appId: p.appId, appSecret: p.appSecret, timestampSec: p.timestampSec }).sign)
  const url = buildH5LoginUrl({ serverUrl: 'http://localhost/K3Cloud/', ud: 'abc' })
  assert.equal(url, 'http://localhost/K3Cloud/html5/index.aspx?ud=abc')
})

test('可选：用环境变量 K3_APP_SECRET 核对审批中转站后台签名', { skip: !process.env.K3_APP_SECRET }, () => {
  const sign = buildPassportSign({
    dbId: '659390e630308e',
    username: '预设用户',
    appId: '376215_R00u0yEp1oGV59TuxfwtVaWrygx+6pOH',
    appSecret: process.env.K3_APP_SECRET,
    timestampSec: process.env.K3_SAMPLE_TIMESTAMP || '1798445627'
  })
  // 密钥重置后旧样例签名会变化：仅当显式提供 K3_SAMPLE_SIGN 时做精确比对
  assert.match(sign, /^[0-9a-f]{64}$/)
  if (process.env.K3_SAMPLE_SIGN) assert.equal(sign, process.env.K3_SAMPLE_SIGN)
})

test('审批动作 XML 仅保留一期 Consent/Reject 并读取中文名', () => {
  const xml = `<AssignResultForSer><AssignResults>
    <AssignResult><Id>Consent</Id><Name>/2052/审核通过/1033/Approval Successful</Name><OperationKey>Audit</OperationKey><ApprovalType>Forward</ApprovalType></AssignResult>
    <AssignResult><Id>Reject</Id><Name>/2052/驳回重审/1033/Dismiss</Name><ApprovalType>Reject</ApprovalType></AssignResult>
    <AssignResult><Id>Dissent</Id><Name>/2052/终止流程/1033/Terminate Flow</Name><ApprovalType>Terminate</ApprovalType></AssignResult>
  </AssignResults></AssignResultForSer>`
  const actions = parseApprovalActions(xml)
  assert.deepEqual(actions.map(a => [a.key, a.text]), [['Consent', '审核通过'], ['Reject', '驳回重审']])
  assert.equal(actions[0].resubmit, false)
})

test('开始节点的重新提交（Consent/OperationKey=Submit）被识别为退回重提任务而非审批动作', () => {
  const xml = `<AssignResultForSer><AssignResults>
    <AssignResult><Id>Consent</Id><Name>/2052/重新提交/1033/Resubmit</Name><OperationKey>Submit</OperationKey><ApprovalType>Forward</ApprovalType></AssignResult>
    <AssignResult><Id>Dissent</Id><Name>/2052/终止流程/1033/Terminate Flow</Name><OperationKey>AbortWithUnAuditProcInst</OperationKey><ApprovalType>Terminate</ApprovalType></AssignResult>
  </AssignResults></AssignResultForSer>`
  const actions = parseApprovalActions(xml)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].key, 'Consent')
  assert.equal(actions[0].text, '重新提交')
  assert.equal(actions[0].resubmit, true)
  assert.equal(isResubmitOnly({ buttons: actions }), true)
  assert.equal(isResubmitOnly({ buttons: [{ key: 'Consent', text: '审核通过', operationKey: 'Audit', resubmit: false }] }), false)
})

test('待办行映射产出最小 JSON 契约', () => {
  const row = {
    FASSIGNID: 'a1', FACTINSTID: 'f1', FPROCINSTID: 'p1', FPROCDEFID: 'd1',
    procNumber: 'CGSQ202612250018_20261225171500', procBillNo: 'CGSQ202612250018',
    FOBJECTTYPEID: 'PUR_Requisition', FKEYVALUE: '114069', FACTNAME: '负责人审核',
    initiatorName: '吕颖', procCreateTime: new Date('2026-12-25T17:15:00Z'),
    FRECEIVERNAMES: '严浪', receiverIds: '100077', FISALLOWADDSIGN: 0,
    FISALLOWFORWARD: 1, FISALLOWBATCHDEAL: 1, FISALLOWPASSROUND: 0,
    FISREJECTSTARTNODE: 0, FISLOCKED: 0, FDEFAULTRESULT: 'Consent',
    FAPPROVALACTION: '<AssignResult><Id>Consent</Id><Name>/2052/审核通过</Name><ApprovalType>Forward</ApprovalType></AssignResult><AssignResult><Id>Reject</Id><Name>/2052/驳回重审</Name><ApprovalType>Reject</ApprovalType></AssignResult>'
  }
  const json = toApprovalJson(row)
  assert.equal(json.assignId, 'a1')
  assert.equal(json.billNo, 'CGSQ202612250018')
  assert.equal(json.factName, '负责人审核')
  assert.deepEqual(json.receiverIds, ['100077'])
  assert.deepEqual(json.buttons.map(b => b.key), ['Consent', 'Reject'])
  assert.equal(json.actionPermissions.allowReject, true)
  assert.equal(json.approvalMode, 'single')
  assert.deepEqual(json.receiverStates.map(s => [s.receiverId, s.name, s.state]), [['100077', '', 'active']])
  assert.deepEqual(json.eligibleReceiverIds, ['100077'])
})

test('多接收人模式判定：或签 / 串行会签 / 并行会签', () => {
  const serial = '<ApprovalPolicy><IsCountersign>True</IsCountersign><IsSerialModel>True</IsSerialModel></ApprovalPolicy>'
  const parallel = '<ApprovalPolicy><IsCountersign>True</IsCountersign><IsSerialModel>False</IsSerialModel></ApprovalPolicy>'
  assert.equal(parseApprovalMode({ policyXml: serial, receiverCount: 1 }), 'single')
  assert.equal(parseApprovalMode({ policyXml: '', receiverCount: 3 }), 'or')
  assert.equal(parseApprovalMode({ policyXml: '<IsCountersign>False</IsCountersign>', receiverCount: 3 }), 'or')
  assert.equal(parseApprovalMode({ policyXml: serial, receiverCount: 2 }), 'countersign_serial')
  assert.equal(parseApprovalMode({ policyXml: parallel, receiverCount: 2 }), 'countersign_parallel')
})

test('到办行映射：串行会签当前仅激活项可操作，等待/已处理项状态正确', () => {
  const row = {
    FASSIGNID: 'a2', FACTINSTID: 'f2', FPROCINSTID: 'p2', FPROCDEFID: 'd2',
    procBillNo: 'FHTZ202612290005', FOBJECTTYPEID: 'SAL_DELIVERYNOTICE', FKEYVALUE: '1', FACTNAME: '财务部负责人',
    FRECEIVERNAMES: '郭继芳,马家梅', receiverIds: '2001,2002', receiverUsers: '2001:郭继芳|2002:马家梅',
    FPOLICYXML: '<IsCountersign>True</IsCountersign><IsSerialModel>True</IsSerialModel>',
    approvalItems: '2001:0::|2002:4::',
    FAPPROVALACTION: '<AssignResult><Id>Consent</Id><Name>/2052/审核通过</Name><ApprovalType>Forward</ApprovalType></AssignResult>'
  }
  const json = toApprovalJson(row)
  assert.equal(json.approvalMode, 'countersign_serial')
  assert.deepEqual(json.receiverStates.map(s => [s.receiverId, s.name, s.state]), [
    ['2001', '郭继芳', 'active'],
    ['2002', '马家梅', 'waiting']
  ])
  assert.deepEqual(json.eligibleReceiverIds, ['2001'])

  const next = toApprovalJson({ ...row, approvalItems: '2001:1:Consent:2026-12-30 10:00:00|2002:0::' })
  assert.deepEqual(next.eligibleReceiverIds, ['2002'])
  assert.equal(next.receiverStates[0].state, 'done')
  assert.equal(next.receiverStates[0].actionResult, 'Consent')
  assert.equal(next.receiverStates[1].state, 'active')
})

test('到办行映射：或签全部可操作，并行会签排除已处理项', () => {
  const base = {
    FASSIGNID: 'a3', FACTINSTID: 'f3', FPROCINSTID: 'p3', FPROCDEFID: 'd3',
    procBillNo: 'FKSQ005115', FOBJECTTYPEID: 'CN_PAYAPPLY', FKEYVALUE: '1', FACTNAME: '财务确认',
    FRECEIVERNAMES: '马家梅,王志玲,张莉曼', receiverIds: '3001,3002,3003',
    receiverUsers: '3001:马家梅|3002:王志玲|3003:张莉曼',
    FAPPROVALACTION: '<AssignResult><Id>Consent</Id><Name>/2052/审核通过</Name></AssignResult>'
  }
  const or = toApprovalJson({ ...base, FPOLICYXML: null, approvalItems: null })
  assert.equal(or.approvalMode, 'or')
  assert.deepEqual(or.eligibleReceiverIds, ['3001', '3002', '3003'])

  const parallel = toApprovalJson({
    ...base,
    FPOLICYXML: '<IsCountersign>True</IsCountersign><IsSerialModel>False</IsSerialModel>',
    approvalItems: '3001:1:Consent:2026-12-30 10:00:00|3002:0::|3003:0::'
  })
  assert.equal(parallel.approvalMode, 'countersign_parallel')
  assert.deepEqual(parallel.eligibleReceiverIds, ['3002', '3003'])
  assert.equal(parallel.receiverStates[0].state, 'done')
})

test('ExecuteBillQuery 数组行转为对象行，按 FASSIGNID 聚合多接收人待办', () => {
  const fields = ['FASSIGNID', 'FReceiverId', 'FReceiverId.FName', 'FActName']
  const objs = toObjectRows([
    ['a1', 100077, '严浪', '财务确认'],
    ['a1', 101604, '马家梅', '财务确认']
  ], fields)
  assert.deepEqual(objs[0], { FASSIGNID: 'a1', FReceiverId: 100077, 'FReceiverId.FName': '严浪', FActName: '财务确认' })
  const row = buildPendingRow(objs)
  assert.equal(row.FASSIGNID, 'a1')
  assert.equal(row.receiverIds, '100077,101604')
  assert.equal(row.receiverUsers, '100077:严浪|101604:马家梅')
  assert.equal(row.FACTNAME, '财务确认')
})

test('syncPending 通过标准 WebAPI 拉取 WF_AssignmentBill 并写入快照', async () => {
  const saved = {}
  const store = { writeSnapshot: async (items) => { saved.items = items } }
  const webApi = createMockWebApi(() => [
    rowToArray(ASSIGN_FIELDS, assignObj),
    rowToArray(ASSIGN_FIELDS, { ...assignObj, FReceiverId: 101604, 'FReceiverId.FName': '马家梅' }),
    rowToArray(ASSIGN_FIELDS, { ...assignObj, FASSIGNID: 'a2', FReceiverId: 2001, 'FReceiverId.FName': '张慧霞' })
  ])
  const result = await syncPending({ webApi, store })
  assert.deepEqual(result, { total: 3, unique: 2 })
  assert.deepEqual(Object.keys(saved.items).sort(), ['a1', 'a2'])
  assert.equal(webApi.calls[0].formId, ASSIGN_FORM)
  assert.equal(webApi.calls[0].options.filter, 'FStatus=0')
  assert.deepEqual(saved.items.a1.receiverIds, ['100077', '101604'])
  assert.equal(saved.items.a1.receiverUsers['101604'], '马家梅')
})

test('syncPending 保留快照中的演示待办（demo=true）', async () => {
  const saved = {}
  const demoItem = { assignId: 'demo_orsign_001', demo: true, receiverIds: ['u1', 'u2'] }
  const store = {
    readSnapshot: async () => ({ items: { demo_orsign_001: demoItem, old_real: { assignId: 'old_real' } } }),
    writeSnapshot: async (items) => { saved.items = items }
  }
  const webApi = createMockWebApi(() => [rowToArray(ASSIGN_FIELDS, assignObj)])
  const result = await syncPending({ webApi, store })
  assert.equal(result.total, 1)
  assert.equal(result.unique, 2)
  assert.deepEqual(Object.keys(saved.items).sort(), ['a1', 'demo_orsign_001'])
  assert.equal(saved.items.demo_orsign_001.demo, true)
})

test('入口回源按 FASSIGNID 精确查询单个在审待办', async () => {
  const webApi = createMockWebApi(() => [rowToArray(ASSIGN_FIELDS, assignObj)])
  const item = await fetchPendingByAssignId({ webApi, assignId: 'a1' })
  assert.equal(item.assignId, 'a1')
  assert.equal(item.billNo, 'CGSQ202612250018')
  assert.equal(webApi.calls[0].formId, ASSIGN_FORM)
  assert.match(webApi.calls[0].options.filter, /FASSIGNID='a1'/)
  assert.match(webApi.calls[0].options.filter, /FStatus=0/)
  assert.equal(await fetchPendingByAssignId({ webApi: createMockWebApi(() => []), assignId: 'nope' }), null)
  assert.equal(await fetchPendingByAssignId({ webApi, assignId: '' }), null)
})

test('已处理待办按 FASSIGNID 回源并转换为只读已审核页数据', async () => {
  assert.equal(processedResultLabel('Consent'), '已审核')
  assert.equal(processedResultLabel('审核通过'), '已审核')
  assert.equal(processedResultLabel('Reject'), '已驳回')
  assert.equal(processedResultLabel('驳回重审'), '已驳回')
  assert.equal(processedResultLabel('Cancel'), '已终止')
  assert.equal(processedResultLabel(''), '已处理')

  const row = {
    FASSIGNID: 'o-done', FACTINSTID: 'f-done', FPROCINSTID: 'p-done', FPROCDEFID: 'd-done',
    procBillNo: 'FKSQ005115', FOBJECTTYPEID: 'CN_PAYAPPLY', FKEYVALUE: '1', FACTNAME: '财务确认',
    FRECEIVERNAMES: '马家梅,王志玲,张莉曼', receiverIds: '101604,101611,101647',
    receiverUsers: '101604:马家梅|101611:王志玲|101647:张莉曼',
    approvalItems: '101604:1:Consent:2026-12-30 10:00:00',
    FPOLICYXML: null, FAPPROVALACTION: '<AssignResult><Id>Consent</Id><Name>/2052/审核通过</Name></AssignResult>',
    assignStatus: '1', approvalResult: 'Consent', assignCompletedTime: '2026-12-30T02:00:00Z'
  }
  const processed = toProcessedApproval(row)
  assert.equal(processed.processed, true)
  assert.equal(processed.processedLabel, '已审核')
  assert.equal(processed.processedBy, '马家梅')
  assert.deepEqual(processed.buttons, [])
  // 任务仍在运行中且查不到完成结果时不冒充已处理
  assert.equal(toProcessedApproval({ ...row, assignStatus: '0', procStatus: '2', approvalResult: '', approvalItems: '' }), null)

  const hisObj = {
    FASSIGNID: 'o-done', FReceiverId: 101604, 'FReceiverId.FName': '马家梅', FStatus: 1,
    FBillNo: 'FKSQ005115', FObjectTypeId: 'CN_PAYAPPLY', FCompletedTime: '2026-12-30T02:00:00Z',
    FCreateTime: '2026-12-29T02:00:00Z', FPreResultName: '审核通过', FPreDisposition: '同意',
    FTitle: '付款申请', FContent: '', 'FSenderId.FName': '张颖', FIsLocked: false, FProcDefId: 'd1'
  }
  const webApi = createMockWebApi((formId) => formId === ASSIGN_HIS_FORM ? [rowToArray(ASSIGN_HIS_FIELDS, hisObj)] : [])
  const fetched = await fetchAssignByAssignId({ webApi, assignId: 'o-done' })
  assert.equal(fetched.processedLabel, '已审核')
  assert.equal(fetched.processedBy, '马家梅')
  assert.equal(fetched.billNo, 'FKSQ005115')
  assert.equal(webApi.calls[0].formId, ASSIGN_HIS_FORM)
  assert.match(webApi.calls[0].options.filter, /FASSIGNID='o-done'/)
  assert.equal(await fetchAssignByAssignId({ webApi: createMockWebApi(() => []), assignId: 'x' }), null)
})

test('已办未命中时回源归档 WF_AssignmentBillEndHis', async () => {
  const endObj = {
    FASSIGNID: 'old-1', FReceiverId: 100077, 'FReceiverId.FName': '严浪', FStatus: 1,
    FBillNo: 'YSD202401010001', FObjectTypeId: 'AR_receivable', FCompletedTime: '2024-01-02T03:04:05Z',
    FCreateTime: '2024-01-01T03:04:05Z', FPreResultName: '驳回重审', FPreDisposition: '退回',
    FTitle: '应收单', FContent: '', 'FSenderId.FName': '张颖', FIsLocked: false, FProcDefId: 'd2'
  }
  const webApi = createMockWebApi((formId) => formId === ASSIGN_END_HIS_FORM ? [rowToArray(ASSIGN_HIS_FIELDS, endObj)] : [])
  const fetched = await fetchAssignByAssignId({ webApi, assignId: 'old-1' })
  assert.equal(fetched.processedLabel, '已驳回')
  assert.equal(fetched.billNo, 'YSD202401010001')
  assert.deepEqual(webApi.calls.map(c => c.formId), [ASSIGN_HIS_FORM, ASSIGN_END_HIS_FORM])
})

test('入口 pkId=FPROCINSTID 时经 WF_MyProcInst 定位到任务', async () => {
  const procObj = {
    FPROCINSTID: 'p-1', FNUMBER: 'YSD202610103970_20261010154244', FBILLNUMBER: 'YSD202610103970',
    FOBJECTTYPEID: 'AR_receivable', FSTATUS: '2', FORIGINATORID: 101590, 'FOriginatorId.FName': '张颖',
    'FProcDefId.FDisplayName': '标准应收单（集团）', FSUMMARY: '', FTITLE: ''
  }
  const webApi = createMockWebApi((formId, fields, options) => {
    if (formId === 'WF_MyProcInst') return [rowToArray(MY_PROC_FIELDS, procObj)]
    if (formId === ASSIGN_FORM) return [rowToArray(ASSIGN_FIELDS, { ...assignObj, FASSIGNID: 'a9', FObjectTypeId: 'AR_receivable', FBillNumber: 'YSD202610103970' })]
    return []
  })
  const resolved = await resolveAssignByProcInstId({ webApi, procInstId: 'p-1' })
  assert.deepEqual(resolved, { assignId: 'a9', ambiguous: false })
  assert.match(webApi.calls[1].options.filter, /FObjectTypeId='AR_receivable'/)
  assert.match(webApi.calls[1].options.filter, /FBillNumber='YSD202610103970'/)
  assert.equal(await resolveAssignByProcInstId({ webApi: createMockWebApi(() => []), procInstId: 'none' }).then(r => r.assignId), '')
})

test('LocalStore mergeSnapshotItem 合并入口回源的新待办且不重复写', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3-store-'))
  try {
    const store = new LocalStore(dir)
    await store.writeSnapshot({ a1: { assignId: 'a1' } })
    await store.mergeSnapshotItem({ assignId: 'a2' })
    let snap = await store.readSnapshot()
    assert.deepEqual(Object.keys(snap.items).sort(), ['a1', 'a2'])
    const before = snap.snapshotAt
    await store.mergeSnapshotItem({ assignId: 'a2' })
    snap = await store.readSnapshot()
    assert.equal(snap.snapshotAt, before)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('LocalStore replaceSnapshotItem 覆盖已有待办状态，removeSnapshotItem 移除已完成待办', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3-store-'))
  try {
    const store = new LocalStore(dir)
    await store.writeSnapshot({ a1: { assignId: 'a1', eligibleReceiverIds: ['1'] } })
    const snapAt = (await store.readSnapshot()).snapshotAt
    await store.replaceSnapshotItem({ assignId: 'a1', eligibleReceiverIds: ['2'] })
    let snap = await store.readSnapshot()
    assert.deepEqual(snap.items.a1.eligibleReceiverIds, ['2'])
    assert.equal(snap.snapshotAt, snapAt)
    await store.removeSnapshotItem('a1')
    snap = await store.readSnapshot()
    assert.deepEqual(snap.items, {})
    await store.removeSnapshotItem('not-exists')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('边界主机硬拦截', () => {
  for (const host of BLOCKED_DB_HOSTS) {
    if (host !== '198.168.6.15') {
      assert.throws(() => assertAllowedDbHost(host), /边界主机/)
    }
    assert.throws(() => assertAllowedUrl(`http://${host}:8899/k3cloud/`, 'K3_SERVER_URL'), /边界主机/)
  }
  // 198.168.6.15 已获用户明确授权，仅用于正式库只读查询
  assert.equal(assertAllowedDbHost('198.168.6.15'), '198.168.6.15')
  assert.equal(assertAllowedDbHost('198.168.6.26'), '198.168.6.26')
  assert.equal(assertAllowedUrl('http://198.168.6.26:8899/k3cloud/', 'K3_SERVER_URL'), '198.168.6.26')
  // 198.168.6.14 仅精确放行审批免登地址，其它路径仍拦截
  assert.throws(() => assertAllowedUrl('http://198.168.6.14:8899/k3cloud/', 'K3_SERVER_URL'), /边界主机/)
  assert.equal(assertAllowedUrl('http://198.168.6.14/k3cloud', 'K3_SERVER_URL'), '198.168.6.14')
  assert.throws(() => assertAllowedUrl('http://198.168.6.14/k3cloud', 'OTHER_URL'), /边界主机/)
})
