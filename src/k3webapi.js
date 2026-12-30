// 星空标准 WebAPI 客户端（替代原只读 SQL）：
// - AuthService.LoginByAppSecret 建立集成会话（Cookie 缓存，失效重登）
// - DynamicFormService.ExecuteBillQuery 查询业务对象（待办/已办/在办/附件元数据/用户映射）
// - DynamicFormService.AttachmentDownLoad 分块下载附件（4MB/块 base64）
// 仅做只读查询与附件下载，不写任何业务数据。

export class K3WebApiError extends Error {
  constructor(code, message, status = 502) {
    super(message)
    this.code = code
    this.status = status
  }
}

const LOGIN_PATH = 'Kingdee.BOS.WebApi.ServicesStub.AuthService.LoginByAppSecret.common.kdsvc'
const QUERY_PATH = 'Kingdee.BOS.WebApi.ServicesStub.DynamicFormService.ExecuteBillQuery.common.kdsvc'
const DOWNLOAD_PATH = 'Kingdee.BOS.WebApi.ServicesStub.DynamicFormService.AttachmentDownLoad.common.kdsvc'

function extractError(json, fallbackText) {
  if (json && typeof json === 'object') {
    const list = Array.isArray(json) ? json : [json]
    for (const item of list) {
      const nested = item?.Result?.ResponseStatus || item?.ResponseStatus
      if (nested) {
        const errs = Array.isArray(nested.Errors) ? nested.Errors.map(e => e?.Message).filter(Boolean) : []
        if (errs.length) return errs.join('；')
        if (nested.Message) return String(nested.Message)
      }
      if (item?.Message) return String(item.Message)
      if (item?.message) return String(item.message)
    }
  }
  return String(fallbackText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
}

export class K3WebApi {
  constructor({ serverUrl, acctId, username, appId, appSecret, lcId = 2052, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
    this.baseUrl = String(serverUrl || '').replace(/\/+$/, '')
    this.acctId = acctId || ''
    this.username = username || ''
    this.appId = appId || ''
    this.appSecret = appSecret || ''
    this.lcId = Number(lcId) || 2052
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.cookie = ''
  }

  async login(force = false) {
    if (this.cookie && !force) return this.cookie
    if (!this.baseUrl) throw new K3WebApiError('CONFIG_MISSING', '未配置 K3_SERVER_URL')
    const res = await this.fetchImpl(`${this.baseUrl}/${LOGIN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parameters: [this.acctId, this.username, this.appId, this.appSecret, this.lcId] }),
      signal: AbortSignal.timeout(this.timeoutMs)
    })
    const setCookies = res.headers?.getSetCookie?.() || []
    const cookie = setCookies.map(c => String(c).split(';')[0]).filter(Boolean).join('; ')
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* non-json */ }
    const resultType = Number(json?.LoginResultType)
    if (!json || resultType !== 1) {
      const message = json?.Message || extractError(json, text) || `登录失败（LoginResultType=${json?.LoginResultType}）`
      throw new K3WebApiError('LOGIN_FAILED', `星空 WebAPI 登录失败：${message}`)
    }
    this.cookie = cookie
    return cookie
  }

  async post(path, body) {
    await this.login()
    const send = async () => {
      const res = await this.fetchImpl(`${this.baseUrl}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.cookie ? { Cookie: this.cookie } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      const text = await res.text()
      return { status: res.status, text }
    }
    let out = await send()
    // 会话过期时星空返回 HTML 登录页或非 JSON；重新登录后重试一次
    const looksHtml = /^\s*</.test(out.text) || out.status === 401 || out.status === 403
    if (looksHtml) {
      await this.login(true)
      out = await send()
    }
    if (out.status >= 400) {
      throw new K3WebApiError('HTTP_ERROR', `星空 WebAPI 返回 HTTP ${out.status}`, 502)
    }
    return out.text
  }

  async executeBillQuery(formId, fieldKeys, { filter = '', orderBy = '', limit = 2000, startRow = 0 } = {}) {
    // 星空 ExecuteBillQuery 的 FieldKeys 必须是逗号分隔字符串；传 JSON 数组会报「当前查询串无法解析」
    const fieldKeyText = Array.isArray(fieldKeys) ? fieldKeys.join(',') : String(fieldKeys || '')
    const text = await this.post(QUERY_PATH, {
      data: {
        FormId: formId,
        FieldKeys: fieldKeyText,
        FilterString: filter,
        OrderString: orderBy,
        TopRowCount: 0,
        StartRow: Number(startRow) || 0,
        Limit: Number(limit) || 2000,
        SubSystemId: ''
      }
    })
    let json = null
    try { json = JSON.parse(text) } catch {
      throw new K3WebApiError('QUERY_INVALID_RESPONSE', `星空 WebAPI 查询 ${formId} 返回非 JSON 响应：${extractError(null, text)}`)
    }
    if (!Array.isArray(json)) {
      throw new K3WebApiError('QUERY_FAILED', `星空 WebAPI 查询 ${formId} 失败：${extractError(json, text)}`)
    }
    // 星空字段/表单错误时返回单行包装对象（[{Result:{ResponseStatus:{IsSuccess:false,...}}}] 或 [[{Result:...}]]）
    if (json.length === 1) {
      const first = json[0]
      const candidate = Array.isArray(first) && first.length === 1 ? first[0] : first
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) &&
        (candidate.Result || candidate.ResponseStatus || candidate.Message || candidate.message)) {
        throw new K3WebApiError('QUERY_FAILED', `星空 WebAPI 查询 ${formId} 失败：${extractError(candidate, text)}`)
      }
    }
    return json
  }

  async queryAll(formId, fieldKeys, { filter = '', orderBy = '', limit = 10000, pageSize = 2000 } = {}) {
    const max = Number(limit) || 10000
    const size = Math.max(1, Math.min(Number(pageSize) || 2000, 2000))
    const rows = []
    let startRow = 0
    while (rows.length < max) {
      const take = Math.min(size, max - rows.length)
      const page = await this.executeBillQuery(formId, fieldKeys, { filter, orderBy, limit: take, startRow })
      if (!page.length) break
      rows.push(...page)
      if (page.length < take) break
      startRow += page.length
    }
    return rows
  }

  async attachmentDownload(fileId, { maxChunks = 200 } = {}) {
    const id = String(fileId || '').trim()
    if (!id) throw new K3WebApiError('BAD_REQUEST', '缺少附件文件编码')
    const chunks = []
    let startIndex = 0
    let fileName = ''
    let fileSize = 0
    for (let i = 0; i < maxChunks; i++) {
      const text = await this.post(DOWNLOAD_PATH, { data: { FileId: id, StartIndex: startIndex } })
      let json = null
      try { json = JSON.parse(text) } catch {
        throw new K3WebApiError('DOWNLOAD_INVALID_RESPONSE', `附件下载返回非 JSON 响应：${extractError(null, text)}`)
      }
      const payload = json?.Result || json
      const status = payload?.ResponseStatus || json?.ResponseStatus || {}
      if (status.IsSuccess === false) {
        throw new K3WebApiError('DOWNLOAD_FAILED', `附件下载失败：${payload?.Message || status.Message || '未知错误'}`)
      }
      if (payload?.FileName) fileName = String(payload.FileName)
      if (payload?.FileSize) fileSize = Number(payload.FileSize)
      if (payload?.FilePart) chunks.push(Buffer.from(String(payload.FilePart), 'base64'))
      if (payload?.IsLast) return { buffer: Buffer.concat(chunks), fileName, fileSize }
      const next = Number(payload?.StartIndex || 0)
      if (!Number.isFinite(next) || next <= startIndex) {
        throw new K3WebApiError('DOWNLOAD_FAILED', '附件分块下载未返回有效的下一块偏移')
      }
      startIndex = next
    }
    throw new K3WebApiError('DOWNLOAD_FAILED', '附件分块数量超过上限，已中止')
  }
}

export function createK3WebApi(cfg) {
  const k3 = cfg?.k3 || cfg || {}
  return new K3WebApi({
    serverUrl: k3.serverUrl,
    acctId: k3.acctId,
    username: k3.username,
    appId: k3.appId,
    appSecret: k3.appSecret,
    lcId: k3.lcId,
    timeoutMs: cfg?.k3WebApiTimeoutMs || cfg?.xmobileHttpTimeoutMs || 30000
  })
}
