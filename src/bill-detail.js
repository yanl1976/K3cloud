// 单据明细按需查询：按 T_WF_PIBIMAP 的 FOBJECTTYPEID + FKEYVALUE 只读查询业务单据头/明细，
// SQL 与展示列全部外置在 config/bill-detail-map.json，参数化 @keyValue，不拼接用户输入。
import fs from 'node:fs/promises'

function clean(value) {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).trim()
}

export async function loadBillDetailMap(file) {
  try {
    const map = JSON.parse(await fs.readFile(file, 'utf8'))
    return map && map.types ? map : null
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[bill-detail] 读取配置失败:', err.message)
    return null
  }
}

export async function loadBillDetail({ dbQuery, map, objectTypeId, keyValue }) {
  const def = map?.types?.[String(objectTypeId || '')]
  if (!def || !keyValue) return null
  const raw = String(keyValue).trim()
  const value = /^-?\d+$/.test(raw) ? Number(raw) : raw
  let summary = []
  if (def.headerSql) {
    const rows = await dbQuery(def.headerSql, { keyValue: value })
    const head = Array.isArray(rows) ? rows[0] : null
    if (head) {
      summary = (def.summary || [])
        .map(field => ({ label: field.label, value: clean(head[field.key]) }))
        .filter(row => row.value !== '')
    }
  }
  let entries = { columns: [], rows: [] }
  if (def.entriesSql) {
    const rows = await dbQuery(def.entriesSql, { keyValue: value })
    const columns = def.columns || []
    entries = {
      columns: columns.map(col => ({ key: col.key, label: col.label })),
      rows: (Array.isArray(rows) ? rows : []).map(source => {
        const row = {}
        for (const col of columns) row[col.key] = clean(source[col.key])
        return row
      })
    }
  }
  return { label: def.label || String(objectTypeId), summary, entries }
}
