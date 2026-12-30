// 多接收人审批人身份识别（SQL 已停用）：
// 1) 云之家唯一串号（openid）→ 星空 FUSERID 本地映射文件（data/identity-map.json）为主
// 2) 映射未命中时按姓名唯一匹配（同名不猜），成功后把 openid 与 FUSERID 的对应关系学习落盘
// 3) 均无法识别时返回 matched:false，由页面回退手动选择本人身份
import fs from 'node:fs/promises'
import path from 'node:path'

const NAME_KEYS = /^(name|username|userName|cn|nickName|nickname|displayName|userNameCn|FUSERNAMECN|realName|empName)$/
const OPENID_KEYS = /^(openid|open_id|openId|yzjId|yzjid|unionid|unionId)$/i
const ID_PATTERN = /^[A-Za-z0-9_.@+-]{4,64}$/
const HEX24 = /^[0-9a-f]{24}$/i

function normalizeName(name) {
  return String(name || '').replace(/\s+/g, '').toLowerCase()
}

// 构建「云之家标识 → 星空用户」索引（小写键，兼容 openid / FEID 两种形式）
export function buildIdentityIndex({ primaryRows = [], fallbackRows = [] } = {}) {
  const index = new Map()
  const add = (rawId, userId, name) => {
    const id = String(rawId ?? '').trim()
    const uid = String(userId ?? '').trim()
    if (!id || !uid || uid === '0' || id === 'PUSH_ALL_USERS') return
    const key = id.toLowerCase()
    if (!index.has(key)) index.set(key, { userId: uid, name: String(name ?? '').trim() })
  }
  for (const row of primaryRows || []) {
    add(row.FOPENID, row.FUSERID, row.FUSERNAMECN)
  }
  for (const row of fallbackRows || []) {
    add(row.FOPENID, row.FUSERID, row.FUSERNAMECN)
    add(row.FEID, row.FUSERID, row.FUSERNAMECN)
  }
  return index
}

// 本地映射文件格式：{ "<openid>": { "userId": "<FUSERID>", "name": "<姓名>" } }
// 兼容数组格式 [{ openId/FOPENID, userId/FUSERID, name/FUSERNAMECN }]
export function buildIdentityIndexFromData(data) {
  const index = new Map()
  const add = (rawId, userId, name) => {
    const id = String(rawId ?? '').trim()
    const uid = String(userId ?? '').trim()
    if (!id || !uid || uid === '0' || id === 'PUSH_ALL_USERS') return
    const key = id.toLowerCase()
    if (!index.has(key)) index.set(key, { userId: uid, name: String(name ?? '').trim() })
  }
  if (Array.isArray(data)) {
    for (const row of data) add(row?.openId ?? row?.FOPENID, row?.userId ?? row?.FUSERID, row?.name ?? row?.FUSERNAMECN)
  } else if (data && typeof data === 'object') {
    for (const [openId, entry] of Object.entries(data)) {
      if (!entry || typeof entry !== 'object') continue
      add(entry.openId ?? openId, entry.userId ?? entry.FUSERID, entry.name ?? entry.FUSERNAMECN)
    }
  }
  return index
}

export async function readIdentityMapData(file) {
  if (!file) return {}
  try {
    const text = await fs.readFile(file, 'utf8')
    const data = JSON.parse(text)
    if (Array.isArray(data)) {
      const obj = {}
      for (const row of data) {
        const openId = String(row?.openId ?? row?.FOPENID ?? '').trim()
        if (!openId) continue
        obj[openId] = { userId: String(row?.userId ?? row?.FUSERID ?? '').trim(), name: String(row?.name ?? row?.FUSERNAMECN ?? '').trim() }
      }
      return obj
    }
    return data && typeof data === 'object' ? data : {}
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    console.error('[identity] 读取本地映射文件失败:', err.message)
    return {}
  }
}

export async function loadIdentityMapFile(file) {
  return buildIdentityIndexFromData(await readIdentityMapData(file))
}

// 带串行写入的本地映射存储：供 createIdentityResolver 加载与学习 openid→FUSERID
export function createFileIdentityStore(file) {
  let queue = Promise.resolve()
  const enqueue = fn => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => {})
    return run
  }
  return {
    async loadIndex() {
      return loadIdentityMapFile(file)
    },
    learn({ openId, userId, name } = {}) {
      const id = String(openId || '').trim()
      const uid = String(userId || '').trim()
      if (!file || !id || !uid || uid === '0' || id === 'PUSH_ALL_USERS') return Promise.resolve(false)
      return enqueue(async () => {
        const data = await readIdentityMapData(file)
        const prev = data[id] || {}
        const nextName = String(name || prev.name || '').trim()
        if (prev.userId === uid && prev.name === nextName) return false
        data[id] = { userId: uid, name: nextName }
        await fs.mkdir(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
        await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
        await fs.rename(tmp, file)
        return true
      })
    }
  }
}

// 从 getPersonInfo 返回对象中提取所有可能的用户标识、云之家 openid 与姓名候选
export function collectIdentityCandidates(person) {
  const ids = new Set()
  const openIds = new Set()
  const names = new Set()
  const seen = new Set()
  const walk = (value, key, depth) => {
    if (value == null || depth > 5) return
    if (typeof value === 'string' || typeof value === 'number') {
      const s = String(value).trim()
      if (!s) return
      if (ID_PATTERN.test(s) && ids.size < 200) {
        ids.add(s)
        if (OPENID_KEYS.test(String(key || ''))) openIds.add(s)
      }
      if (NAME_KEYS.test(String(key || '')) && s.length <= 40) names.add(s)
      return
    }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const v of value.slice(0, 50)) walk(v, key, depth + 1)
      return
    }
    for (const [k, v] of Object.entries(value)) walk(v, k, depth + 1)
  }
  walk(person, '', 0)
  return { ids: [...ids], names: [...names], openIds: [...openIds] }
}

// 将云之家当前用户身份解析为待办中的某个接收人
// 返回 { matched, receiverId, name, state, eligible, source, reason, cloudUserId, cloudOpenId }
export function resolveIdentity({ item, person, index } = {}) {
  if (!item || !item.assignId) return { matched: false, reason: 'NO_ITEM' }
  const receiverIds = (Array.isArray(item.receiverIds) ? item.receiverIds : []).map(String)
  const states = Array.isArray(item.receiverStates) ? item.receiverStates : []
  const eligibleIds = (Array.isArray(item.eligibleReceiverIds) ? item.eligibleReceiverIds : receiverIds).map(String)
  const stateById = new Map(states.map(st => [String(st.receiverId), st]))
  const { ids, names, openIds } = collectIdentityCandidates(person)
  const cloudOpenId = openIds[0] || ids.find(id => HEX24.test(id)) || ''

  let receiverId = ''
  let source = ''
  let mappedUserId = ''
  if (index && typeof index.get === 'function') {
    for (const id of ids) {
      const hit = index.get(id.toLowerCase())
      if (!hit) continue
      mappedUserId = hit.userId
      if (receiverIds.includes(hit.userId)) {
        receiverId = hit.userId
        source = 'cloudId'
        break
      }
    }
  }
  if (!receiverId && names.length) {
    for (const name of names) {
      const target = normalizeName(name)
      if (!target) continue
      const hits = states.filter(st => normalizeName(st.name) === target)
      if (hits.length === 1) {
        receiverId = String(hits[0].receiverId)
        source = 'name'
        break
      }
    }
  }

  if (!receiverId) {
    return {
      matched: false,
      reason: mappedUserId ? 'NOT_RECEIVER' : (ids.length || names.length ? 'UNMAPPED' : 'EMPTY'),
      cloudUserId: mappedUserId || undefined,
      cloudOpenId: cloudOpenId || undefined
    }
  }
  const state = stateById.get(receiverId) || {}
  const stateText = String(state.state || '')
  const eligible = eligibleIds.includes(receiverId) && stateText !== 'done' && stateText !== 'skipped'
  return {
    matched: true,
    receiverId,
    name: state.name || receiverId,
    state: stateText,
    actionResult: state.actionResult || '',
    eligible,
    source,
    cloudOpenId: cloudOpenId || undefined
  }
}

// 带短时缓存的解析器：映射索引来自本地文件（可选 TTL 刷新），姓名匹配成功时学习 openid→FUSERID
export function createIdentityResolver({
  loadIndex,
  learn,
  ttlMs = 5 * 60 * 1000,
  now = () => Date.now()
} = {}) {
  let cached = { index: new Map(), loadedAt: 0 }
  async function getIndex() {
    if (cached.loadedAt && now() - cached.loadedAt < ttlMs) return cached.index
    let index = new Map()
    if (typeof loadIndex === 'function') {
      try {
        const loaded = await loadIndex()
        if (loaded instanceof Map) index = loaded
        else index = buildIdentityIndexFromData(loaded)
      } catch (err) {
        console.error('[identity] 加载身份映射失败:', err.message)
      }
    }
    cached = { index, loadedAt: now() }
    return index
  }
  return {
    async resolveIdentityForItem(item, person) {
      if (!item) return resolveIdentity({ item, person, index: new Map() })
      const index = await getIndex()
      const result = resolveIdentity({ item, person, index })
      if (result.matched && result.source === 'name' && result.cloudOpenId && typeof learn === 'function') {
        try {
          const key = String(result.cloudOpenId).toLowerCase()
          if (!index.has(key)) index.set(key, { userId: String(result.receiverId), name: result.name || '' })
          await learn({ openId: result.cloudOpenId, userId: result.receiverId, name: result.name || '' })
        } catch (err) {
          console.error('[identity] 学习 openid 映射失败:', err.message)
        }
      }
      return result
    },
    clear() { cached = { index: new Map(), loadedAt: 0 } }
  }
}
