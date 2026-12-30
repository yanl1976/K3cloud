// 云之家「配置数据中心」校验接口的白名单反向代理：
// 仅转发极少数星空 ServiceFacade 校验路径到内网 IIS，公网不暴露星空其它接口。
export const DEFAULT_PROXY_PATHS = [
  '/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.Account.AccountService.GetDataCenterList.common.kdsvc',
  '/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.DataCenterService.GetProductVersion.common.kdsvc',
  '/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.DataCenterService.GetProductEdition.common.kdsvc',
  '/K3cloud/Kingdee.BOS.WebApi.ServicesStub.AuthService.ValidateUser.common.kdsvc',
  '/K3cloud/Kingdee.K3.Mobile.WebApi.ServicesStub.Services.LightAppMsgService.InitLightAppConfig.common.kdsvc'
]

const HOP_BY_HOP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding',
  'accept-encoding', 'keep-alive', 'proxy-connection',
  'x-forwarded-for', 'x-real-ip'
])

const RESPONSE_SKIP = new Set([
  'content-length', 'transfer-encoding', 'connection', 'content-encoding',
  'x-frame-options'
])

export function normalizePath(p) {
  return String(p || '').toLowerCase().replace(/\/+$/, '')
}

export function matchValidationPath(reqPath, allowList = DEFAULT_PROXY_PATHS) {
  const target = normalizePath(reqPath)
  return allowList.some(item => normalizePath(item) === target)
}

export function buildProxyHeaders(headers, targetHost) {
  const out = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    out[key] = value
  }
  out.host = targetHost
  return out
}

export async function proxyValidationRequest({
  targetBase, reqPath, reqQuery = {}, method = 'GET', headers = {}, body, timeoutMs = 10000
}) {
  const base = String(targetBase).replace(/\/+$/, '')
  const basePath = new URL(base).pathname.replace(/\/+$/, '')
  const reqTail = String(reqPath).replace(/^\/k3cloud(?=\/|$)/i, '')
  const url = new URL(`${base}${/\/k3cloud$/i.test(basePath) ? '' : '/k3cloud'}${reqTail}`)
  for (const [key, value] of Object.entries(reqQuery || {})) {
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item))
    } else if (value !== undefined && value !== null) {
      url.searchParams.append(key, String(value))
    }
  }
  const upstream = await fetch(url, {
    method,
    headers: buildProxyHeaders(headers, url.host),
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  })
  const buf = Buffer.from(await upstream.arrayBuffer())
  const outHeaders = {}
  for (const [key, value] of upstream.headers.entries()) {
    const lower = key.toLowerCase()
    if (RESPONSE_SKIP.has(lower)) continue
    if (lower === 'set-cookie') {
      outHeaders['set-cookie'] = upstream.headers.getSetCookie?.() || [value]
      continue
    }
    outHeaders[key] = value
  }
  return { status: upstream.status, headers: outHeaders, body: buf }
}
