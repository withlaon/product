'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { useRouter } from 'next/navigation'
import {
  ShoppingCart, Calendar, Package, Map, Printer,
  Truck, X, Save, ChevronLeft, ChevronRight,
  BarChart2, ListFilter, CheckSquare, Square,
  ChevronDown, Link2, Link2Off, Search, AlertCircle, Trash2, RefreshCw,
} from 'lucide-react'
import * as XLSX from 'xlsx'
import {
  loadOrders, saveOrders, removeOrdersByIds, upsertOrders, loadMappings, saveMappings,
  saveSelectedForInvoice, STATUS_MAP, makeMappingKey, lookupMapping, splitMappingKey,
  upsertInvoiceQueue,
  loadShippedOrders, saveShippedOrders, ensureOrdersHydrated, cjRecipientName,
  mpToChannel, resolveMappedBarcode, resolvePickInfo, comparePickLoca, autoMatchBarcode,
  cjItemLabel, loadPickProducts, fillMappingFromProducts, canonicalMallProductName,
} from '@/lib/orders'
import type { Order, MappingStore, PickProduct } from '@/lib/orders'
import { idbGet } from '@/lib/local-quota'

/* ─── 내 상품 타입 (상품관리에서 로드) ─────────────────── */
interface MyProductOption {
  name: string
  size: string
  korean_name: string
  barcode?: string
}
interface MyProduct {
  id: string
  code: string
  name: string
  abbr: string
  loca: string
  options: MyProductOption[]
}

const PRODUCTS_CACHE_KEY = 'pm_products_cache_v1'
const PRODUCTS_CACHE_TTL = 10 * 60 * 1000
const FETCH_TIMEOUT = 12000

/** 스테일 캐시 포함 반환 - TTL이 지나도 일단 보여줌 */
function loadMyProductsFromCache(allowStale = true): MyProduct[] {
  try {
    const raw = localStorage.getItem(PRODUCTS_CACHE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { ts?: number; data?: MyProduct[] } | MyProduct[]
    const data = Array.isArray(parsed) ? parsed : parsed?.data
    if (!Array.isArray(data) || data.length === 0) return []
    if (Array.isArray(parsed)) return data
    const isFresh = Date.now() - (parsed.ts ?? 0) < PRODUCTS_CACHE_TTL
    if (isFresh || allowStale) return data
  } catch {}
  return []
}

function saveProductsToCache(data: MyProduct[]) {
  try { localStorage.setItem(PRODUCTS_CACHE_KEY, JSON.stringify({ ts: Date.now(), data })) } catch {}
}

function normOptText(s: string) {
  return s.toLowerCase().replace(/[\s,_\-/]/g, '')
}

/** 주문서 옵션 문구로 내 상품 옵션(바코드)을 찾는다. 옵션이 하나뿐이면 그 바코드를 쓴다. */
function matchOrderOption(opt: string, productOpts: MyProductOption[]): MyProductOption | undefined {
  const pool = productOpts.filter(o => (o.barcode || '').trim())
  const opts = pool.length ? pool : productOpts
  if (opts.length === 0) return undefined
  if (!opt.trim()) return opts.length === 1 ? opts[0] : undefined
  if (opts.length === 1) return opts[0]

  const normOpt = normOptText(opt)
  const exact = opts.find(o => normOptText(o.name) === normOpt)
    ?? opts.find(o => o.korean_name && normOptText(o.korean_name) === normOpt)
  if (exact) return exact

  const colorM = opt.match(/색상\s*[=:]\s*([^,\]\n]+)/i)
  const sizeM  = opt.match(/사이즈\s*[=:]\s*([^,\]\n]+)/i)
  if (colorM) {
    const nc = normOptText(colorM[1])
    const ns = sizeM ? normOptText(sizeM[1]) : null
    if (ns) {
      const cs = opts.find(o =>
        o.korean_name && normOptText(o.korean_name) === nc &&
        normOptText(o.size ?? 'free') === ns
      )
      if (cs) return cs
    }
    const co = opts.find(o => o.korean_name && normOptText(o.korean_name) === nc)
    if (co) return co
  }

  const slashParts = opt.split('/')
  if (slashParts.length >= 2) {
    const nc = normOptText(slashParts[0].trim())
    const ns = normOptText(slashParts[slashParts.length - 1].trim())
    const slashMatch =
      opts.find(o =>
        o.korean_name && normOptText(o.korean_name) === nc &&
        normOptText(o.size ?? 'free') === ns
      ) ??
      opts.find(o =>
        normOptText(o.name) === nc &&
        normOptText(o.size ?? 'free') === ns
      )
    if (slashMatch) return slashMatch
  }

  const colorCandidates = opts.filter(o =>
    o.korean_name && normOptText(o.korean_name).length > 0 &&
    normOpt.includes(normOptText(o.korean_name))
  )
  if (colorCandidates.length === 1) return colorCandidates[0]
  if (colorCandidates.length > 1) {
    const withSize = colorCandidates.find(o => {
      const ns = normOptText(o.size ?? 'free')
      return ns !== 'free' && normOpt.includes(ns)
    })
    if (withSize) return withSize
    return colorCandidates.find(o => normOptText(o.size ?? 'free') === 'free') ?? colorCandidates[0]
  }

  return (
    opts.find(o => normOptText(o.name) !== '' && normOpt.includes(normOptText(o.name))) ??
    opts.find(o => o.korean_name && normOptText(o.korean_name).includes(normOpt))
  )
}

function barcodeOfProduct(product: MyProduct | undefined, orderOption: string, myOptionName?: string): string {
  if (!product) return ''
  if (myOptionName) {
    const named = product.options.find(o => o.name === myOptionName && (o.barcode || '').trim())
    if (named?.barcode) return named.barcode.trim()
  }
  return matchOrderOption(orderOption, product.options)?.barcode?.trim() || ''
}

async function fetchProductsWithTimeout(): Promise<MyProduct[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT)
  try {
    const res = await fetch('/api/pm-products', { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return []
    const json = await res.json() as unknown
    return Array.isArray(json) ? (json as MyProduct[]) : []
  } catch {
    clearTimeout(timer)
    return []
  }
}

/* ─── 상품 검색 콤보박스 컴포넌트 ──────────────────────── */
function ProductCombobox({
  products,
  value,
  onChange,
}: {
  products: MyProduct[]
  value: string
  onChange: (productId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const selected = products.find(p => p.id === value)
  const filtered = search.trim()
    ? products.filter(p =>
        p.name.toLowerCase().includes(search.toLowerCase()) ||
        p.code.toLowerCase().includes(search.toLowerCase()) ||
        p.abbr.toLowerCase().includes(search.toLowerCase())
      )
    : products

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false); setSearch('')
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  useEffect(() => {
    if (open) setTimeout(() => searchRef.current?.focus(), 30)
  }, [open])

  return (
    <div ref={wrapRef} style={{ position: 'relative', width: '100%' }}>
      <div
        onClick={() => setOpen(v => !v)}
        style={{
          height: 34, borderRadius: 8, border: `1.5px solid ${open ? '#2563eb' : '#e2e8f0'}`,
          padding: '0 10px', fontSize: '12px', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4,
          background: 'white', transition: 'border-color 150ms',
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, color: selected ? '#0f172a' : '#94a3b8', fontWeight: selected ? 700 : 400, fontSize: '11.5px' }}>
          {selected ? `[${selected.code}] ${selected.name}` : '상품 선택...'}
        </span>
        <ChevronDown size={11} style={{ color: '#94a3b8', flexShrink: 0, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 150ms' }} />
      </div>
      {open && (
        <div style={{ position: 'absolute', top: 'calc(100% + 3px)', left: 0, right: 0, background: 'white', border: '1.5px solid #e2e8f0', borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,0.14)', zIndex: 50, overflow: 'hidden' }}>
          <div style={{ padding: '6px 8px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Search size={12} style={{ color: '#94a3b8', flexShrink: 0 }} />
            <input ref={searchRef} value={search} onChange={e => setSearch(e.target.value)}
              placeholder="상품명·코드 검색..."
              style={{ flex: 1, border: 'none', outline: 'none', fontSize: '12px', background: 'transparent' }}
            />
          </div>
          <div style={{ maxHeight: 180, overflowY: 'auto' }}>
            {value && (
              <div onClick={() => { onChange(''); setOpen(false); setSearch('') }}
                style={{ padding: '7px 10px', cursor: 'pointer', fontSize: '11.5px', color: '#dc2626', borderBottom: '1px solid #f8fafc', display: 'flex', alignItems: 'center', gap: 5 }}
                onMouseEnter={e => (e.currentTarget.style.background = '#fef2f2')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
              >
                <Link2Off size={11} /> 연결 해제
              </div>
            )}
            {filtered.length === 0 ? (
              <div style={{ padding: '14px 10px', fontSize: '12px', color: '#94a3b8', textAlign: 'center' }}>상품이 없습니다</div>
            ) : filtered.map(p => (
              <div key={p.id} onClick={() => { onChange(p.id); setOpen(false); setSearch('') }}
                style={{ padding: '7px 10px', cursor: 'pointer', borderBottom: '1px solid #f8fafc', background: p.id === value ? '#eff6ff' : 'transparent', transition: 'background 80ms' }}
                onMouseEnter={e => { if (p.id !== value) e.currentTarget.style.background = '#f8fafc' }}
                onMouseLeave={e => { if (p.id !== value) e.currentTarget.style.background = 'transparent' }}
              >
                <span style={{ fontFamily: 'monospace', fontSize: '11px', fontWeight: 800, color: '#2563eb', marginRight: 6 }}>[{p.code}]</span>
                <span style={{ fontSize: '12px', fontWeight: p.id === value ? 800 : 600, color: '#0f172a' }}>{p.name}</span>
                {p.abbr && <span style={{ fontSize: '10.5px', color: '#94a3b8', marginLeft: 5 }}>· {p.abbr}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── 하위 호환 re-export (product-edit-transfer가 import 함) ── */
export { loadOrders, saveOrders } from '@/lib/orders'
export { ORDERS_KEY } from '@/lib/orders'
export type { Order } from '@/lib/orders'

/* ─── 유틸 ──────────────────────────────────────────────── */
function getToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 쇼핑몰 ID → 라벨 */
function mallIdToLabel(mallId: string): string {
  const map: Record<string, string> = {
    marketplus: '마켓플러스', tossshopping: '토스쇼핑', gsshop: '지에스샵',
    jasondeal: '제이슨딜', always: '올웨이즈', ohouse: '오늘의집', direct: '직접등록',
  }
  return map[mallId] ?? mallId
}

/**
 * per-mall 개별 저장소(order_reg_v1_{mall}_{date})에서 해당 날짜의
 * 모든 쇼핑몰 주문을 직접 읽어서 Order[] 형태로 반환.
 * 각 키마다 독립적으로 try/catch 처리하여 일부 키 오류 시에도 계속 진행.
 */
function loadOrdersFromPerMallStorage(date: string): Order[] {
  const result: Order[] = []
  let length = 0
  try { length = localStorage.length } catch { return result }

  // 먼저 대상 키 목록 수집 (반복 중 localStorage 변경 방지)
  const targetKeys: string[] = []
  for (let i = 0; i < length; i++) {
    try {
      const key = localStorage.key(i)
      if (key && key.startsWith('order_reg_v1_') && key.endsWith('_' + date)) {
        targetKeys.push(key)
      }
    } catch { /* ignore */ }
  }

  for (const key of targetKeys) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) continue
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dayData = JSON.parse(raw) as { mall: string; date: string; orders: any[]; uploaded_at?: string }
      if (!Array.isArray(dayData.orders)) continue
      const mallLabel = mallIdToLabel(dayData.mall ?? '')
      for (const o of dayData.orders) {
        try {
          const importSrc = String(o.extra_data?.import_source ?? '')
          // 마켓플러스: 주문서 A열 주문경로(매출경로 필드에 정규화 저장됨)가 쇼핑몰 이름
          const channel = importSrc === 'marketplus'
            ? (mpToChannel(String(o.extra_data?.['매출경로'] ?? '').trim()) || mallLabel)
            : mallLabel
          result.push({
            id:               String(o.id ?? `${Date.now()}-${Math.random()}`),
            order_date:       date,
            order_number:     o.order_number ?? '',
            channel,
            customer_name:    o.customer_name ?? '-',
            customer_phone:   o.customer_phone ?? '',
            shipping_address: o.shipping_address ?? '',
            items:            Array.isArray(o.items) ? o.items : [],
            total_amount:     Number(o.total_amount ?? 0),
            status:           o.status ?? 'pending',
            tracking_number:  undefined,
            carrier:          undefined,
            memo:             o.memo ?? '',
            uploaded_at:      dayData.uploaded_at ?? '',
            extra_data:       o.extra_data ?? {},
          })
        } catch { /* skip individual order parse error */ }
      }
    } catch { /* skip key parse error, continue to next key */ }
  }
  return result
}

/**
 * pm_orders_v1(모든 날짜) + per-mall 저장소(오늘) 합산.
 * pm_orders_v1을 1차 소스로, per-mall 저장소를 보조 소스로 사용.
 * ID 기준 중복 제거.
 */
function loadAllOrders(): Order[] {
  const today        = getToday()
  const mainOrders   = loadOrders()              // pm_orders_v1 - 1차 소스
  const perMallToday = loadOrdersFromPerMallStorage(today)  // per-mall - 보조 소스

  // pm_orders_v1에 있는 ID 집합
  const seenInMain = new Set<string>(mainOrders.map(o => o.id))
  // per-mall에만 있는 오늘 주문 (pm_orders_v1에 아직 반영 안 된 것)
  const perMallOnly = perMallToday.filter(o => !seenInMain.has(o.id))

  return [...mainOrders, ...perMallOnly]
}

const DAY_MALLS = ['marketplus', 'tossshopping', 'gsshop', 'jasondeal', 'always', 'ohouse', 'direct']

/** localStorage에서 빠진 오늘 주문서도 IndexedDB에서 읽어 주문관리 목록에 합친다. */
async function loadTodayOrdersFromDayStores(): Promise<Order[]> {
  const today = getToday()
  const byId: Record<string, Order> = {}
  for (const o of loadOrdersFromPerMallStorage(today)) byId[o.id] = o
  await Promise.all(DAY_MALLS.map(async mall => {
    const day = await idbGet<{ mall?: string; date?: string; orders?: Array<Partial<Order> & { extra_data?: Record<string, unknown> }>; uploaded_at?: string }>(`order_reg_v1_${mall}_${today}`)
    if (!day?.orders?.length) return
    const mallLabel = mallIdToLabel(day.mall || mall)
    for (const o of day.orders) {
      const id = String(o.id ?? '')
      if (!id || byId[id]) continue
      const importSrc = String(o.extra_data?.import_source ?? '')
      const channel = importSrc === 'marketplus'
        ? (mpToChannel(String(o.extra_data?.['매출경로'] ?? '').trim()) || mallLabel)
        : mallLabel
      byId[id] = {
        id,
        order_date: today,
        order_number: o.order_number ?? '',
        channel,
        customer_name: o.customer_name ?? '-',
        customer_phone: o.customer_phone ?? '',
        shipping_address: o.shipping_address ?? '',
        items: Array.isArray(o.items) ? o.items : [],
        total_amount: Number(o.total_amount ?? 0),
        status: o.status ?? 'pending',
        memo: o.memo ?? '',
        uploaded_at: day.uploaded_at ?? '',
        extra_data: o.extra_data ?? {},
      }
    }
  }))
  return Object.values(byId)
}

async function absorbTodayDayOrders(): Promise<void> {
  const dayOrders = await loadTodayOrdersFromDayStores()
  const have = new Set(loadOrders().map(o => o.id))
  const missing = dayOrders.filter(o => !have.has(o.id))
  if (missing.length) await upsertOrders(missing)
}

function addDays(d: string, n: number) {
  const [y, m, day] = d.split('-').map(Number)
  const dt = new Date(y, m - 1, day + n)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

function addMonths(ym: string, n: number) {
  const [y, m] = ym.split('-').map(Number)
  const dt = new Date(y, m - 1 + n, 1)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`
}

function fmtDate(d: string) {
  const [y, m, day] = d.split('-')
  const dow = ['일', '월', '화', '수', '목', '금', '토'][new Date(d + 'T00:00:00').getDay()]
  return `${y}년 ${parseInt(m)}월 ${parseInt(day)}일 (${dow})`
}

function fmtMonth(ym: string) {
  const [y, m] = ym.split('-')
  return `${y}년 ${parseInt(m)}월`
}

/* ─── 색상명 → CSS 색상 ───────────────────────────────────── */
const COLOR_CSS_MAP: Record<string, string> = {
  '블랙': '#111827',   '화이트': '#9ca3af',  '레드': '#dc2626',
  '블루': '#2563eb',   '그린': '#16a34a',    '옐로우': '#ca8a04',
  '핑크': '#db2777',   '퍼플': '#7c3aed',    '오렌지': '#ea580c',
  '그레이': '#6b7280', '네이비': '#1e3a8a',  '베이지': '#a16207',
  '아이보리': '#78716c','브라운': '#92400e',  '카키': '#4d7c0f',
  '민트': '#0d9488',   '라벤더': '#8b5cf6',  '골드': '#b45309',
  '실버': '#71717a',   '샴페인': '#a16207',
}
/* 합포장 그룹용 글씨 색상 팔레트 */
const DUP_NAME_COLORS = [
  '#1d4ed8','#dc2626','#7c3aed','#059669','#d97706','#c2410c','#0369a1','#9333ea',
]

/* ─── 피킹리스트 출력 ─────────────────────────────────────── */
function printPickingList(orders: Order[], mappings: MappingStore, liveProducts: MyProduct[] = []) {
  interface PickRow {
    order_number: string
    customer_name: string
    shipping_address: string
    abbreviation: string
    color: string
    size: string
    quantity: number
    loca: string
    sku: string
  }

  // 상품 데이터: 컴포넌트에 이미 로드된 최신 상품(liveProducts) 우선, 없으면 로컬캐시로 보완
  let productCache: PickProduct[] = liveProducts
  if (productCache.length === 0) {
    try {
      const raw = localStorage.getItem('pm_products_cache_v1')
      if (raw) {
        const { data } = JSON.parse(raw) as { ts: number; data: PickProduct[] }
        if (Array.isArray(data)) productCache = data
      }
    } catch {}
  }

  const rows: PickRow[] = []
  for (const order of orders) {
    for (const item of order.items) {
      // 약어·LOCA·색상·사이즈는 항상 상품관리(LOCA탭 포함)의 실제 상품 데이터를
      // 최우선으로 조회한다 — 매핑에만 있는 값(비어있기 쉬움)에 의존하지 않도록 통일.
      const { abbreviation, loca, color, size } = resolvePickInfo(mappings, item, productCache)

      rows.push({
        order_number:     order.order_number,
        customer_name:    order.customer_name,
        shipping_address: order.shipping_address,
        abbreviation,
        color,
        size,
        quantity: item.quantity,
        loca,
        sku:      resolveMappedBarcode(mappings, item, productCache.map(p => ({ ...p, options: p.options ?? [] }))) || item.sku || '',
      })
    }
  }

  // 피킹(LOCA) 순 정렬 — 자연정렬, LOCA 미배정 항목은 맨 뒤로
  rows.sort((a, b) => comparePickLoca(a.loca, b.loca))

  // 합포장 카운트 (같은 수령인+주소)
  const addrCount: Record<string, number> = {}
  for (const r of rows) {
    const k = `${r.customer_name}||${r.shipping_address}`
    addrCount[k] = (addrCount[k] ?? 0) + 1
  }

  // 합포장 그룹별 수령인 이름 글씨 색상 할당
  const groupColor: Record<string, string> = {}
  let colorIdx = 0
  for (const r of rows) {
    const k = `${r.customer_name}||${r.shipping_address}`
    if (addrCount[k] > 1 && !groupColor[k]) {
      groupColor[k] = DUP_NAME_COLORS[colorIdx % DUP_NAME_COLORS.length]
      colorIdx++
    }
  }

  const today = getToday()
  const trRows = rows.map((r, i) => {
    const k       = `${r.customer_name}||${r.shipping_address}`
    const isDup   = addrCount[k] > 1
    const isQty2  = r.quantity >= 2
    let bg = ''
    if (isDup && isQty2) bg = 'background:#a5f3fc'
    else if (isDup)      bg = 'background:#bae6fd'
    else if (isQty2)     bg = 'background:#fef9c3'

    const nameStyle  = isDup
      ? `color:${groupColor[k]};font-weight:900`
      : 'font-weight:700'
    const qtyStyle   = isQty2
      ? 'text-align:center;font-weight:900;color:#dc2626'
      : 'text-align:center;font-weight:700'

    return `<tr style="${bg}">
      <td style="text-align:center">${i + 1}</td>
      <td><span style="${nameStyle}">${r.customer_name}</span></td>
      <td style="text-align:center;font-family:monospace">${r.loca}</td>
      <td contenteditable="true" style="color:#1e293b;font-weight:700;cursor:text">${r.color}</td>
      <td>${r.abbreviation}</td>
      <td contenteditable="true" style="color:#1e293b;font-weight:700;cursor:text">${r.size}</td>
      <td style="${qtyStyle}">${r.quantity}</td>
    </tr>`
  }).join('')

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<title>피킹리스트 ${today}</title>
<style>
  @page{size:A4 portrait;margin:12mm 10mm}
  *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}
  body{font-family:'Malgun Gothic',sans-serif;margin:0;padding:10px}
  h2{margin:0 0 10px;font-size:16px;font-weight:900}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{border:1px solid #475569;padding:5px 8px;font-weight:700}
  th{background:#1e293b;color:#fff;font-weight:900;text-align:left}
  [contenteditable]{outline:none;border-bottom:1px dashed #cbd5e1}
  [contenteditable]:focus{background:rgba(255,251,235,0.9);border-radius:2px;border-bottom-color:#f59e0b}
  .btn{padding:8px 18px;background:#1e293b;color:white;border:none;border-radius:8px;cursor:pointer;font-size:15px;font-weight:700;margin-bottom:12px}
  @media print{.btn{display:none}body{padding:0}h2{font-size:15px;font-weight:900}[contenteditable]{border-bottom:none}}
</style></head><body>
<h2>📋 피킹리스트 — ${today} (${rows.length}건)</h2>
<button class="btn" onclick="window.print()">🖨 인쇄</button>
<table>
  <thead><tr>
    <th style="width:36px">NO</th>
    <th>수령인</th>
    <th style="width:70px">LOCA</th>
    <th style="width:64px">색상</th>
    <th>상품약어</th>
    <th style="width:52px">사이즈</th>
    <th style="width:46px">수량</th>
  </tr></thead>
  <tbody>${trRows}</tbody>
</table>
</body></html>`

  const w = window.open('', '_blank', 'width=900,height=720')
  if (w) { w.document.write(html); w.document.close() }
}

/* ─── 페이지 ─────────────────────────────────────────────── */
export default function OrdersPage() {
  const router = useRouter()
  const today  = getToday()
  const now    = new Date()
  const curYM  = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

  const [orders, setOrders]         = useState<Order[]>([])
  const [viewMode, setViewMode]     = useState<'monthly' | 'daily'>('daily')
  const [selectedDate, setSelectedDate] = useState(today)
  const [selectedMonth, setSelectedMonth] = useState(curYM)
  const [checked, setChecked]       = useState<Set<string>>(new Set())
  const [mappings, setMappings]     = useState<MappingStore>({})
  const [showMapping, setShowMapping] = useState(false)
  const [draftMappings, setDraftMappings] = useState<MappingStore>({})
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null)
  const [myProducts, setMyProducts]           = useState<MyProduct[]>([])
  const [productsLoading, setProductsLoading] = useState(false)
  const [mappingFilter, setMappingFilter]     = useState<'all' | 'unmapped'>('all')
  const [mappingSearch, setMappingSearch]     = useState('')
  const [autoMapResult, setAutoMapResult]     = useState<{ mapped: number; skipped: number; total: number } | null>(null)
  const [refreshing, setRefreshing]           = useState(false)

  /* 새로고침 핸들러 – 명시적 함수로 분리하여 버튼에서 안정적으로 호출 */
  function handleRefresh() {
    setRefreshing(true)
    void ensureOrdersHydrated().then(async () => {
      await absorbTodayDayOrders()
      setOrders(loadAllOrders())
      setSelectedDate(getToday())
      setTimeout(() => setRefreshing(false), 600)
    })
  }

  useEffect(() => {
    setOrders(loadAllOrders())
    setMappings(loadMappings())
    let cancel = false
    void ensureOrdersHydrated().then(async () => {
      await absorbTodayDayOrders()
      if (!cancel) setOrders(loadAllOrders())
    })

    // 상품 목록을 마운트 시 미리 로드 (스테일 캐시 포함)
    const preFetch = async () => {
      // 스테일 캐시도 즉시 표시
      const stale = loadMyProductsFromCache(true)
      if (stale.length > 0) setMyProducts(stale)

      // 캐시가 만료됐으면 백그라운드에서 신선한 데이터 재로드
      const isFresh = (() => {
        try {
          const raw = localStorage.getItem(PRODUCTS_CACHE_KEY)
          if (!raw) return false
          const { ts } = JSON.parse(raw) as { ts: number }
          return Date.now() - ts < PRODUCTS_CACHE_TTL
        } catch { return false }
      })()

      if (!isFresh) {
        const prods = await fetchProductsWithTimeout()
        if (prods.length > 0) {
          setMyProducts(prods)
          saveProductsToCache(prods)
        }
      }
    }
    preFetch()
    return () => { cancel = true }
  }, [])

  /* 같은 탭 내 주문서등록 → 주문관리 실시간 동기화
     pm_dashboard_refresh: upsertOrders 호출 시 자동 발생
     pm_orders_updated: 주문서등록탭에서 업로드 완료 시 명시적 발생 */
  useEffect(() => {
    const reload = () => {
      void ensureOrdersHydrated().then(async () => {
        await absorbTodayDayOrders()
        setOrders(loadAllOrders())
        setSelectedDate(getToday())
      })
    }
    window.addEventListener('pm_dashboard_refresh', reload)
    window.addEventListener('pm_orders_updated', reload)
    window.addEventListener('storage', reload)
    return () => {
      window.removeEventListener('pm_dashboard_refresh', reload)
      window.removeEventListener('pm_orders_updated', reload)
      window.removeEventListener('storage', reload)
    }
  }, [])

  /* 브라우저 탭 전환 후 복귀 시 최신 주문 재로드 + 날짜 동기화 */
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) {
        void ensureOrdersHydrated().then(async () => {
          await absorbTodayDayOrders()
          setOrders(loadAllOrders())
          setSelectedDate(getToday())
        })
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  /* 출고내역/타 탭에서 매핑 저장 시 같은 탭 주문관리 화면 동기화 */
  useEffect(() => {
    const onMappingSync = () => setMappings(loadMappings())
    window.addEventListener('pm_mapping_updated', onMappingSync)
    return () => window.removeEventListener('pm_mapping_updated', onMappingSync)
  }, [])

  /* 상품 목록이 준비되면 매핑·약어·상품명으로 빠진 바코드를 채워 목록에 바로 보이게 한다. */
  useEffect(() => {
    if (myProducts.length === 0 || orders.length === 0) return
    const maps = loadMappings()
    const nextMaps: MappingStore = { ...maps }
    let mapChanged = false
    let orderChanged = false
    const nextOrders = orders.map(order => ({
      ...order,
      items: order.items.map(item => {
        const abbrHint = String(order.extra_data?.['상품명관리용'] ?? '')
        const key = makeMappingKey(item.product_name, item.option ?? '')
        const filled = fillMappingFromProducts(nextMaps, item.product_name, item.option ?? '', myProducts, abbrHint || nextMaps[key]?.abbreviation)
        if (filled.barcode && nextMaps[key]?.barcode !== filled.barcode) {
          nextMaps[key] = { ...(nextMaps[key] ?? { abbreviation: '', loca: '' }), ...filled }
          mapChanged = true
        }
        const bc = String(filled.barcode ?? '').trim()
          || resolveMappedBarcode(nextMaps, item, myProducts, abbrHint)
        if (bc && (item.sku || '').trim() !== bc) {
          orderChanged = true
          return { ...item, sku: bc }
        }
        return item
      }),
    }))
    if (mapChanged) {
      saveMappings(nextMaps)
      setMappings(loadMappings())
      try { window.dispatchEvent(new CustomEvent('pm_mapping_updated')) } catch { /* ignore */ }
    }
    if (orderChanged) {
      setOrders(nextOrders)
      saveOrders(nextOrders)
    }
  }, [myProducts, orders])

  /* 날짜별 표시 주문 */
  const dailyOrders = useMemo(() =>
    orders
      .filter(o => o.order_date === selectedDate)
      .sort((a, b) => {
        const ch = a.channel.localeCompare(b.channel, 'ko')
        if (ch !== 0) return ch
        const skuA = a.items[0]?.sku ?? ''
        const skuB = b.items[0]?.sku ?? ''
        const sk = skuA.localeCompare(skuB)
        if (sk !== 0) return sk
        const optA = a.items[0]?.option ?? ''
        const optB = b.items[0]?.option ?? ''
        const op = optA.localeCompare(optB, 'ko')
        if (op !== 0) return op
        return (b.items[0]?.unit_price ?? 0) - (a.items[0]?.unit_price ?? 0)
      }),
  [orders, selectedDate])

  /* 월별 표시 주문 (날짜 그룹화) */
  const monthOrders = useMemo(() =>
    orders.filter(o => o.order_date.startsWith(selectedMonth))
      .sort((a, b) => a.order_date.localeCompare(b.order_date) || a.channel.localeCompare(b.channel, 'ko')),
  [orders, selectedMonth])

  const monthGrouped = useMemo(() => {
    const g: Record<string, Order[]> = {}
    monthOrders.forEach(o => { (g[o.order_date] ??= []).push(o) })
    return g
  }, [monthOrders])

  const displayOrders = viewMode === 'daily' ? dailyOrders : monthOrders

  /* 오늘 날짜 기준 쇼핑몰(채널)별 건수 — 특정 몰이 누락되는지 즉시 확인 가능 */
  const todayChannelCounts = useMemo(() => {
    const g: Record<string, number> = {}
    orders.filter(o => o.order_date === today).forEach(o => {
      const ch = o.channel || '기타'
      g[ch] = (g[ch] ?? 0) + 1
    })
    return Object.entries(g).sort((a, b) => b[1] - a[1])
  }, [orders, today])

  /* 매핑 모달용 - useMemo로 렌더 분리 */
  const mappingAllEntries = useMemo(() => Object.entries(draftMappings), [draftMappings])
  // ⚠️ product_id만 있고 barcode가 비어있는 "반쪽 매핑" 상태는 완료로 취급하지 않는다.
  // (예전에는 product_id만 있으면 매핑완료로 표시되어, 바코드가 실제로는 비어있는데도
  //  사용자가 완료된 것으로 오인하는 문제가 있었음)
  const mappingMappedCount = useMemo(() => mappingAllEntries.filter(([, m]) => !!m.product_id && !!m.barcode).length, [mappingAllEntries])
  const mappingFilteredEntries = useMemo(() => {
    const searchLower = mappingSearch.toLowerCase()
    return mappingAllEntries.filter(([key, m]) => {
      if (mappingFilter === 'unmapped' && m.product_id && m.barcode) return false
      if (searchLower) {
        const [productName, option] = splitMappingKey(key)
        if (!productName.toLowerCase().includes(searchLower) && !option.toLowerCase().includes(searchLower)) return false
      }
      return true
    })
  }, [mappingAllEntries, mappingFilter, mappingSearch])

  /* 전체 선택 */
  const allChecked = displayOrders.length > 0 && displayOrders.every(o => checked.has(o.id))
  const toggleAll = () => {
    if (allChecked) {
      setChecked(prev => { const n = new Set(prev); displayOrders.forEach(o => n.delete(o.id)); return n })
    } else {
      setChecked(prev => { const n = new Set(prev); displayOrders.forEach(o => n.add(o.id)); return n })
    }
  }
  const toggleOne = (id: string) => setChecked(prev => {
    const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n
  })

  /* 매핑 모달 열기 - 즉시 표시, 상품은 백그라운드 로드 */
  const openMapping = () => {
    // 선택된 주문이 있으면 그것만, 없으면 당일 주문 전체 대상
    const targetOrders = checked.size > 0
      ? orders.filter(o => checked.has(o.id))
      : orders.filter(o => o.order_date === today)
    const keySet: Record<string, boolean> = {}
    targetOrders
      .forEach(o => {
        o.items.forEach(i => {
          const key = makeMappingKey(i.product_name, i.option ?? '')
          keySet[key] = true
        })
      })
    const latestMaps = loadMappings()
    const draft: MappingStore = {}
    Object.keys(keySet).forEach(key => {
      const [productName, option] = splitMappingKey(key)
      if (latestMaps[key]) {
        draft[key] = latestMaps[key]
      } else {
        // 정확 키 미일치 시: 같은 주문서 상품명으로 이전에 수동 매핑된 항목 검색 → 상품 기본 정보 자동 적용
        const fallback = Object.entries(latestMaps).find(([k, v]) => {
          if (!v.product_id) return false
          const [pn] = splitMappingKey(k)
          return pn === productName || canonicalMallProductName(pn) === canonicalMallProductName(productName)
        })?.[1]
        if (fallback) {
          draft[key] = {
            abbreviation: fallback.abbreviation || '',
            loca: fallback.loca || '',
            product_id: fallback.product_id,
            product_code: fallback.product_code,
            my_product_name: fallback.my_product_name,
          }
        } else {
          draft[key] = latestMaps[key] ?? { abbreviation: '', loca: '' }
        }
      }
      if (!draft[key]?.barcode && myProducts.length > 0) {
        draft[key] = fillMappingFromProducts(latestMaps, productName, option, myProducts, draft[key]?.abbreviation)
      }
    })
    setDraftMappings(draft)
    setMappings(latestMaps)
    setMappingFilter('all')
    setMappingSearch('')
    setAutoMapResult(null)
    setShowMapping(true)   // 즉시 모달 표시

    // 상품이 없으면 백그라운드에서 로드
    if (myProducts.length === 0) {
      setProductsLoading(true)
      ;(async () => {
        const cached = loadMyProductsFromCache(true)
        if (cached.length > 0) {
          setMyProducts(cached)
          setProductsLoading(false)
          return
        }
        const prods = await fetchProductsWithTimeout()
        if (prods.length > 0) {
          setMyProducts(prods)
          saveProductsToCache(prods)
        }
        setProductsLoading(false)
      })()
    }
  }

  /* ── 자동매핑 ───────────────────────────────────────────── */
  const handleAutoMap = () => {
    if (myProducts.length === 0) return

    let mapped = 0
    let skipped = 0
    const total = Object.keys(draftMappings).length

    const normalize = (s: string) => canonicalMallProductName(s).toLowerCase().replace(/[\s,_\-\[\]]/g, '')

    const matchOption = matchOrderOption

    const matchProduct = (productName: string): MyProduct | undefined => {
      const names = [productName, canonicalMallProductName(productName)]
      for (const raw of names) {
        const norm = normalize(raw)
        if (!norm) continue
        const hit =
          myProducts.find(p => normalize(p.name) === norm) ??
          myProducts.find(p => p.abbr && normalize(p.abbr) === norm) ??
          myProducts.find(p => normalize(p.name).includes(norm) && norm.length >= 4) ??
          myProducts.find(p => norm.includes(normalize(p.name)) && normalize(p.name).length >= 4) ??
          myProducts.find(p => p.abbr && norm.includes(normalize(p.abbr)) && normalize(p.abbr).length >= 2)
        if (hit) return hit
      }
      return undefined
    }

    // 정형 규칙(matchOption)으로 옵션을 못 찾았을 때 쓰는 2차 보완 매칭.
    // lib/orders.ts의 공용 퍼지 매칭(색상/사이즈 텍스트 유사도 기반)으로 전체 상품 중에서
    // 바코드를 추정한다 — 몰마다 옵션 텍스트 표기 방식이 달라 정형 규칙이 못 잡는 경우를 보완.
    const findOptionByFuzzyBarcode = (barcode: string): { product: MyProduct; option: MyProductOption } | undefined => {
      for (const pr of myProducts) {
        const fopt = pr.options.find(o => o.barcode === barcode)
        if (fopt) return { product: pr, option: fopt }
      }
      return undefined
    }

    const newDraft = { ...draftMappings }
    Object.entries(newDraft).forEach(([key, m]) => {
      const [productName, option] = splitMappingKey(key)

      // product_id는 있지만 barcode가 없는 항목: 옵션 매칭만 보완 (상품명 기준 자동 적용된 항목)
      if (m.product_id && !m.barcode) {
        const p = myProducts.find(pr => pr.id === m.product_id)
        if (p && option) {
          let matchedOpt = matchOption(option, p.options)
          if (!matchedOpt) {
            const fuzzy = autoMatchBarcode(productName, option, [p])
            if (fuzzy) matchedOpt = p.options.find(o => o.barcode === fuzzy.barcode)
          }
          if (matchedOpt) {
            newDraft[key] = {
              ...m,
              my_option_name: matchedOpt.name,
              barcode: matchedOpt.barcode,
              abbreviation: m.abbreviation || p.abbr || '',
              loca: m.loca || p.loca || '',
            }
            mapped++
          } else {
            skipped++
          }
        } else {
          skipped++
        }
        return
      }

      // 이미 완전히 연결된 항목은 건너뜀 (수동 저장된 매핑 보존)
      if (m.product_id) { skipped++; return }

      const p = matchProduct(productName)
      if (!p) {
        // 상품명 기준 매칭이 완전히 실패한 경우 → 전체 상품 대상 퍼지 매칭으로 마지막 시도
        const fuzzy = option ? autoMatchBarcode(productName, option, myProducts) : null
        const found = fuzzy ? findOptionByFuzzyBarcode(fuzzy.barcode) : undefined
        if (found) {
          newDraft[key] = {
            ...m,
            product_id:      found.product.id,
            product_code:    found.product.code,
            my_product_name: found.product.name,
            my_option_name:  found.option.name,
            barcode:         found.option.barcode,
            abbreviation:    m.abbreviation || found.product.abbr || '',
            loca:            m.loca || found.product.loca || '',
          }
          mapped++
        } else {
          skipped++
        }
        return
      }

      let matchedOpt = option ? matchOption(option, p.options) : undefined
      if (!matchedOpt && option) {
        const fuzzy = autoMatchBarcode(productName, option, [p])
        if (fuzzy) matchedOpt = p.options.find(o => o.barcode === fuzzy.barcode)
      }

      newDraft[key] = {
        ...m,
        product_id:      p.id,
        product_code:    p.code,
        my_product_name: p.name,
        my_option_name:  matchedOpt?.name,
        barcode:         matchedOpt?.barcode,
        abbreviation:    m.abbreviation || p.abbr || '',
        loca:            m.loca || p.loca || '',
      }
      if (matchedOpt?.barcode) mapped++
      else skipped++
    })

    setDraftMappings(newDraft)
    setAutoMapResult({ mapped, skipped, total })
  }

  /* 매핑에서 내 상품 선택 시 */
  const handleProductSelect = (key: string, productId: string) => {
    if (!productId) {
      setDraftMappings(prev => ({
        ...prev,
        [key]: {
          ...prev[key],
          product_id: undefined,
          product_code: undefined,
          my_product_name: undefined,
          my_option_name: undefined,
          barcode: undefined,
        },
      }))
      return
    }
    const p = myProducts.find(p => p.id === productId)
    if (!p) return
    const [, orderOption] = splitMappingKey(key)
    const matched = matchOrderOption(orderOption, p.options)
    setDraftMappings(prev => ({
      ...prev,
      [key]: {
        ...prev[key],
        product_id: p.id,
        product_code: p.code,
        my_product_name: p.name,
        my_option_name: matched?.name,
        barcode: matched?.barcode,
        abbreviation: p.abbr || prev[key].abbreviation,
        loca: p.loca || prev[key].loca,
      },
    }))
  }

  /* 매핑에서 옵션 선택 시 (바코드 자동 채움) — 인덱스 기반으로 의류 중복 name 문제 해결 */
  const handleOptionSelect = (key: string, optIdxStr: string) => {
    const m = draftMappings[key]
    const product = myProducts.find(p => p.id === m?.product_id)
    const idx = parseInt(optIdxStr, 10)
    const opt = !isNaN(idx) && product ? product.options[idx] : undefined
    setDraftMappings(prev => ({
      ...prev,
      [key]: { ...prev[key], my_option_name: opt?.name ?? '', barcode: opt?.barcode ?? prev[key].barcode },
    }))
  }

  const saveMapping = () => {
    // 저장 직전 한 번 더 바코드 자동 보완. 옵션이 하나인 상품은 그 바코드를 바로 쓴다.
    const finalDraft: MappingStore = { ...draftMappings }
    Object.entries(finalDraft).forEach(([key, m]) => {
      const [productName, option] = splitMappingKey(key)
      if (m.barcode) return
      if (m.product_id) {
        const p = myProducts.find(pr => pr.id === m.product_id)
        const bc = barcodeOfProduct(p, option, m.my_option_name)
        if (bc && p) {
          const opt = p.options.find(o => (o.barcode || '').trim() === bc)
          finalDraft[key] = { ...m, my_option_name: opt?.name ?? m.my_option_name, barcode: bc }
          return
        }
      }
      finalDraft[key] = fillMappingFromProducts({ ...loadMappings(), ...finalDraft }, productName, option, myProducts, m.abbreviation)
    })

    // ⚠️ draftMappings 는 매핑 모달을 열 때 대상 주문(오늘/선택분)의 키만 담고 있어
    //    그대로 저장하면 다른 날짜에 등록된 상품들의 기존 매핑(바코드 포함)이 전부
    //    사라지는 심각한 버그가 있었음 → 항상 최신 전체 매핑에 병합 저장한다.
    const merged: MappingStore = { ...loadMappings(), ...finalDraft }
    saveMappings(merged)
    const savedMaps = loadMappings()
    setMappings(savedMaps)

    // 매핑 저장 시 pm_shipped_orders_v1의 item.sku도 바코드로 업데이트
    // → 출고내역 탭에서 바코드가 즉시 반영되도록
    const shippedOrders = loadShippedOrders()
    const updatedShipped = shippedOrders.map(order => ({
      ...order,
      items: order.items.map(item => {
        const mapping = lookupMapping(savedMaps, item.product_name, item.option)
        const bc = mapping?.barcode || resolveMappedBarcode(savedMaps, item, myProducts)
        if (bc) {
          return { ...item, sku: bc }
        }
        return item
      }),
    }))
    saveShippedOrders(updatedShipped)

    // 주문관리 목록의 바코드칸은 매핑 바코드를 우선 보여주고, 없으면 item.sku 를 본다.
    // 매핑 완료 즉시 같은 상품명의 주문에도 sku 를 바코드로 남긴다.
    const nextOrders = orders.map(order => ({
      ...order,
      items: order.items.map(item => {
        const bc = resolveMappedBarcode(savedMaps, item, myProducts, String(order.extra_data?.['상품명관리용'] ?? ''))
        if (!bc || (item.sku || '').trim() === bc) return item
        return { ...item, sku: bc }
      }),
    }))
    setOrders(nextOrders)
    saveOrders(nextOrders)

    try { window.dispatchEvent(new CustomEvent('pm_mapping_updated')) } catch { /* ignore */ }
    setShowMapping(false)

    // 그래도 바코드를 못 찾은 품목은 명확히 알려준다 (조용히 누락되는 것 방지)
    const unresolvedNames = [...new Set(
      Object.entries(finalDraft).filter(([, m]) => !m.barcode).map(([key]) => splitMappingKey(key)[0])
    )]
    if (unresolvedNames.length > 0) {
      alert(
        `⚠️ ${unresolvedNames.length}개 상품은 바코드를 자동으로 찾지 못해 매핑이 완료되지 않았습니다.\n` +
        `"매핑하기" 창에서 해당 상품의 "내 상품 연결"·"내 옵션 선택"을 직접 지정해주세요.\n\n` +
        unresolvedNames.slice(0, 8).join(', ') + (unresolvedNames.length > 8 ? ' 등' : '')
      )
    }
  }

  /* 피킹리스트 출력 */
  const handlePickingList = () => {
    const targets = checked.size > 0
      ? orders.filter(o => checked.has(o.id))
      : displayOrders
    if (targets.length === 0) return alert('출력할 주문이 없습니다.')
    printPickingList(targets, mappings, myProducts)
  }

  /* 선택 주문 삭제 */
  const handleDeleteChecked = () => {
    if (checked.size === 0) return
    if (!confirm(`선택된 ${checked.size}건을 주문목록에서 삭제하시겠습니까?`)) return
    removeOrdersByIds([...checked])
    setOrders(prev => prev.filter(o => !checked.has(o.id)))
    setChecked(new Set())
  }

  /* 송장등록으로 이동 */
  const goToInvoice = () => {
    const targets = checked.size > 0
      ? Array.from(checked)
      : displayOrders.map(o => o.id)
    if (targets.length === 0) return alert('이동할 주문을 선택하세요.')
    saveSelectedForInvoice(targets)
    router.push('/product-edit-transfer/print')
  }

  /* CJ 송장출력 파일 다운로드 → 확인 후 송장출력/등록 탭으로 이동 */
  const handleCJInvoiceDownload = () => {
    const targets = checked.size > 0
      ? orders.filter(o => checked.has(o.id))
      : displayOrders
    if (targets.length === 0) return alert('다운로드할 주문이 없습니다.')
    if (!confirm(`선택된 ${targets.length}건의 CJ 송장출력 파일을 다운로드하고\n해당 주문을 송장출력/등록 탭으로 이동하시겠습니까?`)) return

    const now = new Date()
    const dateStr = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`

    const SENDER_NAME    = '위드라온'
    const SENDER_PHONE   = '070-8949-7469'
    const SENDER_ADDRESS = '경기도 부천시 소사구 성주로 96, 제일빌딩 5층'

    const header = [
      '보내는분성명','보내는분전화번호','보내는분주소(전체, 분할)',
      '받는분성명','받는분전화번호','받는분주소(전체, 분할)',
      '품목명','내품수량','배송메세지1','고객주문번호','운송장번호',
    ]

    const products = loadPickProducts(myProducts)
    const rows = targets.map(order => {
      const item = order.items[0]
      const itemLabel = cjItemLabel(mappings, item, products)

      return [
        SENDER_NAME,
        SENDER_PHONE,
        SENDER_ADDRESS,
        cjRecipientName(order.customer_name),
        order.customer_phone ?? '',
        order.shipping_address ?? '',
        itemLabel,
        item?.quantity ?? 1,
        order.memo ?? '',
        '',   // 고객주문번호 공란
        '',   // 운송장번호 공란
      ]
    })

    const ws = XLSX.utils.aoa_to_sheet([header, ...rows])
    ws['!cols'] = [
      {wch:12},{wch:15},{wch:40},
      {wch:10},{wch:15},{wch:50},
      {wch:25},{wch:8},{wch:30},{wch:15},{wch:15},
    ]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '송장출력')
    XLSX.writeFile(wb, `CJ송장출력_${dateStr}.xlsx`)

    // 선택 주문을 pm_orders_v1에서 제거하고 pm_invoice_queue_v1로 이동
    const targetIds = new Set(targets.map(o => o.id))
    const remaining = orders.filter(o => !targetIds.has(o.id))
    removeOrdersByIds([...targetIds])
    setOrders(remaining)
    setChecked(new Set())

    upsertInvoiceQueue(targets)

    router.push('/product-edit-transfer/print')
  }

  /* KPI */
  const todayCount   = orders.filter(o => o.order_date === today).length
  const monthCount   = orders.filter(o => o.order_date.startsWith(curYM)).length
  const shippedCount = orders.filter(o => o.status === 'shipped').length

  /* ─── 테이블 행 공통 렌더 ─────────────────────────────── */
  const renderRow = (order: Order) => {
    const st   = STATUS_MAP[order.status] ?? STATUS_MAP.pending
    const item = order.items[0]
    const isChk = checked.has(order.id)
    return (
      <div
        key={order.id}
        style={{
          display: 'grid',
          gridTemplateColumns: '32px 140px 80px 100px 1fr 80px 90px 90px',
          gap: 8, padding: '11px 16px',
          borderBottom: '1px solid #f1f5f9',
          alignItems: 'center',
          background: isChk ? '#eff6ff' : 'transparent',
          transition: 'background 100ms',
          cursor: 'pointer',
        }}
        onClick={() => setSelectedOrder(order)}
      >
        <span
          onClick={e => { e.stopPropagation(); toggleOne(order.id) }}
          style={{ cursor: 'pointer', display: 'flex', alignItems: 'center' }}
        >
          {isChk
            ? <CheckSquare size={15} style={{ color: '#2563eb' }} />
            : <Square size={15} style={{ color: '#cbd5e1' }} />}
        </span>
        <span style={{ fontSize: '11px', fontWeight: 800, color: '#2563eb', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {order.order_number}
        </span>
        <span style={{ fontSize: '12px', fontWeight: 700, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {order.channel}
        </span>
        <div style={{ overflow: 'hidden' }}>
          {item && (() => {
            const m = lookupMapping(mappings, item.product_name, item.option)
            const barcode = resolveMappedBarcode(
              mappings,
              item,
              myProducts,
              String(order.extra_data?.['상품명관리용'] ?? ''),
            ) || '-'
            const abbr = m.abbreviation?.trim()
            return (
              <p data-pm-barcode="1" style={{ fontSize: '11px', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', margin: 0 }}>
                {barcode}
                {abbr && (
                  <span style={{ fontFamily: 'sans-serif', fontWeight: 800, color: '#475569', marginLeft: 5 }}>
                    {abbr}
                  </span>
                )}
              </p>
            )
          })()}
          {!item && (
            <p data-pm-barcode="1" style={{ fontSize: '11px', fontFamily: 'monospace', margin: 0 }}>-</p>
          )}
        </div>
        <div style={{ overflow: 'hidden' }}>
          <p style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item?.product_name}
          </p>
          {item?.option && (
            <p style={{ fontSize: '11px', color: '#94a3b8', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.option}
            </p>
          )}
        </div>
        <span style={{ fontSize: '12px', fontWeight: 700, color: '#475569', textAlign: 'right' }}>
          {item?.unit_price ? item.unit_price.toLocaleString() : '-'}
        </span>
        <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
          {order.customer_name}
        </span>
        <span style={{
          fontSize: '11px', fontWeight: 800,
          color: st.color, background: st.bg,
          padding: '3px 7px', borderRadius: 6, textAlign: 'center', display: 'block',
        }}>
          {st.label}
        </span>
      </div>
    )
  }

  const TableHeader = () => (
    <div style={{
      display: 'grid',
      gridTemplateColumns: '32px 140px 80px 100px 1fr 80px 90px 90px',
      gap: 8, padding: '9px 16px',
      background: '#f8fafc', borderBottom: '1px solid #e2e8f0',
      position: 'sticky', top: 0, zIndex: 1,
    }}>
      <span
        onClick={toggleAll}
        style={{ cursor: 'pointer', display: 'flex', alignItems: 'center' }}
      >
        {allChecked
          ? <CheckSquare size={14} style={{ color: '#2563eb' }} />
          : <Square size={14} style={{ color: '#cbd5e1' }} />}
      </span>
      {['주문번호', '쇼핑몰', '바코드', '상품명/옵션', '판매가', '수취인', '상태'].map(h => (
        <span key={h} style={{ fontSize: '10.5px', fontWeight: 900, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
          {h}
        </span>
      ))}
    </div>
  )

  /* ─── 렌더 ────────────────────────────────────────────── */
  return (
    <div style={{ maxWidth: 1200, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 }}>

      {/* KPI */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 12 }}>
        {[
          { label: '오늘 주문',   value: todayCount,   color: '#2563eb' },
          { label: '이번달 전체', value: monthCount,   color: '#7c3aed' },
          { label: '배송중',      value: shippedCount, color: '#059669' },
        ].map(k => (
          <div key={k.label} className="pm-card" style={{ padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ width: 38, height: 38, borderRadius: 10, background: `${k.color}18`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <ShoppingCart size={17} style={{ color: k.color }} />
            </div>
            <div>
              <p style={{ fontSize: '22px', fontWeight: 900, color: '#0f172a', lineHeight: 1 }}>{k.value}</p>
              <p style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700, marginTop: 3 }}>{k.label}</p>
            </div>
          </div>
        ))}
      </div>

      {/* 새로고침 버튼 + 오늘 쇼핑몰별 건수 (누락 즉시 확인용) – 독립 행으로 분리하여 항상 클릭 가능 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        {todayChannelCounts.length > 0 ? (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {todayChannelCounts.map(([ch, cnt]) => (
              <span key={ch} style={{ fontSize: '11.5px', fontWeight: 800, color: '#334155', background: '#f1f5f9', padding: '5px 10px', borderRadius: 8 }}>
                {ch} <span style={{ color: '#2563eb' }}>{cnt}</span>
              </span>
            ))}
          </div>
        ) : <span />}
        <button
          onClick={handleRefresh}
          disabled={refreshing}
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '8px 18px', background: refreshing ? '#93c5fd' : '#2563eb',
            color: 'white', borderRadius: 10, fontSize: '13px', fontWeight: 800,
            border: 'none', cursor: refreshing ? 'default' : 'pointer',
            boxShadow: '0 2px 8px rgba(37,99,235,0.3)',
            transition: 'background 200ms',
          }}
        >
          <RefreshCw size={14} style={{ animation: refreshing ? 'spin 0.6s linear infinite' : 'none' }} />
          {refreshing ? '로딩 중...' : '주문 새로고침'}
        </button>
      </div>

      {/* 툴바 */}
      <div className="pm-card" style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', overflowX: 'auto' }}>

        {/* 뷰 모드 토글 */}
        <div style={{ display: 'flex', borderRadius: 10, overflow: 'hidden', border: '1px solid #e2e8f0' }}>
          {(['daily', 'monthly'] as const).map(mode => (
            <button
              key={mode}
              onClick={() => setViewMode(mode)}
              style={{
                padding: '7px 14px', fontSize: '12.5px', fontWeight: 800, border: 'none', cursor: 'pointer',
                background: viewMode === mode ? '#1e293b' : 'white',
                color: viewMode === mode ? 'white' : '#64748b',
                display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              {mode === 'daily' ? <><Calendar size={13} />날짜별</> : <><BarChart2 size={13} />월별</>}
            </button>
          ))}
        </div>

        {/* 날짜/월 이동 */}
        {viewMode === 'daily' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button onClick={() => setSelectedDate(d => addDays(d, -1))}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <ChevronLeft size={14} style={{ color: '#64748b' }} />
            </button>
            <span style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', minWidth: 180, textAlign: 'center' }}>
              {fmtDate(selectedDate)}
              {selectedDate === today && <span style={{ fontSize: '10px', background: '#dbeafe', color: '#2563eb', fontWeight: 900, padding: '2px 6px', borderRadius: 20, marginLeft: 6 }}>TODAY</span>}
            </span>
            <button onClick={() => selectedDate < today && setSelectedDate(d => addDays(d, 1))}
              disabled={selectedDate >= today}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid #e2e8f0', background: 'white', cursor: selectedDate < today ? 'pointer' : 'not-allowed', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: selectedDate < today ? 1 : 0.3 }}>
              <ChevronRight size={14} style={{ color: '#64748b' }} />
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button onClick={() => setSelectedMonth(m => addMonths(m, -1))}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <ChevronLeft size={14} style={{ color: '#64748b' }} />
            </button>
            <span style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', minWidth: 120, textAlign: 'center' }}>
              {fmtMonth(selectedMonth)}
            </span>
            <button onClick={() => selectedMonth < curYM && setSelectedMonth(m => addMonths(m, 1))}
              disabled={selectedMonth >= curYM}
              style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid #e2e8f0', background: 'white', cursor: selectedMonth < curYM ? 'pointer' : 'not-allowed', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: selectedMonth < curYM ? 1 : 0.3 }}>
              <ChevronRight size={14} style={{ color: '#64748b' }} />
            </button>
          </div>
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {checked.size > 0 && (
            <>
              <span style={{ fontSize: '12px', fontWeight: 800, color: '#2563eb', background: '#eff6ff', padding: '6px 10px', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
                <CheckSquare size={13} />{checked.size}건 선택
              </span>
              <button
                onClick={handleDeleteChecked}
                style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', background: '#dc2626', color: 'white', borderRadius: 9, fontSize: '12.5px', fontWeight: 800, border: 'none', cursor: 'pointer' }}
              >
                <Trash2 size={13} />선택 삭제
              </button>
            </>
          )}

          {/* 매핑하기 */}
          <button onClick={openMapping} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', background: '#f1f5f9', color: '#475569', borderRadius: 9, fontSize: '12.5px', fontWeight: 800, border: 'none', cursor: 'pointer' }}>
            <Map size={13} />매핑하기
          </button>

          {/* 피킹리스트 출력 */}
          <button onClick={handlePickingList} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', background: '#059669', color: 'white', borderRadius: 9, fontSize: '12.5px', fontWeight: 800, border: 'none', cursor: 'pointer' }}>
            <Printer size={13} />피킹리스트 출력
          </button>

          {/* CJ 송장출력 파일 다운로드 */}
          <button onClick={handleCJInvoiceDownload} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', background: '#7c3aed', color: 'white', borderRadius: 9, fontSize: '12.5px', fontWeight: 800, border: 'none', cursor: 'pointer' }}>
            <Truck size={13} />CJ송장출력 파일
          </button>
        </div>
      </div>

      {/* 주문 목록 */}
      <div className="pm-card" style={{ overflow: 'hidden', flex: 1 }}>
        {viewMode === 'daily' ? (
          <>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 8 }}>
              <ListFilter size={14} style={{ color: '#64748b' }} />
              <span style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
                {fmtDate(selectedDate)} 주문
              </span>
              <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>({dailyOrders.length}건)</span>
              <span style={{ fontSize: '11px', color: '#cbd5e1', marginLeft: 8 }}>
                정렬: 쇼핑몰 → 상품코드 → 옵션 → 판매가↓
              </span>
            </div>
            {dailyOrders.length === 0 ? (
              <EmptyState text="해당 날짜의 주문이 없습니다" sub="주문서등록 탭에서 주문서를 업로드하세요" />
            ) : (
              <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 360px)' }}>
                <TableHeader />
                {dailyOrders.map(renderRow)}
              </div>
            )}
          </>
        ) : (
          <>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 8 }}>
              <BarChart2 size={14} style={{ color: '#64748b' }} />
              <span style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>{fmtMonth(selectedMonth)} 주문</span>
              <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>({monthOrders.length}건)</span>
            </div>
            {monthOrders.length === 0 ? (
              <EmptyState text="해당 월의 주문이 없습니다" sub="주문서등록 탭에서 주문서를 업로드하세요" />
            ) : (
              <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 360px)' }}>
                {Object.entries(monthGrouped)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([date, dayOrders]) => (
                    <div key={date}>
                      <div style={{
                        padding: '8px 16px',
                        background: '#f8fafc', borderBottom: '1px solid #e2e8f0',
                        borderTop: '1px solid #e2e8f0',
                        display: 'flex', alignItems: 'center', gap: 8,
                        position: 'sticky', top: 0, zIndex: 2,
                      }}>
                        <Calendar size={13} style={{ color: '#64748b' }} />
                        <span style={{ fontSize: '12px', fontWeight: 800, color: '#475569' }}>
                          {date === today ? `${fmtDate(date)} ⭐ 오늘` : fmtDate(date)}
                        </span>
                        <span style={{ fontSize: '11px', color: '#94a3b8' }}>{dayOrders.length}건</span>
                      </div>
                      <TableHeader />
                      {dayOrders.map(renderRow)}
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </div>

      {/* ── 매핑 모달 ── */}
      {showMapping && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(2,6,23,0.6)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}
          onClick={() => setShowMapping(false)}
        >
          <div
            style={{ background: 'white', borderRadius: 20, width: '100%', maxWidth: 1200, maxHeight: '90vh', display: 'flex', flexDirection: 'column', boxShadow: '0 32px 80px rgba(0,0,0,0.22)', overflow: 'hidden' }}
            onClick={e => e.stopPropagation()}
          >
            {/* 헤더 */}
            <div style={{ padding: '18px 24px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexShrink: 0 }}>
              <div>
                <h2 style={{ fontSize: '16px', fontWeight: 900, color: '#0f172a', marginBottom: 3 }}>상품 매핑 설정</h2>
                <p style={{ fontSize: '12px', color: '#94a3b8', margin: 0 }}>
                  주문서 상품과 <strong style={{ color: '#2563eb' }}>내 상품</strong>을 연결하면 바코드·약어·LOCA가 자동으로 채워집니다
                  {myProducts.length === 0 && !productsLoading && (
                    <span style={{ color: '#f59e0b', marginLeft: 8 }}><AlertCircle size={12} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 3 }} />상품관리에 상품이 없습니다</span>
                  )}
                </p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                <div style={{ textAlign: 'right' }}>
                  <p style={{ fontSize: '11px', color: '#94a3b8', margin: 0 }}>연결 현황</p>
                  <p style={{ fontSize: '14px', fontWeight: 900, color: '#2563eb', margin: 0 }}>{mappingMappedCount} / {mappingAllEntries.length}</p>
                </div>
                <button onClick={() => setShowMapping(false)} style={{ width: 34, height: 34, borderRadius: 9, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <X size={15} style={{ color: '#94a3b8' }} />
                </button>
              </div>
            </div>

            {/* 툴바 */}
            <div style={{ padding: '10px 24px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, background: '#fafafa', flexWrap: 'wrap' }}>
              {/* 자동매핑 버튼 */}
              <button
                onClick={() => { if (myProducts.length > 0) { setAutoMapResult(null); handleAutoMap() } }}
                disabled={productsLoading && myProducts.length === 0}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6,
                  padding: '6px 14px', borderRadius: 8, fontSize: '12.5px', fontWeight: 800,
                  cursor: (productsLoading && myProducts.length === 0) ? 'not-allowed' : 'pointer',
                  border: 'none',
                  background: (productsLoading && myProducts.length === 0) ? '#e2e8f0' : 'linear-gradient(135deg,#2563eb,#7c3aed)',
                  color: (productsLoading && myProducts.length === 0) ? '#94a3b8' : 'white',
                  boxShadow: myProducts.length > 0 ? '0 2px 8px rgba(37,99,235,0.3)' : 'none',
                  flexShrink: 0,
                }}
              >
                {productsLoading && myProducts.length === 0 ? '⏳ 상품 로딩중...' : '✨ 자동매핑'}
              </button>

              <div style={{ width: 1, height: 20, background: '#e2e8f0', flexShrink: 0 }} />

              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flex: 1, minWidth: 180, maxWidth: 260, border: '1.5px solid #e2e8f0', borderRadius: 9, padding: '0 10px', background: 'white', height: 32 }}>
                <Search size={12} style={{ color: '#94a3b8', flexShrink: 0 }} />
                <input value={mappingSearch} onChange={e => setMappingSearch(e.target.value)}
                  placeholder="주문서 상품명 검색..."
                  style={{ flex: 1, border: 'none', outline: 'none', fontSize: '12px', background: 'transparent' }}
                />
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                {(['all', 'unmapped'] as const).map(f => (
                  <button key={f} onClick={() => setMappingFilter(f)}
                    style={{ padding: '4px 12px', borderRadius: 7, fontSize: '12px', fontWeight: 700, cursor: 'pointer', border: '1.5px solid', borderColor: mappingFilter === f ? '#2563eb' : '#e2e8f0', background: mappingFilter === f ? '#eff6ff' : 'white', color: mappingFilter === f ? '#2563eb' : '#64748b' }}
                  >
                    {f === 'all' ? `전체 (${mappingAllEntries.length})` : `미연결 (${mappingAllEntries.length - mappingMappedCount})`}
                  </button>
                ))}
              </div>
              {productsLoading && <span style={{ fontSize: '12px', color: '#94a3b8' }}>상품 불러오는 중...</span>}
            </div>

            {/* 자동매핑 결과 배너 */}
            {autoMapResult && (
              <div style={{ padding: '10px 24px', borderBottom: '1px solid #f1f5f9', flexShrink: 0, display: 'flex', alignItems: 'center', gap: 10, background: autoMapResult.mapped > 0 ? '#f0fdf4' : '#fffbeb' }}>
                <span style={{ fontSize: '13px', fontWeight: 800, color: autoMapResult.mapped > 0 ? '#16a34a' : '#d97706' }}>
                  {autoMapResult.mapped > 0 ? '✅' : '⚠️'} 자동매핑 결과:
                </span>
                <span style={{ fontSize: '12.5px', color: '#334155', fontWeight: 600 }}>
                  총 {autoMapResult.total}건 중{' '}
                  <strong style={{ color: '#2563eb' }}>{autoMapResult.mapped}건 자동매핑 완료</strong>
                  {autoMapResult.skipped > 0 && `, ${autoMapResult.skipped}건 기존 매핑 유지`}
                  {autoMapResult.total - autoMapResult.mapped - autoMapResult.skipped > 0 &&
                    `, `}<strong style={{ color: '#dc2626' }}>{autoMapResult.total - autoMapResult.mapped - autoMapResult.skipped > 0 ? `${autoMapResult.total - autoMapResult.mapped - autoMapResult.skipped}건 수동 매핑 필요` : ''}</strong>
                </span>
                {autoMapResult.total - autoMapResult.mapped - autoMapResult.skipped > 0 && (
                  <button onClick={() => setMappingFilter('unmapped')}
                    style={{ marginLeft: 'auto', fontSize: '11.5px', fontWeight: 700, color: '#dc2626', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, padding: '3px 10px', cursor: 'pointer' }}>
                    미연결만 보기
                  </button>
                )}
                <button onClick={() => setAutoMapResult(null)}
                  style={{ fontSize: '11px', color: '#94a3b8', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 6px', marginLeft: autoMapResult.total - autoMapResult.mapped - autoMapResult.skipped > 0 ? 0 : 'auto' }}>
                  ✕
                </button>
              </div>
            )}

            {/* 매핑 행들 (헤더 포함, 가로/세로 스크롤 동기화) */}
            <div style={{ flex: 1, overflow: 'auto', padding: '0 24px 10px' }}>
              {/* 컬럼 헤더 */}
              <div style={{ position: 'sticky', top: 0, zIndex: 1, background: '#fff', paddingTop: 10 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 130px 220px 155px 120px 80px 70px', gap: 8, padding: '8px 10px', background: '#f8fafc', borderRadius: 8, margin: '0 0 3px' }}>
                  {[
                    { label: '주문서 상품명' },
                    { label: '주문 옵션' },
                    { label: '내 상품 연결' },
                    { label: '내 옵션 선택' },
                    { label: '바코드' },
                    { label: '약어' },
                    { label: 'LOCA' },
                  ].map(col => (
                    <span key={col.label} style={{ fontSize: '10.5px', fontWeight: 900, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{col.label}</span>
                  ))}
                </div>
              </div>
              {mappingFilteredEntries.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 0', color: '#94a3b8' }}>
                  <Package size={32} style={{ marginBottom: 12, opacity: 0.4 }} />
                  <p style={{ fontSize: '13px' }}>{mappingAllEntries.length === 0 ? '주문관리에 등록된 상품이 없습니다.' : '검색 결과가 없습니다.'}</p>
                </div>
              ) : mappingFilteredEntries.map(([key, m]) => {
                const [productName, option] = splitMappingKey(key)
                const selectedProduct = myProducts.find(p => p.id === m.product_id)
                // 상품 연결 + 바코드까지 확보되어야 "완료"로 취급 (반쪽 매핑 오인 방지)
                const isMapped  = !!m.product_id && !!m.barcode
                const isPartial = !!m.product_id && !m.barcode
                const rowBg     = isMapped ? '#f0fdf4' : isPartial ? '#fffbeb' : '#fafafa'
                const rowBorder = isMapped ? '#bbf7d0' : isPartial ? '#fde68a' : '#f1f5f9'
                return (
                  <div key={key} style={{ display: 'grid', gridTemplateColumns: '2fr 130px 220px 155px 120px 80px 70px', gap: 8, alignItems: 'center', padding: '8px 10px', borderRadius: 9, marginBottom: 3, background: rowBg, border: `1.5px solid ${rowBorder}` }}>
                    {/* 주문서 상품명 */}
                    <div style={{ minWidth: 0 }}>
                      <p style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={productName}>{productName}</p>
                      {isMapped && (
                        <span style={{ fontSize: '10px', color: '#16a34a', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 2, marginTop: 1 }}>
                          <Link2 size={9} />연결됨
                        </span>
                      )}
                      {isPartial && (
                        <span style={{ fontSize: '10px', color: '#b45309', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 2, marginTop: 1 }}>
                          <Link2Off size={9} />바코드 미확인 — 옵션을 다시 선택해주세요
                        </span>
                      )}
                    </div>

                    {/* 주문 옵션 */}
                    <span style={{ fontSize: '11px', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={option}>
                      {option || <span style={{ color: '#cbd5e1' }}>—</span>}
                    </span>

                    {/* 내 상품 선택 */}
                    <ProductCombobox
                      products={myProducts}
                      value={m.product_id ?? ''}
                      onChange={pid => handleProductSelect(key, pid)}
                    />

                    {/* 내 옵션 선택 — value를 index로 관리해 name 중복·빈값 문제 해결 */}
                    <select
                      value={(() => {
                        if (!selectedProduct) return ''
                        // 바코드 우선 매칭 (가장 정확)
                        if (m.barcode) {
                          const bi = selectedProduct.options.findIndex(o => o.barcode === m.barcode)
                          if (bi >= 0) return String(bi)
                        }
                        // 옵션명으로 매칭
                        if (m.my_option_name !== undefined && m.my_option_name !== '') {
                          const ni = selectedProduct.options.findIndex(o => o.name === m.my_option_name)
                          if (ni >= 0) return String(ni)
                        }
                        return ''
                      })()}
                      disabled={!selectedProduct}
                      onChange={e => handleOptionSelect(key, e.target.value)}
                      style={{ height: 34, borderRadius: 8, border: '1.5px solid #e2e8f0', padding: '0 8px', fontSize: '11.5px', outline: 'none', width: '100%', background: !selectedProduct ? '#f8fafc' : 'white', color: !selectedProduct ? '#94a3b8' : '#0f172a', cursor: !selectedProduct ? 'not-allowed' : 'pointer' }}
                    >
                      <option value="">-- 선택 --</option>
                      {selectedProduct?.options.map((opt, idx) => {
                        const label = `${opt.korean_name || opt.name}${opt.size && opt.size !== 'FREE' ? ' / ' + opt.size : ''}`
                        return <option key={idx} value={String(idx)}>{label}</option>
                      })}
                    </select>

                    {/* 바코드 (옵션 선택 후 자동) */}
                    <div style={{ height: 34, borderRadius: 8, border: '1.5px solid #e2e8f0', padding: '0 8px', display: 'flex', alignItems: 'center', background: '#f8fafc', overflow: 'hidden' }}>
                      <span data-pm-barcode="1" style={{ fontSize: '11px', fontFamily: 'monospace', color: m.barcode ? undefined : '#cbd5e1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={m.barcode}>
                        {m.barcode || '—'}
                      </span>
                    </div>

                    {/* 약어 */}
                    <input
                      value={m.abbreviation}
                      onChange={e => setDraftMappings(prev => ({ ...prev, [key]: { ...prev[key], abbreviation: e.target.value } }))}
                      placeholder="약어"
                      style={{ height: 34, borderRadius: 8, border: '1.5px solid #e2e8f0', padding: '0 8px', fontSize: '12px', fontWeight: 700, outline: 'none', width: '100%' }}
                      onFocus={e => (e.currentTarget.style.borderColor = '#2563eb')}
                      onBlur={e => (e.currentTarget.style.borderColor = '#e2e8f0')}
                    />

                    {/* LOCA */}
                    <input
                      value={m.loca}
                      onChange={e => setDraftMappings(prev => ({ ...prev, [key]: { ...prev[key], loca: e.target.value } }))}
                      placeholder="LOCA"
                      style={{ height: 34, borderRadius: 8, border: '1.5px solid #e2e8f0', padding: '0 8px', fontSize: '12px', fontWeight: 700, outline: 'none', width: '100%', fontFamily: 'monospace' }}
                      onFocus={e => (e.currentTarget.style.borderColor = '#2563eb')}
                      onBlur={e => (e.currentTarget.style.borderColor = '#e2e8f0')}
                    />
                  </div>
                )
              })}
            </div>

            {/* 하단 버튼 */}
            <div style={{ padding: '12px 24px', borderTop: '1px solid #f1f5f9', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0, background: 'white' }}>
              <p style={{ fontSize: '11.5px', color: '#94a3b8', margin: 0 }}>
                내 상품 옵션 선택 시 바코드·약어·LOCA가 자동 입력되며, 직접 수정도 가능합니다
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button onClick={() => setShowMapping(false)} style={{ padding: '8px 18px', borderRadius: 10, border: '1px solid #e2e8f0', background: 'white', color: '#64748b', fontSize: '13px', fontWeight: 700, cursor: 'pointer' }}>
                  취소
                </button>
                <button onClick={saveMapping} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 18px', borderRadius: 10, border: 'none', background: '#2563eb', color: 'white', fontSize: '13px', fontWeight: 800, cursor: 'pointer' }}>
                  <Save size={13} />저장
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── 주문 상세 모달 ── */}
      {selectedOrder && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(2,6,23,0.5)', zIndex: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}
          onClick={() => setSelectedOrder(null)}
        >
          <div
            style={{ background: 'white', borderRadius: 18, padding: 28, maxWidth: 520, width: '100%', maxHeight: '80vh', overflow: 'auto', boxShadow: '0 24px 60px rgba(0,0,0,0.18)' }}
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
              <h2 style={{ fontSize: '16px', fontWeight: 900, color: '#0f172a' }}>주문 상세</h2>
              <button onClick={() => setSelectedOrder(null)} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <X size={14} style={{ color: '#94a3b8' }} />
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 14 }}>
              {([
                ['주문번호', selectedOrder.order_number],
                ['쇼핑몰',   selectedOrder.channel],
                ['주문일',   selectedOrder.order_date],
                ['상태',     STATUS_MAP[selectedOrder.status]?.label ?? '-'],
                ['수취인',   selectedOrder.customer_name],
                ['연락처',   selectedOrder.customer_phone || '-'],
              ] as [string, string][]).map(([label, value]) => (
                <div key={label}>
                  <p style={{ fontSize: '10.5px', fontWeight: 800, color: '#94a3b8', marginBottom: 3, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</p>
                  <p style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>{value}</p>
                </div>
              ))}
            </div>
            {selectedOrder.shipping_address && (
              <div style={{ marginBottom: 14 }}>
                <p style={{ fontSize: '10.5px', fontWeight: 800, color: '#94a3b8', marginBottom: 3, textTransform: 'uppercase', letterSpacing: '0.06em' }}>배송주소</p>
                <p style={{ fontSize: '12.5px', fontWeight: 600, color: '#334155' }}>{selectedOrder.shipping_address}</p>
              </div>
            )}
            <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: 12 }}>
              <p style={{ fontSize: '10.5px', fontWeight: 800, color: '#94a3b8', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.06em' }}>주문 상품</p>
              {selectedOrder.items.map((item, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #f8fafc' }}>
                  <div>
                    <p style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>{item.product_name}</p>
                    {item.option && <p style={{ fontSize: '11.5px', color: '#64748b', marginTop: 2 }}>옵션: {item.option}</p>}
                    {item.sku && <p style={{ fontSize: '11px', color: '#94a3b8', marginTop: 2 }}>SKU: {item.sku}</p>}
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0, paddingLeft: 16 }}>
                    <p style={{ fontSize: '14px', fontWeight: 900, color: '#0f172a' }}>×{item.quantity}</p>
                    {item.unit_price ? <p style={{ fontSize: '11.5px', color: '#64748b', marginTop: 2 }}>{item.unit_price.toLocaleString()}원</p> : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function EmptyState({ text, sub }: { text: string; sub: string }) {
  return (
    <div style={{ padding: '60px 20px', textAlign: 'center' }}>
      <Package size={40} style={{ margin: '0 auto 14px', opacity: 0.12, display: 'block' }} />
      <p style={{ fontSize: '14px', fontWeight: 700, color: '#94a3b8' }}>{text}</p>
      <p style={{ fontSize: '12px', color: '#cbd5e1', marginTop: 4 }}>{sub}</p>
    </div>
  )
}
