import path from 'node:path'
import dotenv from 'dotenv'
import { DEFAULT_PROXY_PATHS } from './validation-proxy.js'

export const ROOT_DIR = path.resolve(import.meta.dirname, '..')

// 中间件专属配置优先于既有 .env；.env 只读兜底（不得修改其中第 71-72 行访问边界）
dotenv.config({ path: path.join(ROOT_DIR, '.env.middleware') })
dotenv.config({ path: path.join(ROOT_DIR, '.env') })

// .env 第 71-72 行划定的边界主机，未授权禁止任何形式的连接
export const BLOCKED_DB_HOSTS = new Set(['198.168.6.15', '198.168.6.14', '198.168.6.23'])
// 用户已明确授权：198.168.6.15 为正式库，仅用于只读查询（src 下无写库语句）
export const AUTHORIZED_DB_HOSTS = new Set(['198.168.6.15'])

export function assertAllowedDbHost(server) {
  const host = String(server || '').trim()
  if (!host) throw new Error('缺少 DB_SERVER 环境变量')
  if (BLOCKED_DB_HOSTS.has(host) && !AUTHORIZED_DB_HOSTS.has(host)) {
    throw new Error(`DB_SERVER=${host} 属 .env 第71-72行访问边界主机，未授权禁止访问`)
  }
  return host
}

// 用户已明确授权：198.168.6.14/k3cloud 仅用于审批免登会话与原生移动审批代发（内网 IIS 为 80 端口）
export const AUTHORIZED_K3_SERVER_URL = 'http://198.168.6.14/k3cloud'

export function assertAllowedUrl(rawUrl, label) {
  if (!rawUrl) return ''
  const normalized = String(rawUrl).trim().replace(/\/+$/, '')
  const host = new URL(normalized).hostname
  const authorized = label === 'K3_SERVER_URL' && normalized.toLowerCase() === AUTHORIZED_K3_SERVER_URL
  if (BLOCKED_DB_HOSTS.has(host) && !authorized) {
    throw new Error(`${label} 主机 ${host} 属 .env 第71-72行访问边界主机，未授权禁止访问`)
  }
  return host
}

export function dbConfig() {
  const server = assertAllowedDbHost(process.env.DB_SERVER)
  const port = Number(process.env.DB_PORT || 1433)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('DB_PORT 不合法')
  }
  return {
    server,
    port,
    database: process.env.DB_DATABASE || '',
    user: process.env.DB_USER || '',
    password: process.env.DB_PASSWORD || '',
    encrypt: String(process.env.DB_ENCRYPT || 'false').toLowerCase() === 'true',
    options: { trustServerCertificate: true, enableArithAbort: true },
    connectionTimeout: 15000,
    requestTimeout: 30000,
    pool: { min: 0, max: 4, idleTimeoutMillis: 30000 }
  }
}

export function loadConfig() {
  const tokenSecret = process.env.TOKEN_SECRET || ''
  if (tokenSecret.length < 32) {
    throw new Error('TOKEN_SECRET 未配置或长度不足 32 字符')
  }
  const writeMode = process.env.APPROVAL_WRITE_MODE || 'dry_run'
  if (writeMode !== 'dry_run' && writeMode !== 'live') {
    throw new Error('APPROVAL_WRITE_MODE 仅支持 dry_run 或 live')
  }
  const internalApiKey = process.env.INTERNAL_API_KEY || ''
  if (internalApiKey.length < 16) {
    throw new Error('INTERNAL_API_KEY 未配置或长度不足 16 字符')
  }
  const k3ServerUrl = (process.env.K3_SERVER_URL || '').trim().replace(/\/+$/, '')
  assertAllowedUrl(k3ServerUrl, 'K3_SERVER_URL')
  // 用户已明确授权：198.168.6.14 仅用于云之家校验接口白名单代理与 K3_SERVER_URL 审批免登/代发；
  // DB_SERVER 仍受边界硬拦截，K3_SERVER_URL 仅放行上方精确地址。
  const k3InternalServerUrl = (process.env.K3_INTERNAL_SERVER_URL || '').replace(/\/+$/, '')
  if (k3InternalServerUrl && !/^https?:\/\//i.test(k3InternalServerUrl)) {
    throw new Error('K3_INTERNAL_SERVER_URL 必须为 HTTP/HTTPS 地址')
  }
  const extraProxyPaths = (process.env.K3_VALIDATION_PROXY_PATHS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const dataDir = path.resolve(ROOT_DIR, process.env.DATA_DIR || './data')

  return {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 3100),
    tokenSecret,
    internalApiKey,
    tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS || 300),
    messageTokenTtlSeconds: Number(process.env.MESSAGE_TOKEN_TTL_SECONDS || 86400),
    tokenMaxUses: Number(process.env.TOKEN_MAX_USES || 1),
    dataDir,
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    k3PublicPathPrefix: (process.env.K3_PUBLIC_PATH_PREFIX || '/K3Cloud').replace(/\/+$/, ''),
    k3InternalServerUrl,
    validationProxyPaths: [...DEFAULT_PROXY_PATHS, ...extraProxyPaths],
    validationProxyTimeoutMs: Number(process.env.K3_VALIDATION_PROXY_TIMEOUT_MS || 10000),
    validationProxyMaxBodyBytes: Number(process.env.VALIDATION_PROXY_MAX_BODY_BYTES || 65536),
    validationProxyRateLimit: Number(process.env.VALIDATION_PROXY_RATE_LIMIT || 60),
    // 内部管理接口允许的来源白名单（逗号分隔 IP/CIDR）；留空表示仅允许回环与私网地址
    internalAllowedCidrs: String(process.env.INTERNAL_ALLOWED_CIDRS || '')
      .split(',').map(s => s.trim()).filter(Boolean),
    k3: {
      serverUrl: k3ServerUrl,
      acctId: process.env.K3_ACCT_ID || '',
      appId: process.env.K3_APP_ID || '',
      appSecret: process.env.K3_APP_SECRET || '',
      username: process.env.K3_USERNAME || '',
      lcId: Number(process.env.K3_LCID || 2052)
    },
    writeMode,
    xmobileProtocolFile: process.env.XMOBILE_PROTOCOL_FILE
      ? path.resolve(ROOT_DIR, process.env.XMOBILE_PROTOCOL_FILE)
      : '',
    xmobileHttpTimeoutMs: Number(process.env.XMOBILE_HTTP_TIMEOUT_MS || 15000),
    xmobileCacheTtlMs: Number(process.env.XMOBILE_CACHE_TTL_MS || 15000),
    k3WebApiPageSize: Number(process.env.K3_WEBAPI_PAGE_SIZE || 2000),
    k3WebApiTimeoutMs: Number(process.env.K3_WEBAPI_TIMEOUT_MS || 30000),
    // 云之家 openid → 星空用户 本地映射（运行时学习 + 可选一次性导出），data/ 默认被 gitignore
    identityMapFile: process.env.IDENTITY_MAP_FILE
      ? path.resolve(ROOT_DIR, process.env.IDENTITY_MAP_FILE)
      : path.join(dataDir, 'identity-map.json'),
    userMapFile: process.env.YUNZHIJIA_USER_MAP_FILE
      ? path.resolve(ROOT_DIR, process.env.YUNZHIJIA_USER_MAP_FILE)
      : path.join(dataDir, 'yunzhijia-user-map.json'),
    syncIntervalMs: Number(process.env.SYNC_INTERVAL_MS || 60000),
    syncLimit: Number(process.env.SYNC_LIMIT || 2000),
    // 测试期审批人覆盖（仅测试库使用，默认关闭）：填写 ID/姓名后，指定范围内的在审待办在中转展示为测试审批人
    testApproverOverride: (() => {
      const id = String(process.env.TEST_APPROVER_ID || '').trim()
      const name = String(process.env.TEST_APPROVER_NAME || '').trim()
      if (!id && !name) return null
      if (!id || !name) throw new Error('TEST_APPROVER_ID 与 TEST_APPROVER_NAME 必须同时配置')
      return {
        id,
        name,
        since: String(process.env.TEST_APPROVER_SINCE || '').trim(),
        objectTypes: String(process.env.TEST_APPROVER_OBJECT_TYPES || '')
          .split(',').map(s => s.trim()).filter(Boolean)
      }
    })()
  }
}
