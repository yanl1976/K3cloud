// 多接收人审批人身份自动识别（云之家 JS 桥 getPersonInfo → 星空 FUSERID）
// 云之家回传的用户信息字段未公开固定结构（常见 data.openid / data.userid / data.oid / data.name 等），
// 因此统一从返回对象中提取候选标识，再用 T_BAS_YUNZHIJIALOGRECEIVER / T_SEC_THIRDUSERMAP
// 反查星空 FUSERID，与待办接收人比对得出唯一身份；无法识别时返回 matched:false 由页面回退手动选择。

import { USER_MAP_SQL, FALLBACK_USER_MAP_SQL } from './yunzhijia/mapping.js'

export { USER_MAP_SQL as IDENTITY_MAP_SQL, FALLBACK_USER_MAP_SQL as IDENTITY_FALLBACK_SQL }

const NAME_KEYS = /^(name|username|userName|cn|nickName|nickname|displayName|userNameCn|FUSERNAMECN|realName|empName)$/
const ID_PATTERN = /^[A-Za-z0-9_.@+-]{4,64}$/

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

export async function loadIdentityRows(dbQuery) {
  const primaryRows = await dbQuery(USER_MAP_SQL).catch(err => {
    console.error('[identity] 查询云之家接收人映射失败:', err.message)
    return []
  })
  const fallbackRows = await dbQuery(FALLBACK_USER_MAP_SQL).catch(err => {
    console.error('[identity] 查询第三方用户映射失败:', err.message)
    return []
  })
  return { primaryRows: primaryRows || [], fallbackRows: fallbackRows || [] }
}

// 从 getPersonInfo 返回对象中提取所有可能的用户标识与姓名候选
export function collectIdentityCandidates(person) {
  const ids = new Set()
  const names = new Set()
  const seen = new Set()
  const walk = (value, key, depth) => {
    if (value == null || depth > 5) return
    if (typeof value === 'string' || typeof value === 'number') {
      const s = String(value).trim()
      if (!s) return
      if (ID_PATTERN.test(s) && ids.size < 200) ids.add(s)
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
  return { ids: [...ids], names: [...names] }
}

function normalizeName(name) {
  return String(name || '').replace(/\s+/g, '').toLowerCase()
}

// 将云之家当前用户身份解析为待办中的某个接收人
// 返回 { matched, receiverId, name, state, eligible, source, reason }
export function resolveIdentity({ item, person, index } = {}) {
  if (!item || !item.assignId) return { matched: false, reason: 'NO_ITEM' }
  const receiverIds = (Array.isArray(item.receiverIds) ? item.receiverIds : []).map(String)
  const states = Array.isArray(item.receiverStates) ? item.receiverStates : []
  const eligibleIds = (Array.isArray(item.eligibleReceiverIds) ? item.eligibleReceiverIds : receiverIds).map(String)
  const stateById = new Map(states.map(st => [String(st.receiverId), st]))
  const { ids, names } = collectIdentityCandidates(person)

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
      cloudUserId: mappedUserId || undefined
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
    source
  }
}

// 带短时缓存的解析器（映射表变化很少，避免每次打开多接收人页面都查库）
export function createIdentityResolver({ dbQuery, ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  let cached = { index: new Map(), loadedAt: 0 }
  async function getIndex() {
    if (cached.loadedAt && now() - cached.loadedAt < ttlMs) return cached.index
    const rows = await loadIdentityRows(dbQuery)
    cached = { index: buildIdentityIndex(rows), loadedAt: now() }
    return cached.index
  }
  return {
    async resolveIdentityForItem(item, person) {
      if (!item) return resolveIdentity({ item, person, index: new Map() })
      const index = await getIndex()
      return resolveIdentity({ item, person, index })
    },
    clear() { cached = { index: new Map(), loadedAt: 0 } }
  }
}
