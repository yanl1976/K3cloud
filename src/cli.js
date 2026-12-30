import path from 'node:path'
import { loadConfig, ROOT_DIR } from './config.js'
import { LocalStore } from './store.js'
import { syncPending } from './mapper.js'
import { issueToken } from './token.js'
import { pushMessages, DEFAULT_MESSAGE_TOKEN_TTL_SECONDS } from './yunzhijia/messenger.js'
import { resolveEntry } from './entry.js'
import { createK3WebApi } from './k3webapi.js'
import { YunzhijiaClient, yunzhijiaConfig } from './yunzhijia/client.js'

const command = process.argv[2]
const args = process.argv.slice(3)

try {
  if (command === 'sync') {
    const cfg = loadConfig()
    const store = new LocalStore(cfg.dataDir)
    const webApi = createK3WebApi(cfg)
    const result = await syncPending({ webApi, store, limit: cfg.syncLimit, pageSize: cfg.k3WebApiPageSize })
    console.log(JSON.stringify({ ok: true, ...result }))
  } else if (command === 'test-link') {
    // 不连接星空，仅从本地快照签发云之家内嵌样式测试链接
    const secret = process.env.TOKEN_SECRET || ''
    if (secret.length < 32) throw new Error('TOKEN_SECRET 未配置或不足 32 字符')
    const store = new LocalStore(path.resolve(ROOT_DIR, process.env.DATA_DIR || './data'))
    const snapshot = await store.readSnapshot()
    const assignId = process.argv[3] || Object.keys(snapshot.items || {})[0]
    const item = snapshot.items?.[assignId]
    if (!item) throw new Error(`快照中找不到 assignId=${assignId}，请先执行 npm run sync`)
    const origin = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '') ||
      `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3100}`
    const ttl = Number(process.env.TOKEN_TTL_SECONDS || 300)
    const token = issueToken({
      assignId, procInstId: item.procInstId,
      receiverId: item.receiverIds?.[0] || '',
      secret, ttlSeconds: ttl
    })
    console.log(JSON.stringify({
      ok: true,
      assignId,
      billNo: item.billNo,
      factName: item.factName,
      pendingApprovers: item.pendingApprovers,
      url: `${origin}/a/${token}`,
      expiresInSeconds: ttl,
      note: '云之家 App 真机点击需先将 PUBLIC_BASE_URL 配为手机可达的 HTTP/HTTPS 地址'
    }, null, 2))
    await store.appendAudit({ event: 'test_link_issued', assignId, receiverId: item.receiverIds?.[0] || '' })
  } else if (command === 'push-messages') {
    // 默认 dry_run：读取本地人员映射 data/identity-map.json，生成云之家待办消息 JSON（含一次性令牌链接）
    const flags = args.filter(a => a.startsWith('--'))
    const positional = args.filter(a => !a.startsWith('--'))
    const assignId = positional[0] || ''
    const limit = Number(flags.find(f => f.startsWith('--limit='))?.slice('--limit='.length) || 10)
    const force = flags.includes('--force')
    const mode = flags.includes('--live') || process.env.YUNZHIJIA_PUSH_MODE === 'live' ? 'live' : 'dry_run'
    const store = new LocalStore(path.resolve(ROOT_DIR, process.env.DATA_DIR || './data'))
    const origin = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '') ||
      (mode === 'dry_run' ? `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3100}` : '')
    const dataDir = path.resolve(ROOT_DIR, process.env.DATA_DIR || './data')
    const identityMapFile = process.env.IDENTITY_MAP_FILE
      ? path.resolve(ROOT_DIR, process.env.IDENTITY_MAP_FILE)
      : path.join(dataDir, 'identity-map.json')
    const yzjCfg = yunzhijiaConfig(process.env)
    const contactClient = yzjCfg.contactToken ? new YunzhijiaClient(yzjCfg) : null
    const result = await pushMessages({
      store,
      userMapFile: identityMapFile,
      contactClient,
      tokenSecret: process.env.TOKEN_SECRET || '',
      publicBaseUrl: origin,
      ttlSeconds: Number(process.env.MESSAGE_TOKEN_TTL_SECONDS || DEFAULT_MESSAGE_TOKEN_TTL_SECONDS),
      mode,
      limit,
      assignId,
      force
    })
    console.log(JSON.stringify({
      ...result,
      note: mode === 'dry_run'
        ? '未向云之家发送消息；核对 messages 中的 url 与 unmapped 后再切 live'
        : '已按 YUNZHIJIA_MESSAGE_PATH 调用云之家开放平台'
    }, null, 2))
  } else if (command === 'entry-test') {
    // 模拟星空 FCloudServiceHost 指向中转后的消息点击，不连接星空
    const store = new LocalStore(path.resolve(ROOT_DIR, process.env.DATA_DIR || './data'))
    const snapshot = await store.readSnapshot()
    const assignId = args[0] || Object.keys(snapshot.items || {})[0]
    if (!snapshot.items?.[assignId]) throw new Error(`快照中找不到 assignId=${assignId}，请先执行 npm run sync`)
    const origin = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '') ||
      `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3100}`
    const prefix = (process.env.K3_PUBLIC_PATH_PREFIX || '/K3Cloud').replace(/\/+$/, '')
    const query = {
      entryrole: 'XT', appid: '10681', formId: 'MOB_DistributionWFBill',
      formType: 'mobileform', pkId: assignId, acctid: process.env.K3_ACCT_ID || '659390e630308e',
      client_id: '10037', expire_time: String(Math.floor(Date.now() / 1000) + 86400)
    }
    const entryUrl = `${origin}${prefix}/mobile/k3cloud.html?${Object.entries(query).map(([k, v]) => `${k}=${v}`).join('&')}`
    const result = resolveEntry({
      path: `${prefix}/mobile/k3cloud.html`,
      query,
      items: snapshot.items,
      acctId: process.env.K3_ACCT_ID || '',
      tokenSecret: process.env.TOKEN_SECRET || '',
      ttlSeconds: Number(process.env.MESSAGE_TOKEN_TTL_SECONDS || DEFAULT_MESSAGE_TOKEN_TTL_SECONDS),
      origin,
      prefix
    })
    if (!result.ok) throw new Error(`入口模拟失败：${result.reason} ${result.message}`)
    console.log(JSON.stringify({
      ok: true,
      entryUrl,
      redirectStatus: result.status,
      redirectUrl: result.url,
      tokenUrl: result.tokenUrl,
      assignId: result.assignId,
      billNo: result.billNo,
      receiverId: result.receiverId,
      multiReceiver: result.multiReceiver,
      expiresInSeconds: result.expiresInSeconds,
      note: '模拟星空 FCloudServiceHost 指向中转后的点击；真实 URL 路径与参数以现场抓包为准'
    }, null, 2))
    await store.appendAudit({ event: 'entry_test', assignId, pkId: assignId, receiverId: result.receiverId })
  } else {
    console.error('用法：npm run sync | npm run test-link [assignId] | npm run push-messages [assignId] | npm run entry-test [assignId]')
    process.exitCode = 1
  }
} catch (err) {
  console.error(err?.message || err)
  process.exitCode = 1
}
process.exit(process.exitCode || 0)
