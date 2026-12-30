import crypto from 'node:crypto'

// 星空第三方系统登录授权签名（后台测试链接与 xmobile/cloud.html 签名算法一致）：
// dbId、username、appId、appSecret、timestamp(秒) 按 Ordinal 排序拼接 → SHA-256 小写十六进制
// 差异仅在载荷：后台 ud 用 SimplePassportLoginArg JSON + GBK Base64；xmobile sign 用 UTF-8 Base64 JSON
export function buildPassportSign({ dbId, username, appId, appSecret, timestampSec }) {
  if (!dbId || !username || !appId || !appSecret || timestampSec === undefined || timestampSec === null) {
    throw new Error('免登签名缺少 dbId/username/appId/appSecret/timestampSec')
  }
  const args = [String(dbId), String(username), String(appId), String(appSecret), String(timestampSec)]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return crypto.createHash('sha256').update(args.join('')).digest('hex')
}

// 兼容旧命名：PC/H5 后台测试链接签名
export function buildH5Sign({ dbId, userName, appId, appSecret, timestampSec }) {
  return buildPassportSign({ dbId, username: userName, appId, appSecret, timestampSec })
}

export function buildH5LoginUrl({ serverUrl, ud }) {
  if (!serverUrl || !ud) throw new Error('构造 H5 免登 URL 缺少 serverUrl 或 ud')
  return `${serverUrl.replace(/\/+$/, '')}/html5/index.aspx?ud=${encodeURIComponent(ud)}`
}

// 金蝶移动平台第三方集成方案 V2.0（3.7.1 节）：SHA-256 签名 + UTF-8 Base64 JSON
export function buildMobileSign({ acctId, username, appId, appSecret, timestampSec = Math.floor(Date.now() / 1000) }) {
  if (!acctId || !username || !appId || !appSecret) {
    throw new Error('移动免登签名缺少 acctId/username/appId/appSecret')
  }
  const sign = buildPassportSign({ dbId: acctId, username, appId, appSecret, timestampSec })
  const payload = {
    appId: String(appId),
    username: encodeURIComponent(String(username)),
    sign,
    timestamp: String(timestampSec)
  }
  const sign64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return { sign, sign64, timestampSec: String(timestampSec) }
}

export function buildMobileLoginUrl({ serverUrl, acctId, lcId = 2052, formId, formType = 'mobile', pkId, sign64 }) {
  if (!serverUrl || !acctId || !formId || !sign64) {
    throw new Error('构造免登 URL 缺少必要参数')
  }
  const url = new URL(`${serverUrl.replace(/\/+$/, '')}/xmobile/cloud.html`)
  url.searchParams.set('entryrole', 'oo')
  url.searchParams.set('acctid', acctId)
  url.searchParams.set('lcid', String(lcId))
  url.searchParams.set('sign', sign64)
  url.searchParams.set('formid', formId)
  url.searchParams.set('formtype', formType)
  if (pkId !== undefined && pkId !== null && pkId !== '') {
    url.searchParams.set('pkid', String(pkId))
  }
  return url.toString()
}
