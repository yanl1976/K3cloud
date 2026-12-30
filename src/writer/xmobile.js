import fs from 'node:fs/promises'
import { buildMobileSign } from './passport.js'

const PLACEHOLDER = '__FILL_AFTER_CAPTURE__'

// 经 2026-12-29 生产抓包确认：星空移动审批是「SignLogin 免登 → 详情页 GetDynamicFormConfig/LoadData →
// ButtonClick(Consent/Reject) 打开 MOB_XWFApproval 审批弹窗 → 弹窗 ButtonClick(Submit + FCOMMENT)」多步协议。
// 本文件只按真实抓包报文复现代理请求，不修改星空任何代码或工作流表，由星空引擎自行推进流程。
export async function loadProtocol(file) {
  if (!file) return null
  const protocol = JSON.parse(await fs.readFile(file, 'utf8'))
  if (protocol.confirmed !== true) return null
  const login = protocol.login || {}
  const detail = protocol.detail || {}
  const approval = protocol.approval || {}
  const required = [
    protocol.handlerPath,
    login.formId, login.entryRole, login.custparamTemplate,
    detail.formId, detail.serviceName,
    approval.submitButton, approval.commentKey, approval.successMarker
  ]
  if (required.some(v => !v || String(v).includes(PLACEHOLDER))) return null
  return protocol
}

function createCookieJar() {
  const jar = new Map()
  return {
    capture(res) {
      const list = res.headers.getSetCookie?.() || []
      for (const raw of list) {
        const first = String(raw).split(';')[0]
        const idx = first.indexOf('=')
        if (idx > 0) jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim())
      }
    },
    header() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    },
    size() { return jar.size }
  }
}

export class XMobileWriter {
  constructor({ cfg, protocol, fetchImpl = fetch }) {
    this.cfg = cfg
    this.protocol = protocol
    this.mode = cfg.writeMode
    this.fetchImpl = fetchImpl
  }

  handlerUrl() {
    const path = String(this.protocol?.handlerPath || '/xmobile/XMobileHandler.ashx').replace(/^\/+/, '')
    return `${String(this.cfg.k3.serverUrl || '').replace(/\/+$/, '')}/${path}`
  }

  custparam(assignId) {
    const tpl = this.protocol?.login?.custparamTemplate || 'fromDistribute@true;AssignId@{assignId};'
    return tpl.replace('{assignId}', String(assignId))
  }

  // 回写身份必须是该待办的审批人本人（实测：集成用户「预设用户」看不到别人的待办）
  // 测试期审批人覆盖：中转展示为测试人（如严浪），回写仍按原待办真实审批人姓名免登签名
  resolveLoginUser(item, record) {
    const override = item?.testOverride
    if (override?.actorName) {
      return { userName: String(override.actorName), receiverId: String(record.receiverId || override.approverId || ''), ambiguous: false }
    }
    const receiverIds = Array.isArray(item.receiverIds) ? item.receiverIds : []
    const rid = String(record.receiverId || (receiverIds.length === 1 ? receiverIds[0] : '') || '')
    const users = item.receiverUsers || {}
    if (rid && users[rid]) return { userName: String(users[rid]), receiverId: rid, ambiguous: false }
    const approvers = Array.isArray(item.pendingApprovers) ? item.pendingApprovers : []
    if (approvers.length === 1 && (!rid || receiverIds.length <= 1)) {
      return { userName: String(approvers[0]), receiverId: rid, ambiguous: false }
    }
    return { userName: '', receiverId: rid, ambiguous: true }
  }

  buildLoginBody(item, record, userName) {
    const { k3 } = this.cfg
    const login = this.protocol?.login || {}
    const { sign64 } = buildMobileSign({
      acctId: k3.acctId, username: userName, appId: k3.appId, appSecret: k3.appSecret,
      timestampSec: Math.floor(Date.now() / 1000)
    })
    return {
      apiName: 'Login',
      loginType: 'SignLogin',
      lcid: k3.lcId,
      entryRole: login.entryRole || 'oo',
      acctId: k3.acctId,
      appId: '',
      formId: login.formId || 'MOB_XWFBillDetail',
      formType: 'mobile',
      pkId: String(record.assignId),
      custparam: this.custparam(record.assignId),
      userName: '',
      sign: sign64,
      timestamp: '',
      isDebug: ''
    }
  }

  // 审批弹窗带有「下一步处理人」列表 FHANDLERENTITY（kdmobilelistview）时，
  // 2026-12-29 抓包确认：提交 pparams 首项必须给出选中行，否则星空返回
  // ShowErrMsg「待办任务提交失败：下一步处理人为空，请手工指定！」。
  // 2026-12-30 实测：审核通过（Consent）遇到「下一节点需手工指定处理人」的流程（如发货通知单集团流程）
  // 同样会带 FHANDLERENTITY 候选项，因此 Consent 与 Reject 均在弹窗含该列表时先选择并携带选择项。
  submitParams(record, { includeHandler } = {}) {
    const approval = this.protocol?.approval || {}
    const isReject = String(record.actionResult || '') === (this.protocol?.actions?.Reject || 'Reject')
    const withHandler = includeHandler === undefined ? isReject : Boolean(includeHandler)
    const handlerKey = approval.rejectHandlerKey || 'FHANDLERENTITY'
    const handler = withHandler ? {
      [handlerKey]: {
        fieldKey: 'Selected',
        row: approval.rejectHandlerRow ?? 0,
        selRows: approval.rejectHandlerSelRows ?? '0',
        isClientNewRow: false,
        clientNewRows: ''
      }
    } : {}
    const payload = [handler, {
      Key: approval.commentKey || 'FCOMMENT',
      Row: approval.commentRow ?? -1,
      Value: String(record.disposition || '')
    }]
    return JSON.stringify([approval.submitButton || 'Submit', approval.submitRow ?? -1, payload])
  }

  // dry_run 预览：给出完整多步报文，不向星空发起任何网络请求
  async buildRequest(item, record) {
    const { k3, xmobileHttpTimeoutMs } = this.cfg
    const { userName, ambiguous } = this.resolveLoginUser(item, record)
    const hasLoginParams = Boolean(k3.serverUrl && k3.acctId && userName && k3.appId && k3.appSecret)
    const handlerUrl = this.handlerUrl()
    const detail = this.protocol?.detail || { formId: 'MOB_XWFBillDetail', serviceName: 'service1400' }
    const assignId = String(record.assignId)
    const custparam = this.custparam(assignId)
    const pageId = `${detail.formId}-${Date.now()}`
    const loginBody = hasLoginParams ? this.buildLoginBody(item, record, userName) : {
      apiName: 'Login', loginType: 'SignLogin', entryRole: 'oo', acctId: k3.acctId,
      formId: detail.formId, pkId: assignId, custparam, sign: PLACEHOLDER
    }
    const steps = [
      { name: 'login', method: 'POST', url: handlerUrl, contentType: 'application/json', body: loginBody },
      {
        name: 'detailConfig', method: 'POST', url: handlerUrl, contentType: 'application/json',
        body: {
          ApiName: 'Call', servicename: 'MobileFormMetaDataService', methodname: 'GetDynamicFormConfig',
          pageID: detail.formId,
          pparams: [{ layoutID: '', formType: 'mobile', pageID: pageId, formID: detail.formId, pk: assignId, custparam }]
        }
      },
      {
        name: 'openApproval', method: 'POST', url: handlerUrl, contentType: 'application/json',
        body: {
          ApiName: 'Call', servicename: detail.serviceName || 'service1400', methodname: 'ButtonClick',
          pageID: pageId, pparams: JSON.stringify([record.actionResult, -1, []])
        }
      },
      {
        name: 'submitApproval', method: 'POST', url: handlerUrl, contentType: 'application/json',
        body: {
          ApiName: 'Call', servicename: detail.serviceName || 'service1400', methodname: 'ButtonClick',
          pageID: '<MOB_XWFApproval 弹窗 pageId，由 openApproval 响应 showDynamicForm 返回>',
          pparams: this.submitParams(record)
        }
      }
    ]
    return {
      loginParamsMissing: !hasLoginParams,
      loginUser: userName,
      loginUserAmbiguous: ambiguous,
      handlerUrl,
      method: 'POST',
      contentType: 'application/json',
      body: loginBody,
      steps,
      timeoutMs: xmobileHttpTimeoutMs
    }
  }

  async postJson(handlerUrl, body, cookieJar, timeoutMs) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*' }
    const cookie = cookieJar.header()
    if (cookie) headers.Cookie = cookie
    const resp = await this.fetchImpl(handlerUrl, {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
    })
    cookieJar.capture(resp)
    const text = await resp.text()
    if (!resp.ok) {
      throw new Error(`xmobile ${body.methodname || body.apiName || body.ApiName || 'request'} HTTP ${resp.status}：${compactErrorText(text)}`)
    }
    return text
  }

  parseJsonLoose(text) {
    try { return JSON.parse(text) } catch { return null }
  }

  extractShowErrMsg(text) {
    const arr = this.parseJsonLoose(text)
    const list = Array.isArray(arr) ? arr : (arr && typeof arr === 'object' ? [arr] : [])
    for (const item of list) {
      if (item?.actionname !== 'ShowErrMsg') continue
      const p = item.params?.[0] || {}
      const title = String(p.errorTitle || p.title || '').trim()
      const info = String(p.errorInfo || p.message || p.msg || '').trim()
      if (title || info) return [title, info].filter(Boolean).join('：')
    }
    return ''
  }

  findShowDynamicForm(text) {
    const arr = this.parseJsonLoose(text)
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item?.actionname === 'showDynamicForm' && item?.params?.[0]?.pageId) return item.params[0]
      }
    }
    const m = String(text || '').match(/"actionname"\s*:\s*"showDynamicForm"[\s\S]{0,2000}?"pageId"\s*:\s*"([^"]+)"/)
    if (!m) return null
    const svc = String(text).match(/"serviceName"\s*:\s*"([^"]+)"/)
    return { pageId: m[1], serviceName: svc ? svc[1] : '' }
  }

  async submitLive(item, record) {
    const { k3 } = this.cfg
    const protocol = this.protocol
    const { userName, ambiguous } = this.resolveLoginUser(item, record)
    if (ambiguous || !userName) throw new Error('无法确定审批人姓名，拒绝以错误身份回写星空')
    if (!k3.serverUrl || !k3.acctId || !k3.appId || !k3.appSecret) throw new Error('live 模式缺少星空免登环境变量')

    const timeoutMs = this.cfg.xmobileHttpTimeoutMs
    const handlerUrl = this.handlerUrl()
    const cookieJar = createCookieJar()
    const steps = []
    const marker = protocol.approval.successMarker
    const call = async (body) => {
      const name = body.methodname || body.apiName || body.ApiName || 'call'
      const text = await this.postJson(handlerUrl, body, cookieJar, timeoutMs)
      const trimmed = String(text || '').trim()
      if (trimmed && !['{', '[', '"'].includes(trimmed[0]) && !(marker && trimmed.includes(marker))) {
        throw new Error(`xmobile ${name} 返回非 JSON 响应：${compactErrorText(trimmed)}`)
      }
      const showErr = this.extractShowErrMsg(text)
      if (showErr) throw new Error(`xmobile ${name} 失败：${showErr}`)
      steps.push({ name, ok: true, length: text.length })
      return text
    }

    // 0) 先打开移动端壳页面，获取 ASP.NET 会话 Cookie（静态页不消耗 sign）
    try {
      const shell = await this.fetchImpl(`${String(k3.serverUrl).replace(/\/+$/, '')}/xmobile/cloud.html`, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs)
      })
      cookieJar.capture(shell)
      await shell.text().catch(() => '')
    } catch { /* 壳页面失败不阻断，SignLogin 会再次下发会话 Cookie */ }

    // 1) SignLogin（以审批人本人姓名签名）
    const loginText = await call(this.buildLoginBody(item, record, userName))
    const loginJson = this.parseJsonLoose(loginText) || {}
    if (Number(loginJson.LoginResultType) !== 1) {
      throw new Error(`xmobile 免登失败（LoginResultType=${loginJson.LoginResultType}）：${String(loginJson.Message || loginText).slice(0, 200)}`)
    }

    // 2) 详情页动态表单配置与页面激活
    const detail = protocol.detail
    const assignId = String(record.assignId)
    const provisionalPageId = `${detail.formId}-${Date.now()}`
    const configText = await call({
      ApiName: 'Call', servicename: 'MobileFormMetaDataService', methodname: 'GetDynamicFormConfig',
      pageID: detail.formId,
      pparams: [{ layoutID: '', formType: 'mobile', pageID: provisionalPageId, formID: detail.formId, pk: assignId, custparam: this.custparam(assignId) }]
    })
    const configJson = this.parseJsonLoose(configText)
    const detailConfig = configJson?.params?.[0] || configJson || {}
    const detailPageId = detailConfig.pageId || provisionalPageId
    const serviceName = detailConfig.serviceName || detail.serviceName
    if (detailConfig.loadUrl) await call({ ApiName: 'CallByUrl', url: detailConfig.loadUrl })
    await call({ ApiName: 'Call', servicename: serviceName, methodname: 'LoadData', pageID: detailPageId, pparams: [] })
    await call({ ApiName: 'Call', servicename: serviceName, methodname: 'OnMobilePageActive', pageID: detailPageId, pparams: '[0,[null],null]' })

    // 3) ButtonClick(Consent/Reject) 打开审批弹窗
    const openText = await call({
      ApiName: 'Call', servicename: serviceName, methodname: 'ButtonClick',
      pageID: detailPageId, pparams: JSON.stringify([record.actionResult, -1, []])
    })
    const dialog = this.findShowDynamicForm(openText)
    if (!dialog?.pageId) throw new Error(`xmobile 未能打开审批弹窗：${openText.slice(0, 300)}`)
    const dialogService = dialog.serviceName || serviceName
    if (dialog.loadUrl) await call({ ApiName: 'CallByUrl', url: dialog.loadUrl })
    const dialogLoadText = await call({ ApiName: 'Call', servicename: dialogService, methodname: 'LoadData', pageID: dialog.pageId, pparams: [] })
    await call({ ApiName: 'Call', servicename: dialogService, methodname: 'OnMobilePageActive', pageID: dialog.pageId, pparams: '[0,[null],null]' })
    await call({ ApiName: 'Call', servicename: dialogService, methodname: 'AfterMobileClientRequest', pageID: dialog.pageId, pparams: '["loaded",null,[]]' })

    // 审批弹窗包含「下一步处理人」列表时，先选中首行候选（与原生页面 SelectRows 行为一致）
    const handlerKey = protocol.approval.rejectHandlerKey || 'FHANDLERENTITY'
    const dialogHasHandler = String(dialogLoadText || '').includes(handlerKey)
    if (dialogHasHandler) {
      const row = protocol.approval.rejectHandlerRow ?? 0
      await call({
        ApiName: 'Call', servicename: dialogService, methodname: 'InvokeControlMethod',
        pageID: dialog.pageId, pparams: JSON.stringify({ key: handlerKey, methodname: 'SelectRows', args: [[row]] })
      })
    }

    // 4) 弹窗页 ButtonClick(Submit) 提交审批项与 FCOMMENT 意见
    const submitText = await call({
      ApiName: 'Call', servicename: dialogService, methodname: 'ButtonClick',
      pageID: dialog.pageId,
      pparams: this.submitParams(record, { includeHandler: dialogHasHandler })
    })
    if (marker && !submitText.includes(marker)) {
      const showErr = this.extractShowErrMsg(submitText)
      throw new Error(`xmobile 审批提交未返回成功标记：${showErr || compactErrorText(submitText)}`)
    }
    return {
      status: 'submitted',
      mode: this.mode,
      loginUser: userName,
      dialogPageId: dialog.pageId,
      response: submitText.slice(0, 1000),
      steps
    }
  }

  async submit(item, record) {
    // 演示/测试待办（demo=true）：只生成预览，不向星空发起任何网络请求
    if (this.mode !== 'live' || item?.demo === true) {
      const preview = await this.buildRequest(item, record)
      return { status: 'dry_run', mode: item?.demo === true ? 'demo' : this.mode, preview }
    }
    if (!this.protocol) {
      throw new Error('live 模式必须提供经抓包确认的协议模板（confirmed=true 且字段完整）')
    }
    return this.submitLive(item, record)
  }
}

// 将 HTML/纯文本错误页压缩为单行可读文本（去掉标签、多余空白，截断 300 字符）
function compactErrorText(text) {
  const raw = String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
  return raw.slice(0, 300) || '（空响应）'
}

export async function createWriter(cfg) {
  const protocol = await loadProtocol(cfg.xmobileProtocolFile)
  return new XMobileWriter({ cfg, protocol })
}
