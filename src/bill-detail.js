// 单据明细标准 WebAPI 逐单据类型覆盖（SQL 已停用）：
// 默认由 xmobile 只读 LoadData 提供单据头/明细；对移动表单无明细的单据类型，
// 在 config/bill-detail-map.json 按 FObjectTypeId 配置 formId/fieldKeys/filter/columns，
// 用标准 ExecuteBillQuery 查询并覆盖展示。filter 支持 {keyValue}（数字或字符串字面量）与 {billNo}（字符串字面量）。
import fs from 'node:fs/promises'
import { toObjectRows } from './mapper.js'

function clean(value) {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).trim()
}

function sqlLiteral(value) {
  const raw = String(value ?? '').trim()
  if (/^-?\d+(\.\d+)?$/.test(raw)) return raw
  return `'${raw.replace(/'/g, "''")}'`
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

function buildFilter(template, { keyValue, billNo }) {
  let out = String(template || '')
  if (out.includes('{keyValue}')) {
    if (!String(keyValue || '').trim()) return ''
    out = out.split('{keyValue}').join(sqlLiteral(keyValue))
  }
  if (out.includes('{billNo}')) {
    if (!String(billNo || '').trim()) return ''
    out = out.split('{billNo}').join(sqlLiteral(billNo))
  }
  return out
}

function mapSummary(def, rows) {
  const head = Array.isArray(rows) ? rows[0] : null
  if (!head) return []
  return (def.summary || [])
    .map(field => ({ label: field.label, value: clean(head[field.key]) }))
    .filter(row => row.value !== '')
}

function mapEntries(columns, rows) {
  const cols = Array.isArray(columns) ? columns : []
  return {
    columns: cols.map(col => ({ key: col.key, label: col.label })),
    rows: cols.length
      ? (Array.isArray(rows) ? rows : []).map(source => {
        const row = {}
        for (const col of cols) row[col.key] = clean(source[col.key])
        return row
      })
      : []
  }
}

export async function loadBillDetail({ webApi, map, objectTypeId, keyValue, billNo } = {}) {
  const def = map?.types?.[String(objectTypeId || '')]
  if (!def || !webApi || typeof webApi.queryAll !== 'function') return null
  const filter = buildFilter(def.filter || (keyValue ? 'FID={keyValue}' : 'FBillNo={billNo}'), { keyValue, billNo })
  if (!filter) return null

  const fields = Array.isArray(def.fieldKeys) && def.fieldKeys.length
    ? def.fieldKeys
    : [
      ...(def.summary || []).map(s => s.key),
      ...(def.columns || []).map(c => c.key)
    ].filter(Boolean)
  if (!fields.length) return null

  const rawRows = await webApi.queryAll(def.formId, fields, {
    filter,
    orderBy: def.orderBy || '',
    limit: Number(def.limit || (def.columns?.length ? 200 : 1)),
    pageSize: Number(def.pageSize || 200)
  })
  const rows = toObjectRows(rawRows, fields)
  const summary = mapSummary(def, rows)

  let entries = { columns: [], rows: [] }
  if (def.entries && def.entries.formId) {
    const entryFilter = buildFilter(def.entries.filter || def.filter || 'FID={keyValue}', { keyValue, billNo })
    const entryFields = Array.isArray(def.entries.fieldKeys) && def.entries.fieldKeys.length
      ? def.entries.fieldKeys
      : (def.entries.columns || []).map(c => c.key).filter(Boolean)
    if (entryFilter && entryFields.length) {
      const entryRowsRaw = await webApi.queryAll(def.entries.formId, entryFields, {
        filter: entryFilter,
        orderBy: def.entries.orderBy || '',
        limit: Number(def.entries.limit || 200),
        pageSize: Number(def.entries.pageSize || 200)
      })
      entries = mapEntries(def.entries.columns || [], toObjectRows(entryRowsRaw, entryFields))
    }
  } else if (Array.isArray(def.columns) && def.columns.length) {
    entries = mapEntries(def.columns, rows)
  }

  return { label: def.label || String(objectTypeId), summary, entries }
}
