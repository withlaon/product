'use client'

import { useState, useEffect, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import * as XLSX from 'xlsx'
import {
  Send, Search, Package, Truck, Download, FileDown,
  CheckSquare, Square, ChevronLeft, ChevronRight, ArrowRight, Trash2,
} from 'lucide-react'
import {
  loadShippedOrders,
  saveShippedOrders,
  removeShippedOrdersByIds,
  shippedOrderLocalYmd,
  hydrateShippedOrdersFromServer,
} from '@/lib/orders'
import type { ShippedOrder } from '@/lib/orders'
import { loadAllDayDataWithRaw } from '@/app/order-registration/page'

/* ─── 토스쇼핑 송장 파일 가이드 텍스트 (고정 양식) ─────── */
const TOSS_GUIDE_A1 =
  "📍 다운로드 받은 파일로 '엑셀 일괄발송' 처리하는 방법\r\n\r\n" +
  "1. 엑셀 파일에서 아래 네 가지 항목을 입력해주세요. (일괄발송 처리 시 아래 4개 열이 반드시 포함되어 있어야 합니다.)\r\n" +
  "주문상품번호 / 주문상태 / 택배사 / 송장번호\r\n\r\n" +
  "2. 주문상태를 '배송중' 상태로 변경해주세요.\r\n" +
  "발송 처리할 데이터가 있는 행 이름을 '배송중' 으로 저장해주세요.\r\n\r\n" +
  "3. 토스쇼핑파트너스에 파일을 업로드해주세요.\r\n" +
  "배송중 페이지에서 '엑셀 업로드' 버튼을 클릭한 후, 작성한 파일을 업로드하면 발송 처리가 진행됩니다."

const TOSS_GUIDE_G1 =
  "📍 입력 및 수정 가능 항목\r\n\r\n" +
  "1. 노란색 셀(주문상태, 택배사, 송장번호)은 직접 입력하거나 수정할 수 있어요.\r\n\r\n" +
  "2. 주문상태 변경 가능 범위\r\n" +
  "주문상태는 결제완료 / 상품준비중 / 배송중 상태로만 변경할 수 있습니다.\r\n" +
  "※ 배송완료 및 발송지연 상태는 엑셀로 변경할 수 없습니다.\r\n" +
  "※ 발송지연 처리가 필요한 경우 토쇼파에서 직접 처리해 주세요.\r\n\r\n" +
  "3. 송장번호가 바뀐경우 수정 방법\r\n" +
  "배송중 상태에서 송장번호가 바뀐 경우, 기존 송장번호를 변경된 송장번호로 수정한 뒤 배송중 탭에 다시 업로드해 주세요."

/* ─── 쇼핑몰별 다운로드 설정 ────────────────────────────── */
const DOWNLOAD_MALLS = [
  { id: 'marketplus',   label: '마켓플러스', color: '#e11d48', bg: '#fff1f2' },
  { id: 'tossshopping', label: '토스쇼핑',   color: '#4f46e5', bg: '#eef2ff' },
  { id: 'gsshop',       label: '지에스샵',   color: '#059669', bg: '#ecfdf5' },
  { id: 'always',       label: '올웨이즈',   color: '#d97706', bg: '#fffbeb' },
  { id: 'jasondeal',    label: '제이슨딜',   color: '#0284c7', bg: '#f0f9ff' },
  { id: 'ohouse',       label: '오늘의집',   color: '#059669', bg: '#f0fdf4' },
  { id: 'direct',       label: '직접등록',   color: '#7c3aed', bg: '#f5f3ff' },
] as const

type DownloadMallId = typeof DOWNLOAD_MALLS[number]['id']

/* ─── 날짜 유틸 ─────────────────────────────────────────── */
function getToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function shiftDate(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(y, m - 1, d + delta)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}
function fmtDateKo(d: string) {
  const [y, mo, day] = d.split('-')
  const dow = ['일','월','화','수','목','금','토'][new Date(`${d}T00:00:00`).getDay()]
  return `${y}년 ${parseInt(mo)}월 ${parseInt(day)}일 (${dow})`
}
function todayStr() {
  return new Date().toISOString().slice(0, 10)
}

/* ─── 숫자만 추출 (송장번호 대시 제거) ──────────────────── */
function digitsOnly(val: unknown): string {
  return String(val ?? '').replace(/\D/g, '')
}

/* ─── Excel 다운로드 헬퍼 (헤더 포함) ───────────────────── */
function triggerExcelDownload(rows: Record<string, unknown>[], filename: string) {
  const ws  = XLSX.utils.json_to_sheet(rows)
  const wb  = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '송장')
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  const blob = new Blob([out], { type: 'application/octet-stream' })
  const url  = URL.createObjectURL(blob)
  const a    = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/* ─── Excel 다운로드 헬퍼 (헤더 없음 · 2차원 배열) ─────── */
function triggerExcelDownloadNoHeader(data: unknown[][], filename: string, sheetName = '송장') {
  const ws  = XLSX.utils.aoa_to_sheet(data)
  const wb  = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, sheetName)
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  const blob = new Blob([out], { type: 'application/octet-stream' })
  const url  = URL.createObjectURL(blob)
  const a    = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/* ─── 마켓플러스 송장 CSV 생성 ───────────────────────────── */
function downloadMarketPlusInvoice(orders: ShippedOrder[]) {
  const mpOrders = orders.filter(o =>
    o.status === 'shipped' && o.tracking_number &&
    (o.extra_data?.['import_source'] === 'marketplus' || o.channel === '마켓플러스')
  )
  if (mpOrders.length === 0) {
    alert('마켓플러스 배송처리된 주문이 없습니다.')
    return
  }
  const lines: string[] = ['주문번호,품목별 주문번호,운송장번호,수량']
  mpOrders.forEach(o => {
    const item   = o.items[0]
    const ed     = o.extra_data ?? {}
    const 주문번호 = String(ed['주문번호'] ?? o.order_number)
    const 품목별   = String(ed['품목별_주문번호'] ?? ed['품목별 주문번호'] ?? o.order_number)
    const 운송장   = digitsOnly(o.tracking_number)
    const qty    = item?.quantity ?? 1
    const cols = [`"${주문번호}"`, `"${품목별}"`, `"${운송장}"`]
    if (qty > 1) cols.push(`"${qty}"`)
    lines.push(cols.join(','))
  })
  const csv  = '\uFEFF' + lines.join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url  = URL.createObjectURL(blob)
  const a    = document.createElement('a')
  a.href = url; a.download = `마켓플러스_송장_${todayStr()}.csv`; a.click()
  URL.revokeObjectURL(url)
}

/* ─── 지에스샵 송장 파일 생성 (출하지시번호 + 송장번호 2열) ── */
function downloadGSShopInvoice(orders: ShippedOrder[]) {
  const gsOrders = orders.filter(o =>
    o.status === 'shipped' && o.tracking_number &&
    (o.extra_data?.['import_source'] === '지에스샵' || o.channel === '지에스샵')
  )
  if (gsOrders.length === 0) {
    alert('지에스샵 배송처리된 주문이 없습니다.')
    return
  }
  const data: unknown[][] = gsOrders.map(o => [
    String(o.extra_data?.['출하지시번호'] ?? o.order_number),
    digitsOnly(o.tracking_number),
  ])
  triggerExcelDownloadNoHeader(data, `지에스샵_송장_${todayStr()}.xlsx`)
}

/* 제이슨딜 송장 업로드 양식(1행 헤더 · 2행 안내 · 3행~ 데이터) */
const JASONDEAL_SHEET = '송장업로드 양식'
const JASONDEAL_ROW_GUIDE: [string, string, string] = [
  '출고하실 발주내역에 있는 \r\n주문번호를 입력해주세요\r\n예) \r\nJ1011563885126111561001xxxx\r\nNPA90715-4420xxxx\r\n\r\n업로드 실패 유형\r\n- 해당 정보가 누락되어 있을 경우 \r\n- 일치하는 주문번호가 없거나, 출고전 취소 주문일 경우\r\n \r\n* 출고전 취소로 업로드가 실패하는 경우, 제이슨딜 담당자에게 문의 바랍니다.',
  '입력안내 시트에 있는 \r\n택배사 별 등록 택배사명 입력해주세요\r\n예) \r\nCJ대한통운\r\n\r\n업로드 실패 유형\r\n- 해당 정보가 누락되어 있을 경우\r\n- 지정된 택배사명이 아닐 경우 ',
  '해당주문번호에 해당되는 상품을 출고할\r\n(특수문자를 제외한) 송장번호를 입력해주세요\r\n예)  35128643xxxx\r\n*엑셀 업로드 시, 송장번호 서식은 반드시\r\n “텍스트”로 지정되어야 합니다\r\n\r\n[업로드 실패 유형]\r\n- 해당 정보가 누락되어 있을 경우\r\n- 송장번호 숫자갯수가 20자를 초과할 경우\r\n   (예외 : UPS, USPS, 프레시솔루션, 큐익스프레스)\r\n- 알파벳 포함하여 업로드 할 경우\r\n   (예외 : 프레시솔루션, 건영택배)\r\n- 텍스트 입력하여 업로드 할 경우\r\n   (자체배송 업체의 경우 "자체배송" 텍스트만 허용, 조합불가)',
]

function downloadJasonDealInvoice(orders: ShippedOrder[]) {
  const jdOrders = orders.filter(o =>
    o.status === 'shipped' && o.tracking_number &&
    (o.extra_data?.['import_source'] === '제이슨딜' || o.channel === '제이슨딜')
  )
  if (jdOrders.length === 0) {
    alert('제이슨딜 배송처리된 주문이 없습니다.')
    return
  }
  const header: unknown[] = ['주문번호', '택배사명', '송장번호']
  const guide: unknown[] = [...JASONDEAL_ROW_GUIDE]
  const dataRows: unknown[][] = jdOrders.map(o => [
    o.order_number,
    'CJ대한통운',
    digitsOnly(o.tracking_number),
  ])
  const aoa: unknown[][] = [header, guide, ...dataRows]
  triggerExcelDownloadNoHeader(aoa, `제이슨딜_송장_${todayStr()}.xlsx`, JASONDEAL_SHEET)
}

/* ─── 일반 쇼핑몰 송장 파일 생성 ────────────────────────── */
async function downloadMallInvoice(mallId: DownloadMallId, mallLabel: string, orders: ShippedOrder[]) {
  const mallOrders = orders.filter(o =>
    o.status === 'shipped' && o.tracking_number &&
    o.extra_data?.['import_source'] === mallLabel
  )
  if (mallOrders.length === 0) {
    alert(`${mallLabel} 배송처리된 주문이 없습니다.`)
    return
  }
  const allDayData = await loadAllDayDataWithRaw(mallId)

  /* 토스쇼핑: 「토스쇼핑_송장」 양식으로 파일 생성.
     출력 구조: [가이드행(병합)], [컬럼헤더행], [수정안내행], [데이터행...]
     가이드행: A1:F1 = TOSS_GUIDE_A1, G1:AE1 = TOSS_GUIDE_G1 (고정 텍스트)
     데이터: 가장 최근 업로드된 raw AOA 에서 전체 행을 가져오고,
             배송처리된 주문만 C=배송중, H=CJ대한통운, I=송장번호 입력 */
  if (mallId === 'tossshopping') {
    /* ── 1. 강화된 trackingMap: order_number + extra_data 두 식별자 모두 등록 ── */
    const robustMap: Record<string, { tracking: string }> = {}
    mallOrders.forEach(o => {
      const entry = { tracking: digitsOnly(o.tracking_number) }
      robustMap[o.order_number] = entry
      const ed = o.extra_data as Record<string, unknown> | undefined
      ;['주문번호', '주문상품번호'].forEach(k => {
        const v = String(ed?.[k] ?? '').trim()
        if (v && !robustMap[v]) robustMap[v] = entry
      })
    })

    /* ── 2. 가장 최근 업로드된 raw AOA 선택 ── */
    const sorted = [...allDayData].sort((a, b) =>
      (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? '')
    )
    const tmpl = sorted.find(d => d.toss_raw_aoa && d.toss_raw_aoa.length >= 2)

    if (tmpl?.toss_raw_aoa) {
      const aoa = tmpl.toss_raw_aoa

      /* 헤더행 자동 감지 */
      const hdrIdx = aoa.findIndex(r =>
        (r as unknown[]).some(cell => String(cell ?? '').trim() === '주문번호')
      )
      if (hdrIdx >= 0) {
        const headerRow = aoa[hdrIdx] as unknown[]
        const fc = (names: string[]) => {
          for (const n of names) {
            const i = headerRow.findIndex(h => String(h ?? '').trim() === n)
            if (i >= 0) return i
          }
          return -1
        }
        const colON  = fc(['주문번호'])
        const colSON = fc(['주문상품번호'])
        const colOS  = fc(['주문상태'])
        const colTC  = fc(['택배사'])
        const colTN  = fc(['송장번호'])

        const numCols = Math.max(headerRow.length, 31)

        /* 가이드 텍스트 행: A1:F1 + G1:AE1 병합 구조 */
        const guideRow: unknown[] = Array(numCols).fill('')
        guideRow[0] = TOSS_GUIDE_A1
        guideRow[6] = TOSS_GUIDE_G1

        /* 컬럼헤더 행 + 수정안내 행 */
        const editRow = hdrIdx + 1 < aoa.length ? [...(aoa[hdrIdx + 1] as unknown[])] : []

        /* 데이터 행: 원본 전체 보존, 매칭된 행만 C/H/I 수정 */
        const dataStart = hdrIdx + 2
        const dataRows: unknown[][] = []
        for (let r = dataStart; r < aoa.length; r++) {
          const row = [...(aoa[r] as unknown[])]
          const on  = String(colON  >= 0 ? row[colON]  : '').trim()
          const son = String(colSON >= 0 ? row[colSON] : '').trim()
          const tInfo = robustMap[on] || robustMap[son]
          if (tInfo) {
            if (colOS >= 0) row[colOS] = '배송중'
            if (colTC >= 0) row[colTC] = 'CJ대한통운'
            if (colTN >= 0) row[colTN] = tInfo.tracking
          }
          dataRows.push(row)
        }

        /* 출력: [가이드행, 헤더행, 수정안내행, ...데이터행] */
        const outAoa: unknown[][] = [
          guideRow,
          [...headerRow],
          editRow,
          ...dataRows,
        ]

        const ws = XLSX.utils.aoa_to_sheet(outAoa)

        /* 병합셀 정의: A1:F1 + G1:AE1 */
        ws['!merges'] = [
          { s: { c: 0, r: 0 }, e: { c: 5,           r: 0 } },
          { s: { c: 6, r: 0 }, e: { c: numCols - 1, r: 0 } },
        ]

        const sheetName = tmpl.toss_sheet_name || '주문내역'
        const wb = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(wb, ws, sheetName)
        const outBuf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
        const blob = new Blob([outBuf], { type: 'application/octet-stream' })
        const url  = URL.createObjectURL(blob)
        const a    = document.createElement('a')
        a.href     = url
        a.download = `${mallLabel}_송장_${todayStr()}.xlsx`
        a.click()
        URL.revokeObjectURL(url)
        return
      }
    }

    /* ── 3. 폴백: raw_rows 기반 Excel ── */
    const fbRows: Record<string, unknown>[] = []
    const fbUsed = new Set<string>()
    for (const dayData of allDayData) {
      for (const raw of dayData.raw_rows ?? []) {
        const on  = String(raw['주문번호']     ?? '').trim()
        const son = String(raw['주문상품번호'] ?? '').trim()
        const key = on || son
        if (!key || fbUsed.has(key)) continue
        const tInfo = robustMap[on] || robustMap[son]
        if (tInfo) {
          fbUsed.add(key)
          fbRows.push({ ...raw, '주문상태': '배송중', '택배사': 'CJ대한통운', '송장번호': tInfo.tracking })
        }
      }
    }
    if (fbRows.length > 0) {
      triggerExcelDownload(fbRows, `${mallLabel}_송장_${todayStr()}.xlsx`)
      return
    }

    /* ── 4. 최종 폴백: 배송처리된 주문 기본 정보 ── */
    triggerExcelDownload(
      mallOrders.map(o => ({
        '주문번호': o.order_number, '주문상태': '배송중',
        '택배사': 'CJ대한통운', '송장번호': digitsOnly(o.tracking_number),
        '수취인': o.customer_name,
      })),
      `${mallLabel}_송장_${todayStr()}.xlsx`
    )
    return
  }

  /* 일반 쇼핑몰용 trackingMap */
  const trackingMap: Record<string, { carrier: string; tracking: string }> = {}
  mallOrders.forEach(o => {
    trackingMap[o.order_number] = { carrier: o.carrier ?? '', tracking: digitsOnly(o.tracking_number) }
  })

  const rows: Record<string, unknown>[] = []
  let usedRaw = false
  for (const dayData of allDayData) {
    for (const raw of dayData.raw_rows ?? []) {
      const orderNum = String(raw['주문번호'] ?? raw['주문아이디'] ?? raw['order_number'] ?? raw['OrderNumber'] ?? '')
      const tInfo = trackingMap[orderNum]
      if (tInfo) {
        if (mallId === 'always') {
          rows.push({ ...raw, '운송장번호': tInfo.tracking })
        } else {
          rows.push({ ...raw, '택배사': tInfo.carrier, '송장번호': tInfo.tracking })
        }
        usedRaw = true
      }
    }
  }
  if (!usedRaw || rows.length === 0) {
    mallOrders.forEach(o => {
      const item = o.items[0]
      rows.push({
        '주문번호': o.order_number, '주문일': o.order_date, '쇼핑몰': o.channel,
        '상품명': item?.product_name ?? '', '옵션': item?.option ?? '',
        '수량': item?.quantity ?? 1, '판매가': item?.unit_price ?? 0,
        '수취인': o.customer_name, '연락처': o.customer_phone ?? '',
        '배송주소': o.shipping_address, '메모': o.memo ?? '',
        '택배사': o.carrier ?? '', '송장번호': digitsOnly(o.tracking_number),
      })
    })
  }
  triggerExcelDownload(rows, `${mallLabel}_송장_${todayStr()}.xlsx`)
}

/* ─── 페이지 ─────────────────────────────────────────────── */
export default function InvoiceSendPage() {
  const today = getToday()
  const router = useRouter()
  const [allShipped, setAllShipped] = useState<ShippedOrder[]>([])
  const [search, setSearch]         = useState('')
  const [checked, setChecked]       = useState<Set<string>>(new Set())
  const [downloading, setDownloading] = useState<string | null>(null)
  const [dateFilter, setDateFilter] = useState(today)
  const [showAllDates, setShowAllDates] = useState(false)

  const refreshShipped = () => {
    // pm_shipped_orders_v1에서 status='shipped' AND history_moved가 아닌 것만 표시
    setAllShipped(loadShippedOrders().filter(o => o.status === 'shipped' && !o.history_moved))
  }

  useEffect(() => {
    // 서버(pm_shipped_orders)와 우선 동기화 후 표시 — 브라우저 localStorage 용량 초과 등으로
    // 로컬 저장이 실패했어도 서버에는 남아있는 데이터를 항상 복구해서 보여준다.
    refreshShipped()
    let cancelled = false
    hydrateShippedOrdersFromServer().then(() => { if (!cancelled) refreshShipped() })
    const onFocus = () => { hydrateShippedOrdersFromServer().then(() => { if (!cancelled) refreshShipped() }) }
    const onLive = (e: Event) => {
      const key = (e as CustomEvent<{ key?: string }>).detail?.key
      if (key === 'pm_shipped_orders_v1') refreshShipped()
    }
    const interval = setInterval(onFocus, 60000)
    window.addEventListener('focus', onFocus)
    window.addEventListener('pm_live_applied', onLive)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pm_live_applied', onLive)
      clearInterval(interval)
    }
  }, [])

  /* 출고내역 탭으로 이동 (단건) */
  const handleMoveToHistory = (orderId: string) => {
    const all = loadShippedOrders()
    const updated = all.map(o => o.id === orderId ? { ...o, history_moved: true } : o)
    saveShippedOrders(updated)
    setAllShipped(prev => prev.filter(o => o.id !== orderId))
    setChecked(prev => { const n = new Set(prev); n.delete(orderId); return n })
    router.push('/product-edit-transfer/history')
  }

  /* 출고내역 탭으로 이동 (선택 항목 일괄) */
  const handleMoveCheckedToHistory = () => {
    if (checked.size === 0) return
    const all = loadShippedOrders()
    const updated = all.map(o => checked.has(o.id) ? { ...o, history_moved: true } : o)
    saveShippedOrders(updated)
    setAllShipped(prev => prev.filter(o => !checked.has(o.id)))
    setChecked(new Set())
    router.push('/product-edit-transfer/history')
  }

  /* 선택 항목 완전 삭제 (출고내역으로 이동하지 않고 그대로 삭제) */
  const handleDeleteChecked = () => {
    if (checked.size === 0) return
    if (!confirm(`선택한 ${checked.size}건을 완전히 삭제할까요? 이 작업은 되돌릴 수 없습니다.`)) return
    removeShippedOrdersByIds(Array.from(checked))
    setAllShipped(prev => prev.filter(o => !checked.has(o.id)))
    setChecked(new Set())
  }

  const filtered = useMemo(() => {
    let list = allShipped
    if (!showAllDates && dateFilter) {
      list = list.filter(o => (shippedOrderLocalYmd(o) || o.order_date) === dateFilter)
    }
    const q = search.trim().toLowerCase()
    if (!q) return list
    return list.filter(o =>
      o.order_number.toLowerCase().includes(q) ||
      o.customer_name.toLowerCase().includes(q) ||
      (o.tracking_number ?? '').toLowerCase().includes(q)
    )
  }, [allShipped, search, dateFilter, showAllDates])

  const toggleOne = (id: string) => setChecked(prev => {
    const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n
  })
  const allChecked = filtered.length > 0 && filtered.every(o => checked.has(o.id))
  const toggleAll  = () => {
    if (allChecked) setChecked(prev => { const n = new Set(prev); filtered.forEach(o => n.delete(o.id)); return n })
    else            setChecked(prev => { const n = new Set(prev); filtered.forEach(o => n.add(o.id)); return n })
  }

  const mallCounts = useMemo(() => {
    const c: Record<string, number> = {}
    allShipped.forEach(o => {
      const src = String(o.extra_data?.['import_source'] ?? o.channel)
      c[src] = (c[src] ?? 0) + 1
    })
    return c
  }, [allShipped])

  const handleDownload = async (mallId: DownloadMallId, mallLabel: string) => {
    setDownloading(mallId)
    try {
      if (mallId === 'marketplus') {
        downloadMarketPlusInvoice(allShipped)
      } else if (mallId === 'gsshop') {
        downloadGSShopInvoice(allShipped)
      } else if (mallId === 'jasondeal') {
        downloadJasonDealInvoice(allShipped)
      } else {
        await downloadMallInvoice(mallId, mallLabel, allShipped)
      }
    } finally {
      setTimeout(() => setDownloading(null), 800)
    }
  }

  return (
    <div style={{ maxWidth: 1080, margin: '0 auto' }}>

      {/* KPI */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,1fr)', gap: 12, marginBottom: 20 }}>
        {[
          { label: '전송 대기 주문', value: allShipped.length,   color: '#7c3aed', bg: '#f5f3ff' },
          { label: '현재 필터 건수', value: filtered.length,     color: '#2563eb', bg: '#eff6ff' },
        ].map(k => (
          <div key={k.label} className="pm-card" style={{ padding: '16px 20px', display: 'flex', alignItems: 'center', gap: 14 }}>
            <div style={{ width: 40, height: 40, borderRadius: 12, background: k.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Send size={18} style={{ color: k.color }} />
            </div>
            <div>
              <p style={{ fontSize: '24px', fontWeight: 900, color: '#0f172a', lineHeight: 1 }}>{k.value}</p>
              <p style={{ fontSize: '11.5px', color: k.color, fontWeight: 800, marginTop: 3 }}>{k.label}</p>
            </div>
          </div>
        ))}
      </div>

      {/* 쇼핑몰별 파일 다운로드 */}
      <div className="pm-card" style={{ padding: '16px 20px', marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
          <FileDown size={15} style={{ color: '#475569' }} />
          <span style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>쇼핑몰별 송장 파일 다운로드</span>
          <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>· 배송처리된 주문 기준</span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {DOWNLOAD_MALLS.map(mall => {
            const count = mallCounts[mall.id === 'marketplus' ? 'marketplus' : mall.label] ?? 0
            const isLoading = downloading === mall.id
            return (
              <button key={mall.id} onClick={() => handleDownload(mall.id, mall.label)} disabled={isLoading}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 18px', borderRadius: 12, border: `1.5px solid ${mall.color}30`, background: isLoading ? `${mall.color}08` : mall.bg, cursor: isLoading ? 'not-allowed' : 'pointer', transition: 'all 150ms ease', opacity: isLoading ? 0.7 : 1 }}
                onMouseEnter={e => { if (!isLoading) e.currentTarget.style.background = `${mall.color}15` }}
                onMouseLeave={e => { if (!isLoading) e.currentTarget.style.background = mall.bg }}
              >
                <div style={{ width: 32, height: 32, borderRadius: 9, background: `${mall.color}20`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Download size={14} style={{ color: mall.color }} />
                </div>
                <div style={{ textAlign: 'left' }}>
                  <p style={{ fontSize: '13px', fontWeight: 800, color: mall.color, margin: 0 }}>{mall.label}</p>
                  <p style={{ fontSize: '11px', color: '#94a3b8', marginTop: 2 }}>{count > 0 ? `${count}건 대기` : '주문 없음'}</p>
                </div>
              </button>
            )
          })}
        </div>
      </div>

      {/* 검색 + 날짜 네비 */}
      <div className="pm-card" style={{ padding: '10px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Search size={14} style={{ color: '#94a3b8', flexShrink: 0 }} />
        <input value={search} onChange={e => setSearch(e.target.value)}
          placeholder="주문번호 · 수취인 · 운송장번호 검색..."
          style={{ flex: 1, height: 34, fontSize: '13px', border: 'none', outline: 'none', background: 'transparent', minWidth: 140 }}
        />

        {/* 날짜 네비게이션 */}
        {!showAllDates && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button onClick={() => setDateFilter(d => shiftDate(d, -1))}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1.5px solid #e2e8f0', background: '#fff', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <ChevronLeft size={14} />
            </button>
            <div style={{ padding: '4px 12px', borderRadius: 8, background: dateFilter === today ? '#eff6ff' : '#f8fafc', border: `1px solid ${dateFilter === today ? '#bfdbfe' : '#e2e8f0'}`, minWidth: 170, textAlign: 'center' }}>
              <span style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>{fmtDateKo(dateFilter)}</span>
              {dateFilter === today && <span style={{ fontSize: '10px', fontWeight: 900, color: '#2563eb', background: '#dbeafe', padding: '1px 6px', borderRadius: 20, marginLeft: 6 }}>TODAY</span>}
            </div>
            <button onClick={() => setDateFilter(d => shiftDate(d, 1))}
              disabled={dateFilter >= today}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1.5px solid #e2e8f0', background: '#fff', cursor: dateFilter >= today ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: dateFilter >= today ? 0.4 : 1 }}>
              <ChevronRight size={14} />
            </button>
          </div>
        )}
        <button onClick={() => setShowAllDates(v => !v)}
          style={{ padding: '4px 10px', borderRadius: 7, background: showAllDates ? '#1e293b' : '#f1f5f9', color: showAllDates ? '#fff' : '#64748b', border: 'none', fontSize: '12px', fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}>
          {showAllDates ? '날짜별' : '전체'}
        </button>

        {checked.size > 0 && (
          <>
            <span style={{ fontSize: '12px', fontWeight: 800, color: '#2563eb', background: '#eff6ff', padding: '5px 10px', borderRadius: 8 }}>
              {checked.size}건 선택
            </span>
            <button
              onClick={handleMoveCheckedToHistory}
              style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '5px 12px', background: '#7c3aed', color: '#fff', border: 'none', borderRadius: 8, fontSize: '12px', fontWeight: 800, cursor: 'pointer' }}>
              <ArrowRight size={13} /> 선택 항목 출고내역으로 이동
            </button>
            <button
              onClick={handleDeleteChecked}
              style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '5px 12px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, fontSize: '12px', fontWeight: 800, cursor: 'pointer' }}>
              <Trash2 size={13} /> 선택 항목 삭제
            </button>
          </>
        )}
      </div>

      {/* 주문 목록 */}
      <div className="pm-card" style={{ overflow: 'hidden' }}>
        <div style={{ padding: '12px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 8 }}>
          <Truck size={15} style={{ color: '#64748b' }} />
          <span style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>송장 등록 완료 주문</span>
          <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>({filtered.length}건)</span>
        </div>

        {filtered.length === 0 ? (
          <div style={{ padding: '64px 20px', textAlign: 'center' }}>
            <Package size={40} style={{ margin: '0 auto 14px', opacity: 0.15, display: 'block' }} />
            <p style={{ fontSize: '14px', fontWeight: 700, color: '#94a3b8' }}>
              {allShipped.length === 0 ? '송장이 등록된 주문이 없습니다' : '검색 결과가 없습니다'}
            </p>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '32px 140px 72px 90px 1fr 160px 90px 100px', gap: 10, padding: '8px 20px', background: '#f8fafc', borderBottom: '1px solid #f1f5f9' }}>
              <span onClick={toggleAll} style={{ cursor: 'pointer', display: 'flex', alignItems: 'center' }}>
                {allChecked ? <CheckSquare size={14} style={{ color: '#2563eb' }} /> : <Square size={14} style={{ color: '#cbd5e1' }} />}
              </span>
              {['주문번호', '날짜', '채널', '상품명', '운송장번호', '수취인', '출고내역이동'].map(h => (
                <span key={h} style={{ fontSize: '10.5px', fontWeight: 900, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
              ))}
            </div>

            {filtered.map(order => {
              const isChk = checked.has(order.id)
              const importSrc = String(order.extra_data?.['import_source'] ?? order.channel)
              const mallDef   = DOWNLOAD_MALLS.find(m => m.id === importSrc || m.label === importSrc)
              return (
                <div key={order.id}
                  style={{ display: 'grid', gridTemplateColumns: '32px 140px 72px 90px 1fr 160px 90px 100px', gap: 10, padding: '11px 20px', borderBottom: '1px solid #f8fafc', alignItems: 'center', background: isChk ? '#eff6ff' : 'transparent', transition: 'background 100ms', cursor: 'pointer' }}
                  onClick={() => toggleOne(order.id)}
                >
                  <span style={{ display: 'flex', alignItems: 'center' }}>
                    {isChk ? <CheckSquare size={14} style={{ color: '#2563eb' }} /> : <Square size={14} style={{ color: '#cbd5e1' }} />}
                  </span>
                  <span style={{ fontSize: '11px', fontWeight: 800, color: '#2563eb', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{order.order_number}</span>
                  <span style={{ fontSize: '11px', color: '#64748b' }}>{shippedOrderLocalYmd(order) || order.order_date}</span>
                  <span style={{ fontSize: '11.5px', fontWeight: 700, color: mallDef?.color ?? '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {mallDef?.label ?? order.channel}
                  </span>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {order.items[0]?.product_name}
                  </span>
                  <span style={{ fontSize: '12px', fontFamily: 'monospace', color: '#334155', fontWeight: 700 }}>{order.tracking_number}</span>
                  <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>{order.customer_name}</span>
                  <button
                    onClick={e => { e.stopPropagation(); handleMoveToHistory(order.id) }}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, padding: '5px 8px', background: '#7c3aed', color: '#fff', border: 'none', borderRadius: 7, fontSize: '11px', fontWeight: 800, cursor: 'pointer', whiteSpace: 'nowrap' }}
                    onMouseEnter={e => { e.currentTarget.style.background = '#6d28d9' }}
                    onMouseLeave={e => { e.currentTarget.style.background = '#7c3aed' }}
                  >
                    <ArrowRight size={11} /> 출고내역
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
