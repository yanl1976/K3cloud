// 星空 FUSERID → 云之家人员标识映射（SQL 已停用）
// 来源：本地映射文件 data/identity-map.json（身份识别学习 + 可选一次性导出），
// 可选通过云之家通讯录接口（需具备通讯录权限的凭据）按姓名补全。
import { loadIdentityMapFile } from '../identity.js'

// 兼容旧的行数据构建（FUSERID/FEID/FOPENID/FUSERNAMECN）
export function buildUserMap(rows = [], source = '') {
  const map = new Map()
  for (const row of rows) {
    const userId = String(row.FUSERID ?? '').trim()
    if (!userId || userId === '0') continue
    const openId = String(row.FOPENID ?? '').trim()
    const eid = String(row.FEID ?? '').trim()
    const yzjId = openId || eid
    if (!yzjId) continue
    if (!map.has(userId)) {
      map.set(userId, {
        userId,
        yzjId,
        openId,
        eid,
        name: String(row.FUSERNAMECN ?? '').trim(),
        mobile: String(row.FMOBILENUMBER ?? '').trim(),
        source
      })
    }
  }
  return map
}

export function buildUserMapFromIdentityIndex(index = new Map()) {
  const map = new Map()
  for (const [openId, entry] of index || []) {
    const userId = String(entry?.userId ?? '').trim()
    if (!userId || userId === '0' || !openId) continue
    if (!map.has(userId)) {
      map.set(userId, {
        userId,
        yzjId: String(openId),
        openId: String(openId),
        eid: '',
        name: String(entry?.name ?? '').trim(),
        mobile: '',
        source: 'identity-map'
      })
    }
  }
  return map
}

export async function loadUserMap({ file, apiClient, receivers = [] } = {}) {
  const index = file ? await loadIdentityMapFile(file) : new Map()
  const map = buildUserMapFromIdentityIndex(index)
  // 可选：云之家通讯录接口按姓名补全（需配置有通讯录权限的凭据；失败不影响本地映射）
  if (apiClient && typeof apiClient.searchUser === 'function' && receivers.length) {
    for (const receiver of receivers) {
      const receiverId = String(receiver?.receiverId || '').trim()
      const name = String(receiver?.name || '').trim()
      if (!receiverId || !name || map.has(receiverId)) continue
      try {
        const users = await apiClient.searchUser(name)
        const list = Array.isArray(users) ? users : []
        const exact = list.filter(u => String(u?.name || u?.username || '').trim() === name)
        const picked = exact.length === 1 ? exact[0] : (list.length === 1 ? list[0] : null)
        const openId = String(picked?.openid || picked?.openId || '').trim()
        if (openId) {
          map.set(receiverId, {
            userId: receiverId,
            yzjId: openId,
            openId,
            eid: String(picked?.eid || ''),
            name,
            mobile: String(picked?.mobile || picked?.phone || ''),
            source: 'yunzhijia-contact-api'
          })
        }
      } catch (err) {
        console.error('[yunzhijia] 通讯录接口补全人员映射失败:', err.message)
        break
      }
    }
  }
  return map
}
