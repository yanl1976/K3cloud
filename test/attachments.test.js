import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateAttachmentRow,
  contentTypeForAttachment,
  attachmentExt,
  buildAttachmentFilter,
  findAttachmentRow,
  downloadAttachmentForItem,
  AttachmentError,
  ATTACHMENT_FORM,
  ATTACHMENT_FIELDS
} from '../src/attachments.js'
import { toObjectRows } from '../src/mapper.js'

const item = { assignId: 'a1', billNo: 'CGSL202606250015', objectTypeId: 'PUR_ReceiveBill', keyValue: '109613' }

test('附件归属校验：单据编号/类型/FInterID 任一可用归属必须匹配', () => {
  assert.equal(validateAttachmentRow({ FBillNo: 'CGSL202606250015', FBillType: 'PUR_ReceiveBill', FIsAllowDownload: true }, item).ok, true)
  assert.equal(validateAttachmentRow({ FBillNo: 'OTHER', FBillType: 'PUR_ReceiveBill' }, item).reason, 'BILL_MISMATCH')
  assert.equal(validateAttachmentRow({ FBillNo: 'CGSL202606250015', FBillType: 'AR_receivable' }, item).reason, 'BILL_MISMATCH')
  // FIsAllowDownload=false/0 与星空自身下载接口行为一致，不拒绝（归属匹配即可）
  assert.equal(validateAttachmentRow({ FBillNo: 'CGSL202606250015', FIsAllowDownload: false }, item).ok, true)
  assert.equal(validateAttachmentRow({ FBillNo: 'CGSL202606250015', FIsAllowDownload: '0' }, item).ok, true)
  assert.equal(validateAttachmentRow({ FBillNo: 'CGSL202606250015', FIsAllowDownload: 'true' }, item).ok, true)
  assert.equal(validateAttachmentRow(null, item).reason, 'NOT_FOUND')
  // 无单据编号/类型时用 FInterID 与 FKeyValue 兜底
  assert.equal(validateAttachmentRow({ FInterID: 109613 }, item).ok, true)
  assert.equal(validateAttachmentRow({ FInterID: 999 }, item).reason, 'NO_BILL_REFERENCE')
  assert.equal(validateAttachmentRow({}, item).reason, 'NO_BILL_REFERENCE')
})

test('附件扩展名与 Content-Type 映射', () => {
  assert.equal(attachmentExt('控制器签收单.JPG'), 'jpg')
  assert.equal(contentTypeForAttachment('合同.pdf'), 'application/pdf')
  assert.equal(contentTypeForAttachment('x', 'PNG'), 'image/png')
  assert.equal(contentTypeForAttachment('unknown.xyz'), 'application/octet-stream')
  assert.equal(buildAttachmentFilter("12'3"), "FID='12''3'")
})

test('findAttachmentRow 用标准 WebAPI 按 FID 查询 BOS_Attachment 并转对象行', async () => {
  const calls = []
  const webApi = {
    async queryAll(formId, fields, options) {
      calls.push({ formId, fields, options })
      return [[849002, 'PUR_ReceiveBill', 109613, 'CGSL202606250015', 'file-1', '1', '控制器签收单.jpg', '387.57', 'JPG', true]]
    }
  }
  const row = await findAttachmentRow({ webApi, attId: '849002' })
  assert.equal(calls[0].formId, ATTACHMENT_FORM)
  assert.deepEqual(calls[0].fields, ATTACHMENT_FIELDS)
  assert.equal(calls[0].options.filter, "FID='849002'")
  assert.equal(row.FFileId, 'file-1')
  assert.equal(row.FAttachmentName, '控制器签收单.jpg')
})

test('downloadAttachmentForItem 优先标准分块下载，数据库存储/标准失败回退原生下载', async () => {
  const rowArray = [849002, 'PUR_ReceiveBill', 109613, 'CGSL202606250015', 'file-1', '1', '控制器签收单.jpg', '387.57', 'JPG', true]
  let downloadedFileId = ''
  const webApi = {
    async queryAll(formId, fields) {
      return [rowArray]
    },
    async attachmentDownload(fileId) {
      downloadedFileId = fileId
      return { buffer: Buffer.from('std-bytes'), fileName: '控制器签收单.jpg', fileSize: 9 }
    }
  }
  const std = await downloadAttachmentForItem({ webApi, cfg: {}, item, attId: '849002' })
  assert.equal(downloadedFileId, 'file-1')
  assert.equal(std.source, 'webapi')
  assert.equal(std.buffer.toString(), 'std-bytes')
  assert.equal(std.contentType, 'image/jpeg')

  // 数据库存储附件（FFileStorage='0'）不走标准下载，直接回退原生
  const dbRow = [120199, 'PUR_ReceiveBill', 109613, 'CGSL202606250015', null, '0', '说明.pdf', '230', 'PDF', true]
  let nativeCalls = 0
  const dbApi = {
    async queryAll() { return [dbRow] },
    async attachmentDownload() { throw new Error('should not call standard download') }
  }
  const native = await downloadAttachmentForItem({
    webApi: dbApi,
    cfg: {},
    item,
    attId: '120199',
    nativeDownloader: async ({ attId, assignId }) => {
      nativeCalls++
      assert.equal(attId, '120199')
      assert.equal(assignId, 'a1')
      return { buffer: Buffer.from('%PDF'), contentType: 'application/pdf', contentDisposition: "attachment; filename*=UTF-8''%E8%AF%B4%E6%98%8E.pdf" }
    }
  })
  assert.equal(nativeCalls, 1)
  assert.equal(native.source, 'native')
  assert.equal(native.buffer.toString(), '%PDF')
  assert.equal(native.fileName, '说明.pdf')

  // 归属不符拒绝
  await assert.rejects(
    () => downloadAttachmentForItem({ webApi, cfg: {}, item: { ...item, billNo: 'OTHER' }, attId: '849002' }),
    err => err instanceof AttachmentError && err.code === 'ATTACHMENT_FORBIDDEN'
  )
  // 标准下载失败时回退原生
  const failStdApi = {
    async queryAll() { return [rowArray] },
    async attachmentDownload() { throw new Error('标准接口异常') }
  }
  const fallback = await downloadAttachmentForItem({
    webApi: failStdApi,
    cfg: {},
    item,
    attId: '849002',
    nativeDownloader: async () => ({ buffer: Buffer.from('native'), contentType: 'image/jpeg', contentDisposition: '' })
  })
  assert.equal(fallback.source, 'native')
  assert.equal(fallback.buffer.toString(), 'native')
})
