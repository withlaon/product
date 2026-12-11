/** 토스쇼핑 송장 엑셀. 12/09에 정상 업로드되던 「주문내역」 양식.
 *  안내문 1행 + 32열 헤더 + 수정 안내 행 + 원본 데이터 행.
 *  원본 행이 있으면 그 셀을 유지하고 주문상태·택배사·송장번호만 채운다.
 */

export const TOSS_SHEET_NAME = '주문내역'

export const TOSS_GUIDE_A1 =
  "📍 다운로드 받은 파일로 '엑셀 일괄발송' 처리하는 방법\r\n\r\n" +
  "1. 엑셀 파일에서 아래 네 가지 항목을 입력해주세요. (일괄발송 처리 시 아래 4개 열이 반드시 포함되어 있어야 합니다.)\r\n" +
  "주문상품번호 / 주문상태 / 택배사 / 송장번호\r\n\r\n" +
  "2. 주문상태를 '배송중' 상태로 변경해주세요.\r\n" +
  "발송 처리할 데이터가 있는 행 이름을 '배송중' 으로 저장해주세요.\r\n\r\n" +
  "3. 토스쇼핑파트너스에 파일을 업로드해주세요.\r\n" +
  "배송중 페이지에서 '엑셀 업로드' 버튼을 클릭한 후, 작성한 파일을 업로드하면 발송 처리가 진행됩니다."

export const TOSS_GUIDE_G1 =
  "📍 입력 및 수정 가능 항목\r\n\r\n" +
  "1. 노란색 셀(주문상태, 택배사, 송장번호)은 직접 입력하거나 수정할 수 있어요.\r\n\r\n" +
  "2. 주문상태 변경 가능 범위\r\n" +
  "주문상태는 결제완료 / 상품준비중 / 배송중 상태로만 변경할 수 있습니다.\r\n" +
  "※ 배송완료 및 발송지연 상태는 엑셀로 변경할 수 없습니다.\r\n" +
  "※ 발송지연 처리가 필요한 경우 토쇼파에서 직접 처리해 주세요.\r\n\r\n" +
  "3. 송장번호가 바뀐경우 수정 방법\r\n" +
  "배송중 상태에서 송장번호가 바뀐 경우, 기존 송장번호를 변경된 송장번호로 수정한 뒤 배송중 탭에 다시 업로드해 주세요."

/** 토스 주문배송관리 파일의 열 순서. 양식이 바뀌면 업로드된 헤더를 우선한다. */
export const TOSS_CANON_HEADER = [
  '주문번호', '주문상품번호', '주문상태', '주문 속성', '발송기한', '배송속성', '받은 혜택', '물류사',
  '택배사', '송장번호', '상품명', '옵션명', '주문건수', '상품ID', '상품 관리 코드', '옵션 ID',
  '옵션 관리 코드', '구매자명', '구매자 연락처', '수령인명', '수령인 연락처', '우편번호', '배송지',
  '주문요청사항', '주문일시', '구매확정일', '희망배송일', '발송처리일시', '배송완료일시', '주문금액',
  '배송비 묶음 번호', '배송비 합계',
] as const

const EDITABLE = new Set(['주문상태', '택배사', '송장번호'])

export interface TossInvoiceOrder {
  order_number: string
  customer_name?: string
  customer_phone?: string
  shipping_address?: string
  tracking_number?: string
  memo?: string
  total_amount?: number
  items?: { product_name?: string; option?: string; quantity?: number; sku?: string }[]
  extra_data?: Record<string, unknown>
}

export interface TossInvoiceTemplate {
  toss_raw_aoa?: unknown[][]
  toss_sheet_name?: string
  uploaded_at?: string
}

export interface TossInvoiceSheet {
  aoa: unknown[][]
  sheetName: string
  merges: { s: { c: number; r: number }; e: { c: number; r: number } }[]
}

function cellText(v: unknown): string {
  return String(v ?? '').trim()
}

function digitsOnly(val: unknown): string {
  return String(val ?? '').replace(/\D/g, '')
}

export function findTossHeaderIndex(aoa: unknown[][]): number {
  const rows = aoa ?? []
  const exact = rows.findIndex(r =>
    (r ?? []).some(c => {
      const t = cellText(c)
      return t === '주문번호' || t === '주문 번호'
    })
  )
  if (exact >= 0) return exact
  return rows.findIndex(r =>
    (r ?? []).some(c => {
      const t = cellText(c)
      return t.startsWith('주문번호') && !t.startsWith('주문상품번호')
    })
  )
}

function isEditRow(row: unknown[] | undefined): boolean {
  if (!row?.length) return false
  return row.some(c => {
    const t = cellText(c)
    return t.includes('수정 가능') || t.includes('수정 불가')
  })
}

function dataStartIndex(aoa: unknown[][], hdrIdx: number): number {
  return isEditRow(aoa[hdrIdx + 1] as unknown[] | undefined) ? hdrIdx + 2 : hdrIdx + 1
}

function colIndex(header: unknown[], names: string[]): number {
  for (const name of names) {
    const i = header.findIndex(h => cellText(h) === name)
    if (i >= 0) return i
  }
  return -1
}

function headerNames(header: unknown[]): string[] {
  const names = header.map(h => cellText(h))
  while (names.length > 0 && names[names.length - 1] === '') names.pop()
  return names.length ? names : [...TOSS_CANON_HEADER]
}

function editGuide(header: string[]): string[] {
  return header.map(name => (EDITABLE.has(name) ? '수정 가능' : '수정 불가'))
}

function pad(row: unknown[], width: number): unknown[] {
  const next = row.slice(0, width)
  while (next.length < width) next.push('')
  return next
}

function rowHasOrder(row: unknown[], colOn: number): boolean {
  const on = cellText(colOn >= 0 ? row[colOn] : '')
  return /^\d{4,}/.test(on)
}

interface TrackHit { tracking: string }

function trackMap(orders: TossInvoiceOrder[]): Map<string, TrackHit> {
  const map = new Map<string, TrackHit>()
  for (const o of orders) {
    const tracking = digitsOnly(o.tracking_number)
    if (!tracking) continue
    const hit = { tracking }
    const ed = o.extra_data ?? {}
    const on = cellText(ed['주문번호'] || o.order_number)
    const son = cellText(ed['주문상품번호'] || o.items?.[0]?.sku)
    if (on && son) map.set(`${on}|${son}`, hit)
    if (on && !map.has(on)) map.set(on, hit)
    if (son && !map.has(son)) map.set(son, hit)
    if (o.order_number && !map.has(o.order_number)) map.set(o.order_number, hit)
  }
  return map
}

function lookupTrack(map: Map<string, TrackHit>, on: string, son: string): TrackHit | undefined {
  if (on && son && map.has(`${on}|${son}`)) return map.get(`${on}|${son}`)
  if (on && map.has(on)) return map.get(on)
  if (son && map.has(son)) return map.get(son)
  return undefined
}

function applyTrack(row: unknown[], header: string[], map: Map<string, TrackHit>): unknown[] {
  const next = pad(row, header.length)
  const colOn = colIndex(header, ['주문번호'])
  const colSon = colIndex(header, ['주문상품번호'])
  const on = cellText(colOn >= 0 ? next[colOn] : '')
  const son = cellText(colSon >= 0 ? next[colSon] : '')
  const hit = lookupTrack(map, on, son)
  if (!hit) return next
  const colOs = colIndex(header, ['주문상태'])
  const colTc = colIndex(header, ['택배사'])
  const colTn = colIndex(header, ['송장번호'])
  if (colOs >= 0) next[colOs] = '배송중'
  if (colTc >= 0) next[colTc] = 'CJ대한통운'
  if (colTn >= 0) next[colTn] = hit.tracking
  return next
}

function savedHeader(order: TossInvoiceOrder): string[] | null {
  const raw = order.extra_data?.['toss_header']
  if (!Array.isArray(raw)) return null
  const names = raw.map(c => cellText(c)).filter((name, i, arr) => name || i < arr.length)
  if (!names.some(n => n === '주문번호')) return null
  while (names.length > 0 && names[names.length - 1] === '') names.pop()
  return names.length ? names : null
}

function rowFromOrder(order: TossInvoiceOrder, header: string[]): unknown[] {
  const ed = order.extra_data ?? {}
  const savedH = savedHeader(order)
  const savedRow = Array.isArray(ed['toss_row']) ? ed['toss_row'] as unknown[] : null
  const byName = new Map<string, unknown>()
  if (savedH && savedRow) {
    savedH.forEach((name, i) => {
      if (name) byName.set(name, savedRow[i] ?? '')
    })
  }
  const item = order.items?.[0]
  const defaults: Record<string, unknown> = {
    '주문번호': cellText(ed['주문번호'] || order.order_number),
    '주문상품번호': cellText(ed['주문상품번호'] || item?.sku),
    '주문상태': '배송중',
    '택배사': 'CJ대한통운',
    '송장번호': digitsOnly(order.tracking_number),
    '상품명': ed['토스_상품명'] || item?.product_name || '',
    '옵션명': ed['토스_옵션명'] || item?.option || '',
    '주문건수': item?.quantity ?? 1,
    '구매자명': ed['토스_구매자명'] || '',
    '구매자 연락처': ed['토스_구매자연락처'] || '',
    '수령인명': ed['토스_수령인명'] || order.customer_name || '',
    '수령인 연락처': order.customer_phone || '',
    '배송지': ed['토스_배송지'] || order.shipping_address || '',
    '주문요청사항': ed['토스_주문요청사항'] || order.memo || '',
    '주문금액': ed['토스_주문금액'] || order.total_amount || '',
  }
  return header.map(name => {
    if (name === '주문상태') return '배송중'
    if (name === '택배사') return 'CJ대한통운'
    if (name === '송장번호') return digitsOnly(order.tracking_number)
    if (byName.has(name) && byName.get(name) !== '' && byName.get(name) != null) return byName.get(name)
    return defaults[name] ?? ''
  })
}

function orderKey(on: string, son: string): string {
  return `${on}|${son}`
}

function templateScore(aoa: unknown[][], wanted: Set<string>): number {
  const hdrIdx = findTossHeaderIndex(aoa)
  if (hdrIdx < 0) return -1
  const header = headerNames(aoa[hdrIdx] as unknown[])
  const colOn = colIndex(header, ['주문번호'])
  const colSon = colIndex(header, ['주문상품번호'])
  if (colOn < 0) return -1
  let n = 0
  for (let r = dataStartIndex(aoa, hdrIdx); r < aoa.length; r++) {
    const row = aoa[r] as unknown[]
    if (!rowHasOrder(row, colOn)) continue
    const on = cellText(row[colOn])
    const son = cellText(colSon >= 0 ? row[colSon] : '')
    if (wanted.has(on) || (son && wanted.has(son)) || wanted.has(orderKey(on, son))) n++
  }
  return n
}

function wantedKeys(orders: TossInvoiceOrder[]): Set<string> {
  const set = new Set<string>()
  for (const o of orders) {
    const ed = o.extra_data ?? {}
    const on = cellText(ed['주문번호'] || o.order_number)
    const son = cellText(ed['주문상품번호'] || o.items?.[0]?.sku)
    if (on) set.add(on)
    if (son) set.add(son)
    if (on && son) set.add(orderKey(on, son))
  }
  return set
}

function pickTemplate(templates: TossInvoiceTemplate[], wanted: Set<string>): TossInvoiceTemplate | null {
  const ranked = templates
    .filter(t => (t.toss_raw_aoa?.length ?? 0) >= 2)
    .map(t => ({ t, score: templateScore(t.toss_raw_aoa ?? [], wanted) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || (b.t.uploaded_at ?? '').localeCompare(a.t.uploaded_at ?? ''))
  return ranked[0]?.t ?? null
}

function guideRow(width: number): unknown[] {
  const row: unknown[] = Array(width).fill('')
  row[0] = TOSS_GUIDE_A1
  if (width > 6) row[6] = TOSS_GUIDE_G1
  return row
}

function sheetNameOf(name: string | undefined): string {
  const raw = (name || TOSS_SHEET_NAME).replace(/[\\/?*[\]:]/g, ' ').trim() || TOSS_SHEET_NAME
  return raw.slice(0, 31)
}

export function buildTossInvoice(orders: TossInvoiceOrder[], templates: TossInvoiceTemplate[]): TossInvoiceSheet {
  const shipped = orders.filter(o => digitsOnly(o.tracking_number))
  const map = trackMap(shipped)
  const wanted = wantedKeys(shipped)
  const tmpl = pickTemplate(templates, wanted)

  let header: string[] = [...TOSS_CANON_HEADER]
  let sheetName = TOSS_SHEET_NAME
  const dataRows: unknown[][] = []
  const seen = new Set<string>()

  if (tmpl?.toss_raw_aoa) {
    const aoa = tmpl.toss_raw_aoa
    const hdrIdx = findTossHeaderIndex(aoa)
    if (hdrIdx >= 0) {
      header = headerNames(aoa[hdrIdx] as unknown[])
      if (header.length < TOSS_CANON_HEADER.length) {
        const extra = TOSS_CANON_HEADER.filter(name => !header.includes(name))
        header = [...header, ...extra]
      }
      sheetName = sheetNameOf(tmpl.toss_sheet_name)
      const start = dataStartIndex(aoa, hdrIdx)
      const colOn = colIndex(header, ['주문번호'])
      const colSon = colIndex(header, ['주문상품번호'])
      for (let r = start; r < aoa.length; r++) {
        const src = aoa[r] as unknown[]
        if (!rowHasOrder(src, colOn)) continue
        const on = cellText(src[colOn])
        const son = cellText(colSon >= 0 ? src[colSon] : '')
        if (!lookupTrack(map, on, son)) continue
        seen.add(orderKey(on, son))
        if (on) seen.add(on)
        dataRows.push(applyTrack(src, header, map))
      }
    }
  }

  if (!dataRows.length) {
    const fromOrder = shipped.map(savedHeader).find((h): h is string[] => !!h)
    if (fromOrder) {
      header = fromOrder
      if (header.length < TOSS_CANON_HEADER.length) {
        header = [...header, ...TOSS_CANON_HEADER.filter(name => !header.includes(name))]
      }
    }
  }

  for (const o of shipped) {
    const ed = o.extra_data ?? {}
    const on = cellText(ed['주문번호'] || o.order_number)
    const son = cellText(ed['주문상품번호'] || o.items?.[0]?.sku)
    if ((on && son && seen.has(orderKey(on, son))) || (on && !son && seen.has(on))) continue
    const row = rowFromOrder(o, header)
    const rowOn = cellText(row[colIndex(header, ['주문번호'])])
    const rowSon = cellText(row[colIndex(header, ['주문상품번호'])])
    const key = orderKey(rowOn, rowSon)
    if (seen.has(key) || (rowOn && !rowSon && seen.has(rowOn))) continue
    seen.add(key)
    if (rowOn) seen.add(rowOn)
    dataRows.push(row)
  }

  const width = Math.max(header.length, TOSS_CANON_HEADER.length)
  if (header.length < width) {
    const extra = TOSS_CANON_HEADER.filter(name => !header.includes(name))
    header = [...header, ...extra].slice(0, width)
    while (header.length < width) header.push('')
  }

  const aoa: unknown[][] = [
    guideRow(width),
    header,
    editGuide(header),
    ...dataRows.map(row => pad(applyTrack(row, header, map), width)),
  ]

  return {
    aoa,
    sheetName,
    merges: [
      { s: { c: 0, r: 0 }, e: { c: 5, r: 0 } },
      { s: { c: 6, r: 0 }, e: { c: width - 1, r: 0 } },
    ],
  }
}
