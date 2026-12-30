// 星空 FUSERID → 云之家人员标识映射（只读查询）
// 主源：T_BAS_YUNZHIJIALOGRECEIVER（实测 88 组 FUSERID↔FOPENID，覆盖在审待办接收人 44/50）
// 兜底：T_SEC_THIRDUSERMAP（测试库仅 1 条样本，含 FEID/FUSERNAMECN）
// 实证：T_BAS_YUNZHIJIALOG.FMSGINFO.Users 为 24 位十六进制串，与 FOPENID 同格式；FEID 为数字型 EID。

export const USER_MAP_SQL = `
SELECT FUSERID, FOPENID
FROM T_BAS_YUNZHIJIALOGRECEIVER
WHERE FOPENID IS NOT NULL AND FOPENID <> 'PUSH_ALL_USERS'
`

export const FALLBACK_USER_MAP_SQL = `
SELECT TOP 50000
  FUSERID, FEID, FOPENID, FUSERNAMECN, FMOBILENUMBER
FROM T_SEC_THIRDUSERMAP
`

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

export async function loadUserMap(dbQuery) {
  if (typeof dbQuery !== 'function') return new Map()
  const map = buildUserMap(await dbQuery(USER_MAP_SQL), 'T_BAS_YUNZHIJIALOGRECEIVER')
  const fallback = buildUserMap(await dbQuery(FALLBACK_USER_MAP_SQL), 'T_SEC_THIRDUSERMAP')
  for (const [userId, entry] of fallback) {
    if (!map.has(userId)) map.set(userId, entry)
  }
  return map
}
