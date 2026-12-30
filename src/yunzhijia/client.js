// 云之家开放平台客户端（仅借鉴鉴权口径，不依赖历史项目）
// token: POST {API_BASE}/gateway/oauth2/token/getAccessToken
//   {appId, secret, eid, timestamp(ms), scope}
// 时钟校准：errorCode=11003018（timestamp已失效）时按响应头 Date 校准后重试一次

export function yunzhijiaConfig(env = process.env) {
  return {
    apiBase: String(env.YUNZHIJIA_API_BASE || 'https://www.yunzhijia.com').replace(/\/+$/, ''),
    appId: String(env.YUNZHIJIA_APP_ID || ''),
    appSecret: String(env.YUNZHIJIA_APP_SECRET || ''),
    eid: String(env.YUNZHIJIA_EID || env.YUNZHIJIA_ECP_ID || ''),
    messagePath: String(env.YUNZHIJIA_MESSAGE_PATH || ''),
    messageScope: String(env.YUNZHIJIA_MESSAGE_SCOPE || 'team'),
    contactToken: String(env.YUNZHIJIA_CONTACT_TOKEN || ''),
    contactScope: String(env.YUNZHIJIA_CONTACT_SCOPE || 'contact'),
    timeoutMs: Number(env.YUNZHIJIA_HTTP_TIMEOUT_MS || 15000)
  }
}

export class YunzhijiaClient {
  constructor(options = {}) {
    this.apiBase = String(options.apiBase || 'https://www.yunzhijia.com').replace(/\/+$/, '')
    this.appId = String(options.appId || '')
    this.appSecret = String(options.appSecret || '')
    this.eid = String(options.eid || '')
    this.messagePath = String(options.messagePath || '')
    this.messageScope = String(options.messageScope || 'team')
    this.contactToken = String(options.contactToken || '')
    this.contactScope = String(options.contactScope || 'contact')
    this.timeoutMs = Number(options.timeoutMs || 15000)
    this.fetchImpl = options.fetchImpl || fetch
    this.now = options.now || (() => Date.now())
    this.clockOffset = 0
    this.tokenCache = new Map()
  }

  isConfigured() {
    return Boolean(this.apiBase && this.appId && this.appSecret && this.eid)
  }

  yzjNow() {
    return this.now() + this.clockOffset
  }

  syncClockFromHeaders(headers) {
    const date = headers?.get?.('date') || headers?.date || headers?.Date
    if (!date) return 0
    const serverMs = Date.parse(date)
    if (!Number.isFinite(serverMs)) return 0
    this.clockOffset = serverMs - this.now()
    return this.clockOffset
  }

  async getToken(scope = this.messageScope) {
    if (!this.isConfigured()) throw new Error('云之家开放平台凭据不完整（appId/appSecret/eid）')
    const cached = this.tokenCache.get(scope)
    if (cached && cached.expireAt > this.yzjNow() + 60000) return cached.token

    const requestToken = async () => {
      const res = await this.fetchImpl(`${this.apiBase}/gateway/oauth2/token/getAccessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.appId,
          secret: this.appSecret,
          eid: this.eid,
          timestamp: this.yzjNow(),
          scope
        }),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      const text = await res.text()
      let data
      try { data = JSON.parse(text) } catch { data = { raw: text.slice(0, 300) } }
      return { res, data }
    }

    let out = await requestToken()
    const errCode = out.data?.errorCode
    const isTsError = errCode === 11003018 || /timestamp/i.test(String(out.data?.error || ''))
    if (isTsError) {
      const offset = this.syncClockFromHeaders(out.res.headers)
      out = await requestToken()
      if (offset) console.warn(`[yunzhijia] 时钟偏差已按响应头校准 ${offset}ms`)
    }

    const token = out.data?.data?.accessToken || out.data?.accessToken
    if (!token) {
      throw new Error(`未取到云之家 accessToken: ${JSON.stringify(out.data).slice(0, 300)}`)
    }
    const expireIn = Number(out.data?.data?.expireIn || out.data?.expireIn || 7200)
    this.tokenCache.set(scope, { token, expireAt: this.yzjNow() + expireIn * 1000 })
    return token
  }

  // 通讯录人员查询（需云之家应用具备通讯录权限：优先用 YUNZHIJIA_CONTACT_TOKEN，否则按 contact scope 取 token）
  async getContactToken() {
    if (this.contactToken) return this.contactToken
    return this.getToken(this.contactScope)
  }

  async postContact(pathName, body) {
    const token = await this.getContactToken()
    const url = `${this.apiBase}${pathName.startsWith('/') ? pathName : `/${pathName}`}`
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(this.timeoutMs)
    })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = { raw: text.slice(0, 300) } }
    const code = data?.errorCode ?? data?.errcode
    if (!res.ok || (code !== undefined && Number(code) !== 0)) {
      throw new Error(`云之家通讯录接口失败(${code ?? res.status}): ${JSON.stringify(data).slice(0, 300)}`)
    }
    return data?.data ?? data
  }

  async searchUser(keyword) {
    const data = await this.postContact('/gateway/openorg/contacts/searchUser', { keyword: String(keyword || '') })
    if (Array.isArray(data)) return data
    if (Array.isArray(data?.users)) return data.users
    if (Array.isArray(data?.list)) return data.list
    if (Array.isArray(data?.persons)) return data.persons
    return []
  }

  async getPersonInfos(openIds = []) {
    const data = await this.postContact('/gateway/openimport/contacts/getPersonInfos', { openIds })
    if (Array.isArray(data)) return data
    if (Array.isArray(data?.persons)) return data.persons
    if (Array.isArray(data?.list)) return data.list
    return []
  }

  async sendMessage(payload) {
    if (!this.messagePath) {
      throw new Error('云之家消息发送 API 路径未确认，请设置 YUNZHIJIA_MESSAGE_PATH 后再切 live')
    }
    const token = await this.getToken()
    const url = `${this.apiBase}${this.messagePath.startsWith('/') ? this.messagePath : `/${this.messagePath}`}?accessToken=${encodeURIComponent(token)}`
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs)
    })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = { raw: text.slice(0, 300) } }
    const code = data?.errorCode ?? data?.errcode
    if (!res.ok || (code !== undefined && Number(code) !== 0)) {
      throw new Error(`云之家消息发送失败(${code ?? res.status}): ${JSON.stringify(data).slice(0, 300)}`)
    }
    return { ok: true, data }
  }
}
