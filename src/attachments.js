// 附件白名单校验与下载（SQL 已停用）：
// 列表来自 xmobile loadBillAttachmentList；下载前用标准 WebAPI 查询 BOS_Attachment(FID) 校验附件归属单据，
// 通过后优先走标准 AttachmentDownLoad(FFileId) 分块下载，数据库存储（FFileStorage='0'）或标准接口失败时
// 回退原生 XMobileAttachmentHandler.ashx?method=getfile&attid=<FID>（兼容两种存储）。
import { toObjectRows } from './mapper.js'
import { downloadAttachmentNative } from './xmobile-reader.js'

export const ATTACHMENT_FORM = 'BOS_Attachment'
export const ATTACHMENT_FIELDS = [
  'FID', 'FBillType', 'FInterID', 'FBillNo', 'FFileId', 'FFileStorage',
  'FAttachmentName', 'FAttachmentSize', 'FExtName', 'FIsAllowDownload'
]

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed'
}

export class AttachmentError extends Error {
  constructor(code, message, status = 404) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function attachmentExt(name = '') {
  const m = String(name || '').trim().match(/\.([A-Za-z0-9]{1,10})$/)
  return m ? m[1].toLowerCase() : ''
}

export function contentTypeForAttachment(name = '', ext = '') {
  const e = String(ext || attachmentExt(name)).replace(/^\./, '').toLowerCase()
  return MIME_BY_EXT[e] || 'application/octet-stream'
}

export function buildAttachmentFilter(attId) {
  return `FID='${String(attId || '').trim().replace(/'/g, "''")}'`
}

// 附件必须属于当前待办单据：FID 已由查询锁定，再校验单据编号/单据类型/FInterID 任一可用归属。
// 注意：FIsAllowDownload 不参与拒绝——星空自身 AttachmentDownLoad 与 xmobile getfile 均不校验该字段，
// xmobile 附件模板也直接展示/下载；安全边界由一次性令牌 + 单据归属校验保证。
export function validateAttachmentRow(row, item = {}) {
  if (!row) return { ok: false, reason: 'NOT_FOUND' }
  const billNo = String(item.billNo || '').trim()
  const objType = String(item.objectTypeId || '').trim()
  const attBillNo = String(row.FBillNo || '').trim()
  const attType = String(row.FBillType || '').trim()
  if (attBillNo || attType) {
    if (attBillNo && (!billNo || billNo !== attBillNo)) return { ok: false, reason: 'BILL_MISMATCH' }
    if (attType && (!objType || objType !== attType)) return { ok: false, reason: 'BILL_MISMATCH' }
    return { ok: true }
  }
  const keyVal = String(item.keyValue || '').trim()
  const interId = String(row.FInterID ?? '').trim()
  if (keyVal && interId && keyVal === interId) return { ok: true }
  return { ok: false, reason: 'NO_BILL_REFERENCE' }
}

export async function findAttachmentRow({ webApi, attId }) {
  const id = String(attId || '').trim()
  if (!id || !webApi || typeof webApi.queryAll !== 'function') return null
  const raw = await webApi.queryAll(ATTACHMENT_FORM, ATTACHMENT_FIELDS, {
    filter: buildAttachmentFilter(id),
    limit: 1,
    pageSize: 1
  })
  const rows = toObjectRows(raw, ATTACHMENT_FIELDS)
  return rows[0] || null
}

function parseDispositionName(header) {
  const text = String(header || '')
  const utf8 = text.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8) {
    try { return decodeURIComponent(utf8[1]) } catch { /* ignore */ }
  }
  const plain = text.match(/filename="?([^";]+)"?/i)
  return plain ? plain[1] : ''
}

export async function downloadAttachmentForItem({ webApi, cfg, item, attId, nativeDownloader = downloadAttachmentNative } = {}) {
  const id = String(attId || '').trim()
  if (!id) throw new AttachmentError('BAD_REQUEST', '缺少附件编码', 400)
  if (!item) throw new AttachmentError('ASSIGN_NOT_FOUND', '待办不存在或已失效', 404)
  const row = await findAttachmentRow({ webApi, attId: id })
  const check = validateAttachmentRow(row, item)
  if (!check.ok) {
    throw new AttachmentError('ATTACHMENT_FORBIDDEN', `附件不属于当前单据（${check.reason}）`, 403)
  }
  const fileName = String(row.FAttachmentName || '').trim() || `attachment-${id}.${String(row.FExtName || '').replace(/^\./, '')}`
  const contentType = contentTypeForAttachment(fileName, row.FExtName)

  const storage = String(row.FFileStorage ?? '').trim()
  const fileId = String(row.FFileId || '').trim()
  let stdError = null
  if (fileId && storage !== '0') {
    try {
      const file = await webApi.attachmentDownload(fileId)
      if (file?.buffer?.length) {
        return { buffer: file.buffer, fileName: file.fileName || fileName, contentType, source: 'webapi' }
      }
      stdError = new Error('标准附件下载返回空文件')
    } catch (err) {
      stdError = err
    }
  }
  try {
    const native = await nativeDownloader({ cfg, attId: id, assignId: item.assignId })
    return {
      buffer: native.buffer,
      fileName: parseDispositionName(native.contentDisposition) || fileName,
      contentType: native.contentType && native.contentType !== 'application/octet-stream' ? native.contentType : contentType,
      source: 'native'
    }
  } catch (nativeErr) {
    const detail = stdError ? `标准下载：${stdError.message}；原生下载：${nativeErr.message}` : `原生下载：${nativeErr.message}`
    throw new AttachmentError('DOWNLOAD_FAILED', `附件下载失败（${detail}）`, 502)
  }
}
