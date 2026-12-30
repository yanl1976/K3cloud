import test from 'node:test'
import assert from 'node:assert/strict'
import { parseXmobileLoadData, parseButtons, parseEntries, loadXmobileDetail } from '../src/xmobile-reader.js'

function buildLoadData({ consentName = '审核通过', includeReject = true } = {}) {
  const buttons = [
    { key: 'Consent', name: consentName },
    ...(includeReject ? [{ key: 'Reject', name: '驳回重审' }] : []),
    { key: 'FFeedback', name: '反馈' },
    { key: 'FApproval', name: '更多', sub_button: [{ key: 'Dissent', name: '终止流程' }] }
  ]
  return [
    {
      actionname: 'UpdateControlStates',
      params: [
        { key: 'FTABMENUFIELD', value: JSON.stringify({ button: buttons }) },
        { key: 'FBILLNAME', value: '采购申请单' }
      ]
    },
    {
      actionname: 'invokeMobileClientJsMethod',
      params: [
        {
          actionName: 'loadBillHeaderListHtml',
          param: {
            kdid: 'MOB_XWFBillDetail',
            list: [{ id: 1, key: 'FBillNo', title: '单据编号', value: 'CGSQ202612300001' }, { title: '申请人', value: '严浪' }],
            otherList: [{ title: '备注', value: ' 测试备注 ' }]
          }
        },
        {
          actionName: 'loadBillDetaileList',
          param: {
            list: [{
              title: '明细',
              count: 2,
              table: {
                cols: [[
                  { colKey: 'FMaterialName', colCaption: '物料名称', colWidth: 120 },
                  { colKey: 'FQty', colCaption: '数量', colWidth: 80 }
                ]],
                rows: [
                  [{ '物料名称': '螺栓', '数量': '2' }],
                  [{ '物料名称': '螺母', '数量': '4' }]
                ]
              }
            }]
          }
        },
        {
          actionName: 'loadBillAttachmentList',
          param: {
            count: 2,
            imgList: [{ attid: '849002', name: '签收单.jpg', extdoc: 'JPG', url: '../xmobile/XMobileAttachmentHandler.ashx?method=goImageURL&attid=849002' }],
            fileList: [{ attid: '849003', name: '合同.pdf', extdoc: 'PDF', url: '../xmobile/XMobileAttachmentHandler.ashx?method=getfile&attid=849003' }]
          }
        },
        {
          actionName: 'loadBillFlowList',
          param: {
            procInstStatus: 'Running',
            procInstNumber: 'CGSQ202612300001_20261230100000',
            flowList: [
              {
                activityName: '提交', activityState: 1, actionResult: '已提交', opinion: '', flowDate: '2026-12-30', flowTime: '10:00:00',
                receivers: [{ name: '张颖', id: '101590', actionResult: '已提交', disPosition: '', completeTime: '2026-12-30 10:00:00' }]
              },
              {
                activityName: '负责人审核', activityState: 2, actionResult: '', opinion: '', flowDate: '', flowTime: '',
                receivers: [
                  { name: '严浪', id: '100077', actionResult: '', disPosition: '', completeTime: '' },
                  { name: '马家梅', id: '101604', actionResult: '审核通过', disPosition: '同意', completeTime: '2026-12-30 11:00:00' }
                ]
              }
            ]
          }
        }
      ]
    }
  ]
}

test('parseXmobileLoadData 解析单据头、明细、附件、审批轨迹与当前节点接收人', () => {
  const parsed = parseXmobileLoadData(JSON.stringify(buildLoadData()))
  assert.deepEqual(parsed.buttons.map(b => [b.key, b.text]), [['Consent', '审核通过'], ['Reject', '驳回重审']])
  assert.ok(parsed.buttonKeys.includes('FFeedback'))
  assert.ok(parsed.buttonKeys.includes('Dissent'))
  assert.deepEqual(parsed.header, [
    { label: '单据编号', value: 'CGSQ202612300001' },
    { label: '申请人', value: '严浪' },
    { label: '备注', value: '测试备注' }
  ])
  assert.deepEqual(parsed.entries.columns.map(c => [c.key, c.label]), [['FMaterialName', '物料名称'], ['FQty', '数量']])
  assert.equal(parsed.entries.rows.length, 2)
  assert.deepEqual(parsed.entries.rows[1], { FMaterialName: '螺母', FQty: '4' })
  assert.deepEqual(parsed.attachments.map(a => [a.attId, a.name, a.ext, a.kind]), [
    ['849002', '签收单.jpg', 'jpg', 'image'],
    ['849003', '合同.pdf', 'pdf', 'file']
  ])
  assert.equal(parsed.procInstStatus, 'Running')
  assert.equal(parsed.procInstNumber, 'CGSQ202612300001_20261230100000')
  assert.deepEqual(parsed.currentReceivers.map(r => [r.receiverId, r.name, r.state, r.actionResult]), [
    ['100077', '严浪', 'active', ''],
    ['101604', '马家梅', 'done', '审核通过']
  ])
  assert.ok(parsed.trace.some(t => t.node === '负责人审核' && t.approver === '马家梅' && t.opinion === '同意'))
})

test('parseButtons 识别重新提交为 resubmit 任务，且只读按钮树不产出 Consent/Reject', () => {
  const resubmit = parseButtons([{
    actionname: 'UpdateControlStates',
    params: [{ key: 'FTABMENUFIELD', value: JSON.stringify({ button: [{ key: 'Consent', name: '重新提交' }] }) }]
  }])
  assert.equal(resubmit.buttons.length, 1)
  assert.equal(resubmit.buttons[0].resubmit, true)
  assert.equal(resubmit.buttons[0].operationKey, 'Submit')

  const readonly = parseButtons([{
    actionname: 'UpdateControlStates',
    params: [{ key: 'FTABMENUFIELD', value: JSON.stringify({ button: [{ key: 'FFeedback', name: '反馈' }, { key: 'FMore', name: '更多' }] }) }]
  }])
  assert.deepEqual(readonly.buttons, [])
  assert.deepEqual(readonly.buttonKeys, ['FFeedback', 'FMore'])
})

test('parseEntries 兼容 data 行回退结构', () => {
  const entries = parseEntries({
    list: [{
      data: [[{ title: '物料', text: '螺栓' }, { title: '数量', text: '2' }]]
    }]
  })
  assert.deepEqual(entries.columns.map(c => c.label), ['物料', '数量'])
  assert.deepEqual(entries.rows, [{ 物料: '螺栓', 数量: '2' }])
})

test('loadXmobileDetail 只走 SignLogin/GetDynamicFormConfig/CallByUrl/LoadData，不调用 ButtonClick', async () => {
  const calls = []
  const responses = [
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => ['ASP.NET_SessionId=asp1; path=/'] }, text: async () => '<html></html>' }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => ['kdservice-sessionid=kd1; path=/'] }, text: async () => '{"LoginResultType":1,"Message":null}' }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => '{"pageId":"MOB_XWFBillDetail-1","serviceName":"service1400","loadUrl":"Service.aspx?servicename=MobileFormMetaDataService"}' }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => '{}' }),
    () => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify(buildLoadData()) })
  ]
  let idx = 0
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null })
    return responses[idx++]()
  }
  const cfg = {
    xmobileHttpTimeoutMs: 5000,
    k3: { serverUrl: 'http://k3.local/k3cloud', acctId: 'acct1', appId: 'app1', appSecret: 'sec1', username: '预设用户', lcId: 2052 }
  }
  const detail = await loadXmobileDetail({ cfg, assignId: 'a1', fetchImpl })
  assert.equal(calls.length, 5)
  assert.equal(calls[0].method, 'GET')
  assert.match(calls[0].url, /\/xmobile\/cloud\.html$/)
  assert.equal(calls[1].body.apiName, 'Login')
  assert.equal(calls[1].body.loginType, 'SignLogin')
  assert.equal(calls[1].body.pkId, 'a1')
  assert.equal(calls[1].body.custparam, 'fromDistribute@true;AssignId@a1;')
  assert.match(calls[1].headers.Cookie, /ASP\.NET_SessionId=asp1/)
  assert.equal(calls[2].body.methodname, 'GetDynamicFormConfig')
  assert.equal(calls[3].body.ApiName, 'CallByUrl')
  assert.equal(calls[4].body.methodname, 'LoadData')
  assert.equal(calls[4].body.pageID, 'MOB_XWFBillDetail-1')
  assert.equal(calls.some(c => String(c.body?.methodname || '').includes('ButtonClick')), false)
  assert.equal(detail.buttons.length, 2)
  assert.equal(detail.entries.rows.length, 2)
})
