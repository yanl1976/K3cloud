import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadProtocol, XMobileWriter } from '../src/writer/xmobile.js'

const PROTOCOL_FILE = path.resolve(fileURLToPath(new URL('../config/xmobile-protocol.json', import.meta.url)))

const item = {
  assignId: '6b33bb45670195',
  receiverIds: ['100077'],
  receiverUsers: { '100077': '严浪' },
  pendingApprovers: ['严浪']
}

const cfg = {
  writeMode: 'live',
  xmobileHttpTimeoutMs: 5000,
  k3: {
    serverUrl: 'http://198.168.6.14/k3cloud',
    acctId: '659390e630308e',
    appId: '376215_R00u0yEp1oGV59TuxfwtVaWrygx+6pOH',
    appSecret: 'test-secret-value',
    username: '预设用户',
    lcId: 2052
  }
}

function jsonResponse(text, { status = 200, cookies = [] } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => cookies },
    async text() { return text }
  }
}

test('真实抓包协议文件可加载（confirmed=true 且字段完整）', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  assert.ok(protocol)
  assert.equal(protocol.confirmed, true)
  assert.equal(protocol.approval.commentKey, 'FCOMMENT')
  assert.equal(protocol.approval.submitButton, 'Submit')
})

test('dry_run 预览按审批人姓名生成多步报文且不发起网络请求', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const writer = new XMobileWriter({ cfg: { ...cfg, writeMode: 'dry_run' }, protocol })
  const result = await writer.submit(item, {
    assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Consent', disposition: '同意'
  })
  assert.equal(result.status, 'dry_run')
  const preview = result.preview
  assert.equal(preview.loginUser, '严浪')
  assert.equal(preview.loginParamsMissing, false)
  assert.equal(preview.handlerUrl, 'http://198.168.6.14/k3cloud/xmobile/XMobileHandler.ashx')
  const names = preview.steps.map(s => s.name)
  assert.deepEqual(names, ['login', 'detailConfig', 'openApproval', 'submitApproval'])
  const submitStep = preview.steps[3]
  assert.equal(submitStep.body.methodname, 'ButtonClick')
  const pparams = JSON.parse(submitStep.body.pparams)
  assert.equal(pparams[0], 'Submit')
  assert.deepEqual(pparams[2], [{}, { Key: 'FCOMMENT', Row: -1, Value: '同意' }])
})

test('live 多步协议：SignLogin → 详情页 → Consent 弹窗 → Submit(意见)', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const calls = []
  const responses = [
    () => jsonResponse('<html></html>', { cookies: ['ASP.NET_SessionId=asp1; path=/'] }),
    () => jsonResponse('{"LoginResultType":1,"Message":null}', { cookies: ['kdservice-sessionid=kd1; path=/'] }),
    () => jsonResponse('{"pageId":"MOB_XWFBillDetail-123","serviceName":"service1400","version":"1","loadUrl":"Service.aspx?servicename=MobileFormMetaDataService&methodname=GetFormMetaData"}'),
    () => jsonResponse('{}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"showDynamicForm","params":[{"pageId":"dlg-1","serviceName":"service1400","loadUrl":"Service.aspx?servicename=MobileFormMetaDataService&methodname=GetFormMetaData&pageid=MOB_XWFApproval"}]}]'),
    () => jsonResponse('{}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"invokeMobileClientJsMethod","params":[{"param":{"imgurl":"wf_submitsuccess.png","title":"处理完成"}}]}]')
  ]
  const fetchImpl = async (url, opts = {}) => {
    const idx = calls.length
    calls.push({
      url,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null
    })
    return responses[idx]()
  }
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl })
  const result = await writer.submit(item, {
    assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Consent', disposition: '同意'
  })
  assert.equal(result.status, 'submitted')
  assert.equal(result.loginUser, '严浪')
  assert.equal(calls.length, 12)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[1].body.apiName, 'Login')
  assert.equal(calls[1].body.loginType, 'SignLogin')
  assert.match(calls[1].headers.Cookie, /ASP\.NET_SessionId=asp1/)
  assert.equal(calls[1].body.pkId, '6b33bb45670195')
  assert.equal(calls[1].body.custparam, 'fromDistribute@true;AssignId@6b33bb45670195;')
  assert.equal(calls[2].body.methodname, 'GetDynamicFormConfig')
  assert.equal(calls[6].body.methodname, 'ButtonClick')
  assert.equal(calls[6].body.pageID, 'MOB_XWFBillDetail-123')
  assert.equal(calls[6].body.pparams, '["Consent",-1,[]]')
  assert.equal(calls[11].body.pageID, 'dlg-1')
  assert.equal(calls[11].body.pparams, '["Submit",-1,[{},{"Key":"FCOMMENT","Row":-1,"Value":"同意"}]]')
  assert.match(calls[11].headers.Cookie, /kdservice-sessionid=kd1/)
})

test('驳回（Reject）提交 pparams 带下一步处理人选择项（抓包确认的必要字段）', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const writer = new XMobileWriter({ cfg, protocol })
  const pparams = JSON.parse(writer.submitParams({
    assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Reject', disposition: '退回重填'
  }))
  assert.equal(pparams[0], 'Submit')
  assert.deepEqual(pparams[2][0], {
    FHANDLERENTITY: { fieldKey: 'Selected', row: 0, selRows: '0', isClientNewRow: false, clientNewRows: '' }
  })
  assert.deepEqual(pparams[2][1], { Key: 'FCOMMENT', Row: -1, Value: '退回重填' })
})

test('live 驳回流程：弹窗含处理人列表时先 SelectRows 再提交带选择项', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const calls = []
  const responses = [
    () => jsonResponse('<html></html>', { cookies: ['ASP.NET_SessionId=asp1; path=/'] }),
    () => jsonResponse('{"LoginResultType":1,"Message":null}'),
    () => jsonResponse('{"pageId":"MOB_XWFBillDetail-123","serviceName":"service1400","loadUrl":"Service.aspx?a=1"}'),
    () => jsonResponse('{}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"showDynamicForm","params":[{"pageId":"dlg-1","serviceName":"service1400","loadUrl":"Service.aspx?b=1"}]}]'),
    () => jsonResponse('{}'),
    () => jsonResponse('{"controls":[{"key":"FHANDLERENTITY","rows":[{"FNAME":"严浪"}]}]}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"invokeMobileClientJsMethod","params":[{"param":{"imgurl":"wf_submitsuccess.png","title":"处理完成"}}]}]')
  ]
  const fetchImpl = async (url, opts = {}) => {
    const idx = calls.length
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
    return responses[idx]()
  }
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl })
  const result = await writer.submit(item, {
    assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Reject', disposition: '退回重填'
  })
  assert.equal(result.status, 'submitted')
  assert.equal(calls.length, 13)
  assert.equal(calls[11].body.methodname, 'InvokeControlMethod')
  assert.equal(calls[11].body.pageID, 'dlg-1')
  assert.equal(calls[11].body.pparams, '{"key":"FHANDLERENTITY","methodname":"SelectRows","args":[[0]]}')
  assert.equal(calls[12].body.methodname, 'ButtonClick')
  assert.equal(calls[12].body.pparams, '["Submit",-1,[{"FHANDLERENTITY":{"fieldKey":"Selected","row":0,"selRows":"0","isClientNewRow":false,"clientNewRows":""}},{"Key":"FCOMMENT","Row":-1,"Value":"退回重填"}]]')
})

test('星空返回 ShowErrMsg 时抛出可读业务错误（而非未返回成功标记原文）', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const responses = [
    () => jsonResponse('<html></html>'),
    () => jsonResponse('{"LoginResultType":1,"Message":null}'),
    () => jsonResponse('{"pageId":"MOB_XWFBillDetail-123","serviceName":"service1400","loadUrl":"Service.aspx?a=1"}'),
    () => jsonResponse('{}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"showDynamicForm","params":[{"pageId":"dlg-1","serviceName":"service1400"}]}]'),
    () => jsonResponse('{}'),
    () => jsonResponse('[{"actionname":"ShowErrMsg","params":[{"errorTitle":"待办任务提交失败","errorInfo":"下一步处理人为空，请手工指定！"}]}]')
  ]
  let idx = 0
  const fetchImpl = async () => responses[idx++]()
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl })
  await assert.rejects(
    writer.submit(item, { assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Reject', disposition: '' }),
    /待办任务提交失败：下一步处理人为空，请手工指定！/
  )
})

test('星空返回非 JSON 错误页时抛出可读错误（不抛 Unexpected token）', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const fetchImpl = async () => jsonResponse('<html><body>Service temporarily unavailable</body></html>')
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl })
  await assert.rejects(
    writer.submit(item, { assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Consent', disposition: '' }),
    (err) => /返回非 JSON 响应：Service temporarily unavailable/.test(err.message) && !/Unexpected token/.test(err.message)
  )
})

test('多接收人无法确定审批人时拒绝 live 回写', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl: async () => { throw new Error('should not fetch') } })
  await assert.rejects(
    writer.submit(
      { assignId: 'a1', receiverIds: ['1', '2'], receiverUsers: { 1: '严浪', 2: '张东' }, pendingApprovers: ['严浪', '张东'] },
      { assignId: 'a1', receiverId: '', actionResult: 'Consent', disposition: '' }
    ),
    /无法确定审批人姓名/
  )
})

test('演示待办（demo=true）在 live 模式下也只生成预览，不向星空发起网络请求', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  let called = false
  const writer = new XMobileWriter({
    cfg,
    protocol,
    fetchImpl: async () => { called = true; throw new Error('should not fetch') }
  })
  const demoItem = {
    assignId: 'demo_orsign_001', demo: true, receiverIds: ['demo_u1', 'demo_u2'],
    receiverUsers: { demo_u1: '演示审批人甲', demo_u2: '演示审批人乙' }, pendingApprovers: ['演示审批人甲', '演示审批人乙']
  }
  const result = await writer.submit(demoItem, {
    assignId: 'demo_orsign_001', receiverId: 'demo_u2', actionResult: 'Consent', disposition: '演示通过'
  })
  assert.equal(result.status, 'dry_run')
  assert.equal(result.mode, 'demo')
  assert.equal(result.preview.loginUser, '演示审批人乙')
  assert.equal(called, false)
})

test('live Consent 流程：弹窗含下一步处理人列表时也先 SelectRows 再提交带选择项', async () => {
  const protocol = await loadProtocol(PROTOCOL_FILE)
  const calls = []
  const responses = [
    () => jsonResponse('<html></html>', { cookies: ['ASP.NET_SessionId=asp1; path=/'] }),
    () => jsonResponse('{"LoginResultType":1,"Message":null}'),
    () => jsonResponse('{"pageId":"MOB_XWFBillDetail-123","serviceName":"service1400","loadUrl":"Service.aspx?a=1"}'),
    () => jsonResponse('{}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"showDynamicForm","params":[{"pageId":"dlg-1","serviceName":"service1400","loadUrl":"Service.aspx?b=1"}]}]'),
    () => jsonResponse('{}'),
    () => jsonResponse('{"controls":[{"key":"FHANDLERENTITY","rows":[{"FNAME":"李小宝"}]}]}'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[]'),
    () => jsonResponse('[{"actionname":"invokeMobileClientJsMethod","params":[{"param":{"imgurl":"wf_submitsuccess.png","title":"处理完成"}}]}]')
  ]
  const fetchImpl = async (url, opts = {}) => {
    const idx = calls.length
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
    return responses[idx]()
  }
  const writer = new XMobileWriter({ cfg, protocol, fetchImpl })
  const result = await writer.submit(item, {
    assignId: '6b33bb45670195', receiverId: '100077', actionResult: 'Consent', disposition: ''
  })
  assert.equal(result.status, 'submitted')
  assert.equal(calls.length, 13)
  assert.equal(calls[11].body.methodname, 'InvokeControlMethod')
  assert.equal(calls[11].body.pparams, '{"key":"FHANDLERENTITY","methodname":"SelectRows","args":[[0]]}')
  assert.equal(calls[12].body.methodname, 'ButtonClick')
  assert.equal(calls[12].body.pparams, '["Submit",-1,[{"FHANDLERENTITY":{"fieldKey":"Selected","row":0,"selRows":"0","isClientNewRow":false,"clientNewRows":""}},{"Key":"FCOMMENT","Row":-1,"Value":""}]]')
})
