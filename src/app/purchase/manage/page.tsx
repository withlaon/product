'use client'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/modal'
import {
  loadShippedOrders, loadMappings, lookupMapping,
  isShippedOrderDelivered, shippedOrderLocalYmd, ymdComparable,
  SHIPPED_ORDERS_KEY,
  type ShippedOrder, type MappingStore,
} from '@/lib/orders'
import { DASHBOARD_REFRESH_EVENT } from '@/lib/dashboard-sync'
import { loadProductCategories } from '@/lib/product-categories'
import {
  Purchase, PurchaseItem, PmProduct, PmOption, PurchaseStatus, DateMode,
  ST, isUnresolved,
  getToday, getThisMonth,
  fmtMonthLabel, fmtDayLabel,
  syncProductQty, DateNav,
  apiFetchPurchases, apiInsertPurchase, apiUpdatePurchase, apiDeletePurchase,
  DEFAULT_EXCHANGE_RATE, PRICE_FACTOR, unitToOrderKrw,
} from '../_shared'
import { Truck, Edit2, Trash2, X, Plus, CheckCircle2, PackagePlus, ChevronDown, ChevronUp, AlertTriangle, Package, FileDown, RefreshCw } from 'lucide-react'

// 출고내역 기반 판매수량 집계 기준일 (발주 이력이 없을 경우 기본값 — 3/29 발주 기준 재집계)
const SHIP_BASE_DATE = '2026-03-29'

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

/** ExcelJS가 그림 크기를 0으로 기록해 엑셀에서 안 보이는 문제를 고친다. 80px = 762000 EMU */
async function ensureImageExtents(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  const emu = String(80 * 9525)
  let changed = false
  for (const name of Object.keys(zip.files)) {
    if (!name.startsWith('xl/drawings/drawing') || !name.endsWith('.xml')) continue
    const entry = zip.file(name)
    if (!entry) continue
    const xml = await entry.async('string')
    const next = xml.replace(/<a:ext cx="0" cy="0"\/>/g, `<a:ext cx="${emu}" cy="${emu}"/>`)
    if (next !== xml) {
      zip.file(name, next)
      changed = true
    }
  }
  return changed ? zip.generateAsync({ type: 'arraybuffer' }) : buf
}

/** 상품관리 옵션 이미지(URL 또는 data URL)를 80×80 JPEG base64로 만든다.
 *  가로세로 비율은 유지하고 흰 배경 안에 맞춘다. 원격 URL은 /api/pm-image 로 받아 CORS를 피한다. */
async function rasterizeToJpeg80(src: string): Promise<string | null> {
  const raw = (src || '').trim()
  if (!raw) return null
  let objectUrl = ''
  try {
    let imgSrc = raw
    if (/^https?:\/\//i.test(raw)) {
      const res = await fetch(`/api/pm-image?url=${encodeURIComponent(raw)}`)
      if (!res.ok) return null
      objectUrl = URL.createObjectURL(await res.blob())
      imgSrc = objectUrl
    }
    const img = await new Promise<HTMLImageElement | null>(resolve => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => resolve(null)
      el.src = imgSrc
    })
    if (!img || !img.naturalWidth || !img.naturalHeight) return null
    const canvas = document.createElement('canvas')
    canvas.width = 80
    canvas.height = 80
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, 80, 80)
    const scale = Math.min(80 / img.naturalWidth, 80 / img.naturalHeight)
    const w = Math.max(1, img.naturalWidth * scale)
    const h = Math.max(1, img.naturalHeight * scale)
    ctx.drawImage(img, (80 - w) / 2, (80 - h) / 2, w, h)
    return canvas.toDataURL('image/jpeg', 0.9).split(',')[1] || null
  } catch {
    return null
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
  }
}

/** 80×80 변환이 실패해도 원본 바이트를 붙여 이미지가 빠지지 않게 한다. */
async function loadImageForExcel(src: string): Promise<{ base64: string; extension: 'jpeg' | 'png' | 'gif' } | null> {
  const raw = (src || '').trim()
  if (!raw) return null
  const resized = await rasterizeToJpeg80(raw)
  if (resized) return { base64: resized, extension: 'jpeg' }
  try {
    if (raw.startsWith('data:image/')) {
      const [meta, b64] = raw.split(',')
      if (!b64) return null
      const extension = meta.includes('png') ? 'png' : meta.includes('gif') ? 'gif' : 'jpeg'
      return { base64: b64, extension }
    }
    const fetchUrl = /^https?:\/\//i.test(raw) ? `/api/pm-image?url=${encodeURIComponent(raw)}` : raw
    const res = await fetch(fetchUrl)
    if (!res.ok) return null
    const mime = res.headers.get('content-type') || 'image/jpeg'
    const extension = mime.includes('png') ? 'png' : mime.includes('gif') ? 'gif' : 'jpeg'
    return { base64: arrayBufferToBase64(await res.arrayBuffer()), extension }
  } catch { return null }
}

/** 캐시에 이미지가 없을 때 바코드로 상품관리 옵션 이미지를 1건 조회 */
async function fetchOptionImageByBarcode(barcode: string): Promise<string> {
  const bc = barcode.trim()
  if (!bc) return ''
  try {
    const res = await fetch(`/api/pm-products?barcode=${encodeURIComponent(bc)}`, { cache: 'no-store' })
    if (!res.ok) return ''
    const data = await res.json() as Array<{ options?: Array<{ barcode?: string; image?: string }> }>
    const opts = (Array.isArray(data) ? data : []).flatMap(p => p.options ?? [])
    const hit = opts.find(o => (o.barcode || '').trim().toUpperCase() === bc.toUpperCase())
    return (hit?.image || '').trim()
  } catch { return '' }
}

// Sheet3 컬러 코드 → 영문색상명 맵
const COLOR_EN_MAP: Record<string, string> = {
  BD:'BURGANDY',BE:'BEIGE',BG:'BLUE GREEN',BI:'BLUE INDIGO',BK:'BLACK',BL:'BLUE',BN:'BLUE GREEN',
  BR:'BROWN',CA:'CHARCOAL',CB:'COBALT BLUE',CG:'CHARCOAL GREY',CH:'CHOCOLATE',CL:'CORAL',CM:'CAMEL',
  CO:'COCOA',CP:'CHERRYPINK',CR:'CREAM',DB:'DARK BROWN',DE:'DARK BEIGE',DG:'DARK GREY',DI:'DARK INDIGO',
  DN:'DARK GREEN',DO:'DARK ORANGE',DP:'DARK PINK',DU:'DARK BLUE',GN:'GREEN',GO:'GOLD',GP:'LIGHT PURPLE',
  GR:'GREY',IP:'INDIAN PINK',IV:'IVORY',KB:'KHAKI BEIGE',KH:'KHAKI',KN:'KHAKI BROWN',LB:'LIGHT BEIGE',
  LE:'LEMON',LG:'LIGHT GREY',LK:'LIGHT KHAKI',LM:'LIME',LN:'LIGHT MINT',LO:'LIGHT BROWN',LP:'LIGHT PINK',
  LU:'LIGHT BLUE',LV:'LIGHT VILOET',LY:'LIGHT YELLOW',MC:'MOCHA',MG:'M/GREY',MN:'MINT',MT:'MUSTARD',
  MU:'MULTI',NA:'NAVY',OG:'OLIVE GREEN',OL:'OLIVE',OR:'ORANGE',OT:'OATMEAL',PC:'PEACH',PK:'PINK',
  PU:'PURPLE',RB:'RED BROWN',RD:'RED',SB:'SKY BLUE',SI:'SILVER',VI:'VIOLET',WH:'WHITE',WM:'WHITE MELANGE',
  WN:'WINE',YE:'YELLOW',YG:'YELLOW GREEN',
}

// 상품약어에서 앞의 "숫자_" 제거 (예: "112_벨 숄더백" → "벨 숄더백")
function stripCodePrefix(abbr?: string): string {
  return (abbr || '').replace(/^\d+_/, '').trim()
}

// 상품관리탭과 동일한 "총 판매수량" 계산 (전체 누적: 입고 - 현재고 - 불량)
function optStockOf(o: PmOption): number {
  return o.current_stock !== undefined ? o.current_stock : Math.max(0, (o.received ?? 0) - (o.sold ?? 0))
}
function optTotalSold(o: PmOption): number {
  return Math.max(0, (o.received ?? 0) - optStockOf(o) - (o.defective ?? 0))
}

// 상품관리탭과 동일한 카테고리 순서를 사용하기 위한 로컬스토리지 키/기본값
// (상품관리탭에서 카테고리를 추가·삭제·순서변경하면 이 키가 갱신되므로 그대로 재사용)
const CATS_STORAGE_KEY = 'pm_categories_v1'
const INIT_EXTRA_CATS  = ['가방', '의류-상의', '의류-하의', '잡화']
function loadCategoryOrder(): string[] {
  return loadProductCategories(INIT_EXTRA_CATS)
}
const UNCATEGORIZED = '미분류'

/* ── 발주 추천 옵션 타입 ── */
interface QualOpt {
  key: string
  prodId: string
  prodCode: string
  prodAbbr: string
  optName: string
  barcode: string
  image: string
  currentStock: number
  unreceived: number
  sold: number          // 발주일 이후 판매수량(출고내역 기준)
  totalSold: number     // 총 판매수량(상품관리탭과 동일: 입고-현재고-불량, 전체 누적)
  reason: 'lowStock' | 'unreceived' | 'both' | 'sold' | 'upcoming'
  category: string
}
interface SelectedOpt extends QualOpt { qty: string }

/** 발주 추천·발주 확정 목록 공통: 바코드 오름차순 */
function compareByBarcode(a: QualOpt, b: QualOpt): number {
  const c = (a.barcode || '').localeCompare(b.barcode || '', undefined, { numeric: true })
  if (c !== 0) return c
  return (a.key || '').localeCompare(b.key || '')
}

const DRAFT_KEY = 'pm_purchase_draft_v1'

export default function PurchaseManagePage() {
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [products,  setProducts]  = useState<PmProduct[]>([])
  const [saving,    setSaving]    = useState(false)
  const [saveMsg,   setSaveMsg]   = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  /* 발주 추천 → 선택 상태 (localStorage로 탭 이동해도 유지) */
  const [selectedOpts, setSelectedOpts] = useState<SelectedOpt[]>(() => {
    try {
      const raw = localStorage.getItem(DRAFT_KEY)
      if (raw) return JSON.parse(raw) as SelectedOpt[]
    } catch { /* ignore */ }
    return []
  })
  const [orderDate,    setOrderDate]    = useState(getToday())
  const [orderSupplier, setOrderSupplier] = useState('')
  const [exchangeRate,  setExchangeRate]  = useState(() => {
    try { return Number(localStorage.getItem('pm_exchange_rate') || String(DEFAULT_EXCHANGE_RATE)) || DEFAULT_EXCHANGE_RATE } catch { return DEFAULT_EXCHANGE_RATE }
  })

  /* 발주 확정 목록 스크롤 ref */
  const confirmListRef = useRef<HTMLDivElement>(null)

  /* 발주 이력 영역 */
  const [showHistory, setShowHistory] = useState(false)
  const [mode,  setMode]  = useState<DateMode>('month')
  const [month, setMonth] = useState(getThisMonth())
  const [day,   setDay]   = useState(getToday())

  /* 모달 */
  const [receiveTarget, setReceiveTarget] = useState<Purchase | null>(null)
  const [editTarget,    setEditTarget]    = useState<Purchase | null>(null)
  const [editFormData,  setEditFormData]  = useState<Purchase | null>(null)
  const [deleteTarget,  setDeleteTarget]  = useState<Purchase | null>(null)
  const [showAddModal,  setShowAddModal]  = useState(false)

  /* 발주 확정 목록에 항목 추가 시 스크롤 맨 아래로 */
  const prevSelectedLen = useRef(0)
  useEffect(() => {
    if (selectedOpts.length > prevSelectedLen.current && confirmListRef.current) {
      confirmListRef.current.scrollTop = confirmListRef.current.scrollHeight
    }
    prevSelectedLen.current = selectedOpts.length
  }, [selectedOpts.length])

  /* ── 데이터 로드 ── */
  const loadPurchases = useCallback(async () => {
    const data = await apiFetchPurchases()
    setPurchases(data)
  }, [])

  const [loadError, setLoadError] = useState('')
  // 발주 추천 목록 카테고리별 그룹핑 순서 (상품관리탭의 카테고리 순서를 그대로 따름)
  const [catOrder, setCatOrder] = useState<string[]>(() => loadCategoryOrder())
  // 발주 추천 목록 — 상품관리탭처럼 카테고리 버튼으로 필터링 ('전체' = 전체 보기)
  const [selectedCat, setSelectedCat] = useState<string>('전체')
  // 추천 목록 옵션이미지: 바코드 → URL (별도 비동기 로딩)
  const [qualImages, setQualImages] = useState<Record<string, string>>({})
  /** 상품 저장 시 동일 prodId 묶음이면 imageIds effect 가 재실행되지 않아 갱신용 */
  const [qualImageNonce, setQualImageNonce] = useState(0)
  // 출고내역 + 매핑 (판매수량 계산용)
  const [shippedOrders, setShippedOrders] = useState<ShippedOrder[]>([])
  const [mappings,      setMappings]      = useState<MappingStore>({})

  // 상품관리 탭과 동일한 localStorage 캐시 키 / TTL
  const SHARED_CACHE_KEY = 'pm_products_cache_v1'
  const SHARED_CACHE_TTL = 30 * 60 * 1000 // 30분

  const loadProducts = useCallback(async (force = false) => {
    setLoadError('')

    // ① localStorage 캐시 우선 (force=false 이고 캐시 유효할 때만)
    if (!force) {
      try {
        const raw = localStorage.getItem(SHARED_CACHE_KEY)
        if (raw) {
          const { ts, data } = JSON.parse(raw)
          if (Date.now() - ts < SHARED_CACHE_TTL && Array.isArray(data) && data.length > 0) {
            setProducts(data as PmProduct[])
            return
          }
        }
      } catch { /* ignore */ }
    }

    // ② API 라우트 (force 시 캐시 버스팅)
    try {
      const res = await fetch(`/api/pm-products${force ? `?t=${Date.now()}` : ''}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      setProducts(data as PmProduct[])
      // 캐시 갱신
      try { localStorage.setItem(SHARED_CACHE_KEY, JSON.stringify({ ts: Date.now(), data })) } catch { /* ignore */ }
    } catch (e: unknown) {
      // ③ 최후 fallback → supabase 클라이언트 직접
      try {
        const { data, error } = await supabase.from('pm_products').select('id,code,name,abbr,status,options')
        if (error) throw new Error(error.message)
        setProducts((data ?? []) as PmProduct[])
        try { localStorage.setItem(SHARED_CACHE_KEY, JSON.stringify({ ts: Date.now(), data })) } catch { /* ignore */ }
      } catch (e2: unknown) {
        setLoadError(e2 instanceof Error ? e2.message : String(e instanceof Error ? e.message : e))
      }
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadPurchases()
    loadProducts()
    setShippedOrders(loadShippedOrders())
    setMappings(loadMappings())
  }, [loadPurchases, loadProducts])

  /* 출고·매핑·상품 캐시 변경 시 발주 추천 목록 실시간 반영 (상품관리 판매예정 등) */
  useEffect(() => {
    const bumpShip = () => {
      setShippedOrders(loadShippedOrders())
      setMappings(loadMappings())
    }
    const applyProductsFromStorage = () => {
      try {
        const raw = localStorage.getItem(SHARED_CACHE_KEY)
        if (!raw) {
          void loadProducts(true)
          return
        }
        const { data } = JSON.parse(raw) as { data?: unknown }
        if (Array.isArray(data) && data.length > 0) {
          setProducts(data as PmProduct[])
          return
        }
      } catch { /* ignore */ }
      void loadProducts(true)
    }

    const bumpQualImages = () => setQualImageNonce(n => n + 1)

    window.addEventListener(DASHBOARD_REFRESH_EVENT, bumpShip)
    const onStorage = (e: StorageEvent) => {
      if (e.key === SHIPPED_ORDERS_KEY || e.key === 'pm_product_mapping_v1') bumpShip()
      if (e.key === SHARED_CACHE_KEY || e.key === 'pm_products_mapping_signal') {
        bumpQualImages()
        applyProductsFromStorage()
      }
      if (e.key === CATS_STORAGE_KEY) setCatOrder(loadCategoryOrder())
    }
    window.addEventListener('storage', onStorage)
    const onPmProductsSync = () => {
      bumpQualImages()
      applyProductsFromStorage()
    }
    window.addEventListener('pm_products_cache_sync', onPmProductsSync)
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        bumpShip()
        bumpQualImages()
        applyProductsFromStorage()
        setCatOrder(loadCategoryOrder())
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener(DASHBOARD_REFRESH_EVENT, bumpShip)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pm_products_cache_sync', onPmProductsSync)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [loadProducts])

  // selectedOpts가 바뀔 때마다 localStorage에 저장
  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(selectedOpts))
    } catch { /* ignore */ }
  }, [selectedOpts])

  /* ── 출고내역 기반 판매수량 맵 (바코드 → 마지막 발주일 이후 판매수량) ──
     바코드 조회 우선순위:
     1. pm_product_mapping_v1 매핑 (기존)
     2. pm_products 상품약어(abbr) + 옵션명 직접 매칭 (매핑 없는 경우 폴백)
     3. OrderItem.sku 직접 사용
  ── */
  const shipSoldMap = useMemo(() => {
    // ── 옵션 정규화: "색상=베이지, 사이즈=FREE" → "베이지, FREE" ──
    const extractOptVal = (opt?: string): string => {
      if (!opt) return ''
      return opt.split(',')
        .map(s => { const e = s.indexOf('='); return e >= 0 ? s.slice(e + 1).trim() : s.trim() })
        .join(', ')
    }
    const normStr = (s: string) => s.replace(/\s/g, '').toLowerCase()

    // ── pm_products 기반 약어+옵션 → 바코드 인덱스 ──
    const abbrOptIdx: Record<string, string> = {}  // key: norm(abbr)+'|||'+norm(optName)
    const abbrIdx:    Record<string, string> = {}  // key: norm(abbr) (단일 옵션 폴백)
    for (const prod of products) {
      const abbr = normStr(prod.abbr || prod.name)
      for (const opt of prod.options ?? []) {
        if (!opt.barcode) continue
        abbrOptIdx[`${abbr}|||${normStr(opt.name)}`] = opt.barcode
        if (!abbrIdx[abbr]) abbrIdx[abbr] = opt.barcode  // 첫 옵션만 등록
      }
    }

    // ① 바코드별 마지막 발주일 계산
    const lastOrderByBarcode: Record<string, string> = {}
    for (const p of purchases) {
      if (p.status === 'cancelled') continue
      const po = ymdComparable(p.order_date || '')
      if (!po) continue
      for (const item of p.items) {
        const bc = item.barcode
        if (!bc) continue
        if (!lastOrderByBarcode[bc] || po > ymdComparable(lastOrderByBarcode[bc])) {
          lastOrderByBarcode[bc] = po
        }
      }
    }

    // ② 출고내역 → 바코드별 판매수량 집계 (기준일 이후만)
    const map: Record<string, number> = {}
    for (const order of shippedOrders) {
      if (!isShippedOrderDelivered(order)) continue
      const shippedDate = shippedOrderLocalYmd(order)
      for (const item of order.items) {
        // 1. 매핑으로 바코드 조회
        let bc = lookupMapping(mappings, item.product_name, item.option).barcode || ''
        // 2. 폴백: 상품약어+옵션명 직접 매칭
        if (!bc) {
          const na = normStr(item.product_name)
          const ov = normStr(extractOptVal(item.option))
          const oo = normStr(item.option || '')
          bc = abbrOptIdx[`${na}|||${ov}`]
            || abbrOptIdx[`${na}|||${oo}`]
            || abbrIdx[na]
            || ''
        }
        // 3. 폴백: sku 직접 사용
        if (!bc && item.sku) bc = item.sku

        if (!bc) continue
        const base = ymdComparable(lastOrderByBarcode[bc] || SHIP_BASE_DATE)
        const shipDay = ymdComparable(shippedDate)
        // 발주확정일 당일 판매분은 제외(발주 확정 즉시 0개로 리셋) → 다음날부터 판매되면 누적
        if (shipDay && base && shipDay > base) {
          map[bc] = (map[bc] || 0) + (Number(item.quantity) || 0)
        }
      }
    }
    return map
  }, [products, purchases, shippedOrders, mappings])

  /* ── 바코드별 미입고 수량 계산 (pm_products 옵션 기준) ── */
  const unreceivedMap = useMemo(() => {
    const map: Record<string, number> = {}
    for (const prod of products) {
      for (const opt of prod.options ?? []) {
        if (!opt.barcode) continue
        const unr = (opt.ordered ?? 0) - (opt.received ?? 0)
        if (unr > 0) map[opt.barcode] = (map[opt.barcode] || 0) + unr
      }
    }
    return map
  }, [products])

  /* ── 발주 추천 목록 ──
     조건:
       · 판매중(active), 전송준비(ready_to_ship), 판매예정(upcoming), 품절(soldout) 포함
         (삭제예정 pending_delete만 제외): 현재고 ≤ 3 또는 발주일 이후 출고 판매 > 0
     정렬: 바코드 오름차순
  ── */
  const qualOpts = useMemo((): QualOpt[] => {
    const result: QualOpt[] = []
    for (const prod of products) {
      if (prod.status === 'pending_delete') continue

      for (const opt of prod.options) {
        const stock = opt.current_stock ?? 0
        const unr   = unreceivedMap[opt.barcode || ''] || 0
        const sold  = shipSoldMap[opt.barcode || ''] || 0
        const includeLowStock = stock <= 3
        const includePostOrderSales = sold > 0
        if (!includeLowStock && !includePostOrderSales) continue

        let reason: QualOpt['reason'] = 'lowStock'
        if (stock > 3 && sold > 0) reason = 'sold'
        else if (stock <= 3 && sold > 0) reason = 'both'
        else if (stock <= 3 && unr > 0) reason = 'unreceived'

        result.push({
          key:          `${prod.id}__${opt.barcode || opt.name}`,
          prodId:       prod.id,
          prodCode:     prod.code,
          prodAbbr:     prod.abbr || prod.name,
          optName:      opt.name,
          barcode:      opt.barcode || '',
          image:        opt.image || '',
          currentStock: stock,
          unreceived:   unr,
          sold,
          totalSold:    optTotalSold(opt),
          reason,
          category:     (prod.category || '').trim() || UNCATEGORIZED,
        })
      }
    }
    return result.sort(compareByBarcode)
  }, [products, unreceivedMap, shipSoldMap])

  /** 발주 추천 목록을 상품관리탭과 동일한 카테고리 순서로 그룹핑 (항목이 있는 카테고리만 표시) */
  const groupedQualOpts = useMemo(() => {
    const byCat = new Map<string, QualOpt[]>()
    for (const opt of qualOpts) {
      const arr = byCat.get(opt.category)
      if (arr) arr.push(opt)
      else byCat.set(opt.category, [opt])
    }
    const orderedNames = [...catOrder, UNCATEGORIZED]
    const groups: { category: string; opts: QualOpt[] }[] = []
    for (const cat of orderedNames) {
      const arr = byCat.get(cat)
      if (arr && arr.length > 0) groups.push({ category: cat, opts: arr })
    }
    // 상품관리탭에서 삭제됐지만 과거 상품에 남아있는 카테고리 값 등 → 목록 끝에 추가
    for (const [cat, arr] of byCat) {
      if (!orderedNames.includes(cat)) groups.push({ category: cat, opts: arr })
    }
    return groups
  }, [qualOpts, catOrder])

  /** 상품관리탭 스타일의 카테고리 필터 버튼 목록 (전체 + 추천 항목이 있는 카테고리) */
  const catTabs = useMemo(
    () => ['전체', ...groupedQualOpts.map(g => g.category)],
    [groupedQualOpts]
  )
  /** 선택된 카테고리 버튼에 따라 보여줄 그룹 (전체면 전부, 아니면 해당 카테고리만) */
  const displayGroups = useMemo(
    () => selectedCat === '전체' ? groupedQualOpts : groupedQualOpts.filter(g => g.category === selectedCat),
    [groupedQualOpts, selectedCat]
  )
  // 선택했던 카테고리에 더 이상 추천 항목이 없으면 자동으로 '전체'로 복귀
  useEffect(() => {
    if (selectedCat !== '전체' && !catTabs.includes(selectedCat)) setSelectedCat('전체')
  }, [catTabs, selectedCat])

  // 추천 목록 이미지 로딩: qualOpts 내 prodId 목록이 바뀔 때마다 재실행
  const qualProdIdsKey = useMemo(
    () => [...new Set(qualOpts.map(o => o.prodId))].sort().join(','),
    [qualOpts]
  )

  /** 상품관리 캐시 우선, 없으면 imageIds API(qualImages) — 키는 바코드 트림 통일 */
  const productOptionImageByBarcode = useMemo(() => {
    const m: Record<string, string> = {}
    for (const p of products) {
      for (const o of p.options ?? []) {
        const bc = (o.barcode || '').trim()
        if (bc && o.image) m[bc] = o.image
      }
    }
    return m
  }, [products])
  const mergedBarcodeImages = useMemo(
    () => ({ ...qualImages, ...productOptionImageByBarcode }),
    [qualImages, productOptionImageByBarcode]
  )
  const resolveQualImage = (barcode: string, fallback?: string) => {
    const bc = (barcode || '').trim()
    if (!bc) return fallback || ''
    return mergedBarcodeImages[bc] || fallback || ''
  }

  useEffect(() => {
    if (!qualProdIdsKey) return
    const prodIds = qualProdIdsKey.split(',').filter(Boolean)
    let cancelled = false

    // 전체를 한 번에 배치 요청 (최대 20개씩 묶어서)
    const chunks: string[][] = []
    for (let i = 0; i < prodIds.length; i += 20) {
      chunks.push(prodIds.slice(i, i + 20))
    }

    ;(async () => {
      for (const chunk of chunks) {
        if (cancelled) break
        try {
          const res = await fetch(`/api/pm-products?imageIds=${chunk.join(',')}`, { cache: 'no-store' })
          if (!res.ok || cancelled) continue
          const data = await res.json() as Array<{ id: string; options?: Array<{ barcode?: string; image?: string }> }>
          if (!Array.isArray(data)) continue
          const imgs: Record<string, string> = {}
          data.forEach(prod => {
            ;(prod.options ?? []).forEach(o => {
              const bc = (o.barcode && String(o.barcode).trim()) || ''
              if (bc && o.image) imgs[bc] = o.image
            })
          })
          if (!cancelled && Object.keys(imgs).length > 0) {
            setQualImages(prev => ({ ...prev, ...imgs }))
          }
        } catch { /* ignore */ }
      }
    })()
    return () => { cancelled = true }
  }, [qualProdIdsKey, qualImageNonce])

  const selectedKeys = useMemo(() => new Set(selectedOpts.map(s => s.key)), [selectedOpts])
  const selectedOptsSorted = useMemo(
    () => [...selectedOpts].sort(compareByBarcode),
    [selectedOpts]
  )

  const toggleSelect = (opt: QualOpt) => {
    if (selectedKeys.has(opt.key)) {
      setSelectedOpts(prev => prev.filter(s => s.key !== opt.key))
    } else {
      setSelectedOpts(prev => [...prev, { ...opt, qty: '1' }])
    }
  }

  /* ── 발주서 Excel 다운로드 (YNM 템플릿 사용) ── */
  const handleDownloadOrderSheet = async () => {
    if (!selectedOpts.length) return alert('선택된 상품이 없습니다.')

    // 전체 product 정보 접근 (localStorage 캐시에는 category, cost_price 등 full data 포함)
    type FullProduct = PmProduct & {
      category?: string; cost_price?: number; cost_currency?: string; supplier?: string
    }
    const fullProducts = products as unknown as FullProduct[]

    try {
      // ① 색상표(Sheet3)만 템플릿에서 읽는다.
      //    템플릿 xls 전체를 xlsx로 다시 저장하면 빈 칸(t="z")과 행 높이 속성이
      //    깨진 XML이 되어, 엑셀이 2행을 복구하면서 그림까지 지운다.
      const res = await fetch('/purchase-order-template.xls')
      if (!res.ok) throw new Error('템플릿 파일을 찾을 수 없습니다.')
      const buf = await res.arrayBuffer()
      const tpl = XLSX.read(buf, { type: 'array' })
      const colorSheetName = tpl.SheetNames[2]
      const colorRows = colorSheetName
        ? XLSX.utils.sheet_to_json<(string | number)[]>(tpl.Sheets[colorSheetName], { header: 1, defval: '' })
        : []

      // ② 각 선택 상품 → 행 데이터 구성
      const sheet1Rows: (string | number)[][] = []
      const imageSrcs: string[] = []
      for (const s of selectedOptsSorted) {
        const prod = fullProducts.find(p => p.id === s.prodId)
        if (!prod) continue
        const opt  = prod.options.find(o => o.barcode === s.barcode)
        if (!opt) continue

        const colorCode   = (opt.name || '').toUpperCase()
        const englishName = COLOR_EN_MAP[colorCode] || ''
        const koreanName  = (opt as PmOption & { korean_name?: string }).korean_name || opt.name || ''
        const chineseName = (opt as PmOption & { chinese_name?: string }).chinese_name || ''
        const imgVal      = resolveQualImage(s.barcode, s.image)
        const abbrClean   = stripCodePrefix(prod.abbr || prod.name)
        imageSrcs.push(imgVal)

        sheet1Rows.push([
          prod.code        || '',   // A: 품번
          colorCode,                // B: 색상코드
          englishName,              // C: 영문색상명
          koreanName,               // D: 한글색상명
          chineseName,              // E: 중국색상
          s.barcode        || '',   // F: 바코드
          abbrClean,                // G: 상품명(15자이내)
          'F',                      // H: 중국사이즈 (고정)
          'FFF',                    // I: 리블리크사이즈 (고정)
          prod.category    || '',   // J: 품목
          '',                       // K: 이미지 (아래 ExcelJS에서 80×80으로 첨부)
          prod.supplier    || '',   // L: URL (구매처 사이트)
          prod.cost_price  ?? '',   // M: 단가
          Number(s.qty)    || 0,    // N: 부족수량
        ])
      }

      // ③ 캐시에 이미지가 없으면 바코드로 서버에서 한 번 더 조회
      await Promise.all(imageSrcs.map(async (src, i) => {
        if (src) return
        const bc = String(sheet1Rows[i]?.[5] ?? '')
        const fetched = await fetchOptionImageByBarcode(bc)
        if (fetched) imageSrcs[i] = fetched
      }))
      const images = await Promise.all(imageSrcs.map(src => loadImageForExcel(src)))

      // ④ 깨끗한 통합문서로 작성 (주문장 / 스티커 / 색상표)
      const ExcelJS = (await import('exceljs')).default
      const wbEx = new ExcelJS.Workbook()
      const ws1 = wbEx.addWorksheet('주문장')
      ws1.columns = [
        { width: 16 }, { width: 12 }, { width: 16 }, { width: 14 }, { width: 14 },
        { width: 22 }, { width: 24 }, { width: 12 }, { width: 14 }, { width: 12 },
        { width: 12 }, { width: 28 }, { width: 12 }, { width: 12 },
      ]
      const head1 = ws1.addRow(['품번', '색상코드', '영문색상명', '한글색상명', '중국색상', '바코드', '상품명(15자이내)', '중국사이즈', '리블리크 사이즈', '품목', '이미지', 'URL', '단가', '부족수량'])
      head1.font = { bold: true, size: 10 }
      head1.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
      head1.height = 32

      const ws2 = wbEx.addWorksheet('스티커작업 리스트')
      ws2.columns = [
        { width: 24 }, { width: 16 }, { width: 14 }, { width: 16 }, { width: 22 }, { width: 12 },
      ]
      const head2 = ws2.addRow(['상품명', '품번', '색상', '리블리크 사이즈', '바코드', '부족수량'])
      head2.font = { bold: true, size: 10 }
      head2.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
      head2.height = 22

      let attached = 0
      sheet1Rows.forEach((row, i) => {
        const values = row.map((val, ci) => (ci === 10 ? null : val === '' ? null : val))
        const excelRow = ws1.addRow(values)
        excelRow.height = 60
        excelRow.alignment = { vertical: 'middle' }
        const cost = row[12]
        if (typeof cost === 'number' && !Number.isNaN(cost)) {
          excelRow.getCell(13).numFmt = Number.isInteger(cost) ? '#,##0' : '#,##0.##########'
        }
        const img = images[i]
        if (img) {
          const imgId = wbEx.addImage({ base64: img.base64, extension: img.extension })
          ws1.addImage(imgId, {
            tl: { col: 10, row: excelRow.number - 1 },
            ext: { width: 80, height: 80 },
            editAs: 'oneCell',
          } as never)
          attached++
        }

        const sticker = ws2.addRow([row[6], row[0], row[3], 'FFF', row[5], row[13]])
        sticker.alignment = { vertical: 'middle' }
      })

      const ws3 = wbEx.addWorksheet(colorSheetName || 'Sheet3')
      for (const colorRow of colorRows) {
        if (!colorRow.some(cell => String(cell ?? '').trim() !== '')) continue
        ws3.addRow(colorRow.map(cell => (cell === '' ? null : cell)))
      }

      // ⑥ 다운로드
      const d  = new Date()
      const ds = `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`
      const rawOut = await wbEx.xlsx.writeBuffer()
      const fixed = await ensureImageExtents(rawOut as ArrayBuffer)
      const blob = new Blob([fixed], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `위드라온_오더리스트_가방_${ds}.xlsx`
      a.click()
      URL.revokeObjectURL(url)
      if (sheet1Rows.length > 0 && attached === 0) {
        alert('엑셀은 저장됐지만, 선택한 상품의 바코드에 연결된 이미지를 찾지 못했습니다.')
      }
    } catch (e: unknown) {
      alert('다운로드 오류: ' + (e instanceof Error ? e.message : String(e)))
    }
  }

  /* ── 발주 확정 ── */
  const handleSubmitOrder = async () => {
    const valid = selectedOptsSorted.filter(s => s.qty && Number(s.qty) > 0)
    if (!valid.length || !orderDate) return
    setSaving(true)
    setSaveMsg({ type: 'ok', text: '발주 확정 중...' })
    try {
      const items: PurchaseItem[] = valid.map(s => ({
        product_code: s.prodCode,
        option_name:  s.optName,
        barcode:      s.barcode,
        ordered:      Number(s.qty),
        received:     0,
      }))
      const purchase: Omit<Purchase, 'id'> = {
        order_date:  orderDate,
        supplier:    orderSupplier || '미지정',
        status:      'ordered',
        ordered_at:  new Date().toISOString(),
        received_at: null,
        items,
      }
      const { error: insertErr } = await apiInsertPurchase(purchase)
      if (insertErr) { setSaveMsg({ type: 'err', text: `발주 확정 실패: ${insertErr}` }); setSaving(false); return }

      // ── 바코드 기준으로 상품관리탭 발주수량 카운팅 ──────────────────────
      // prodId 미설정 항목은 바코드로 products 배열에서 직접 탐색하여 보완
      const deltas = valid.map(s => {
        let prodId = s.prodId || ''
        // prodId가 없으면 products에서 바코드 검색하여 보완
        if (!prodId && s.barcode) {
          for (const p of products) {
            if (p.options.some(o => (o.barcode || '').trim() === s.barcode.trim())) {
              prodId = p.id
              break
            }
          }
        }
        return {
          prodId,
          optName:      s.optName,
          barcode:      s.barcode,
          orderedDelta: Number(s.qty),
          receivedDelta: 0,
        }
      }).filter(d => d.prodId)   // prodId 없는 항목 제외

      if (deltas.length > 0) {
        setSaveMsg({ type: 'ok', text: `상품관리 발주수량 반영 중 (${deltas.length}종)...` })
        await syncProductQty(products, deltas)
      }

      // 캐시 클리어 → 모든 탭 실시간 갱신
      localStorage.removeItem(SHARED_CACHE_KEY)
      try {
        window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
        localStorage.setItem('pm_products_mapping_signal', Date.now().toString())
      } catch { /* ignore */ }

      await loadPurchases()
      await loadProducts(true)
      localStorage.removeItem(DRAFT_KEY)
      setSelectedOpts([])
      setOrderSupplier('')
      setOrderDate(getToday())
      setSaveMsg({ type: 'ok', text: `✅ 발주 확정 완료! ${deltas.length}개 옵션의 발주수량이 상품관리탭에 반영됐습니다.` })
      setTimeout(() => setSaveMsg(null), 4000)
    } catch (e: unknown) {
      setSaveMsg({ type: 'err', text: `❌ 오류: ${e instanceof Error ? e.message : String(e)}` })
      setTimeout(() => setSaveMsg(null), 5000)
    } finally {
      setSaving(false)
    }
  }

  /* ── 입고 처리 ── */
  const handleReceive = async (receivedItems: Record<number, number>) => {
    if (!receiveTarget) return
    setSaving(true)
    const items = receiveTarget.items.map((item, i) => ({
      ...item, received: Math.min(item.ordered, item.received + (receivedItems[i] || 0)),
    }))
    const allDone = items.every(i => i.received >= i.ordered)
    const anyDone = items.some(i => i.received > 0)
    const updated = {
      ...receiveTarget, items,
      status: (allDone ? 'completed' : anyDone ? 'partial' : receiveTarget.status) as PurchaseStatus,
      received_at: allDone ? new Date().toISOString() : receiveTarget.received_at,
    }
    const deltas = receiveTarget.items.map((item, i) => {
      const bc = (item.barcode || '').trim()
      let prod = bc
        ? products.find(p => p.options.some(o => (o.barcode || '').trim().toLowerCase() === bc.toLowerCase()))
        : undefined
      if (!prod) prod = products.find(p => p.code === item.product_code)
      return {
        prodId: prod?.id ?? '',
        optName: item.option_name,
        barcode: bc || undefined,
        orderedDelta: 0,
        receivedDelta: receivedItems[i] || 0,
      }
    }).filter(d => d.receivedDelta > 0)
    if (deltas.some(d => !d.prodId)) {
      alert('상품 옵션을 찾지 못한 품목이 있어 입고 수량을 반영하지 않았습니다.')
      setSaving(false)
      return
    }
    try {
      // 재고를 먼저 반영한 뒤 발주 입고수량을 올린다. 재고 반영이 실패하면 미입고가 그대로 남는다.
      if (deltas.length) await syncProductQty(products, deltas)
      await apiUpdatePurchase(receiveTarget.id, { items: updated.items, status: updated.status, received_at: updated.received_at })
      await loadPurchases()
      await loadProducts(true)
      setReceiveTarget(null)
    } catch (e) {
      alert(`입고 처리 실패: ${e instanceof Error ? e.message : String(e)}`)
      await loadProducts(true)
    } finally {
      setSaving(false)
    }
  }

  /* ── 수정 ──
     항목을 배열 인덱스로 비교하면, 목록 중간의 항목을 삭제(X 버튼)했을 때 이후 항목들이
     한 칸씩 밀려 서로 다른 상품끼리 비교되거나(발주수량 오차) 삭제된 항목의 수량이
     아예 반영되지 않는 문제가 있었음.
     → 바코드(없으면 상품코드+옵션명)를 키로 매칭하여 신규/변경/삭제 항목을 정확히 구분. */
  const handleEditSave = async () => {
    if (!editTarget || !editFormData) return
    setSaving(true)

    type EItem = { product_code: string; option_name: string; barcode: string; ordered: number; received: number }
    const keyOf = (it: EItem) => (it.barcode ?? '').trim() || `${(it.product_code ?? '').trim()}__${(it.option_name ?? '').trim()}`

    const oldByKey = new Map<string, EItem>(editTarget.items.map(it => [keyOf(it), it]))
    const newByKey = new Map<string, EItem>(editFormData.items.map(it => [keyOf(it), it]))

    const deltas: { prodId: string; optName: string; barcode?: string; orderedDelta: number; receivedDelta: number }[] = []

    // 신규 추가 또는 수량 변경된 항목
    for (const [k, newItem] of newByKey) {
      const oldItem = oldByKey.get(k)
      const orderedDelta  = newItem.ordered  - (oldItem?.ordered  ?? 0)
      const receivedDelta = newItem.received - (oldItem?.received ?? 0)
      if (orderedDelta === 0 && receivedDelta === 0) continue
      const prod = products.find(p => p.code === newItem.product_code || p.code === oldItem?.product_code)
      if (!prod) continue
      deltas.push({ prodId: prod.id, optName: newItem.option_name, barcode: newItem.barcode, orderedDelta, receivedDelta })
    }
    // X 버튼으로 삭제된 항목 → 발주/입고 수량을 전량 음수로 반영해 상품관리에서 차감
    for (const [k, oldItem] of oldByKey) {
      if (newByKey.has(k)) continue
      const prod = products.find(p => p.code === oldItem.product_code)
      if (!prod) continue
      deltas.push({ prodId: prod.id, optName: oldItem.option_name, barcode: oldItem.barcode, orderedDelta: -oldItem.ordered, receivedDelta: -oldItem.received })
    }

    await apiUpdatePurchase(editTarget.id, { order_date: editFormData.order_date, supplier: editFormData.supplier, status: editFormData.status, items: editFormData.items })
    if (deltas.length) await syncProductQty(products, deltas)
    localStorage.removeItem(SHARED_CACHE_KEY)
    await loadPurchases(); await loadProducts(true)
    setEditTarget(null); setEditFormData(null); setSaving(false)
  }

  /* ── 삭제 ── */
  const handleDelete = async (p: Purchase) => {
    setSaving(true)
    const deltas = p.items.map(item => {
      const prod = products.find(pr => pr.code === item.product_code)
      return { prodId: prod?.id ?? '', optName: item.option_name, orderedDelta: -item.ordered, receivedDelta: -item.received }
    }).filter(d => d.prodId)
    if (deltas.length) await syncProductQty(products, deltas)
    localStorage.removeItem(SHARED_CACHE_KEY)
    await apiDeletePurchase(p.id)
    await loadPurchases(); await loadProducts(true)
    setDeleteTarget(null); setSaving(false)
  }

  /* ── 이력 필터 ── */
  const key       = mode === 'month' ? month : day
  const filtered  = useMemo(() => purchases.filter(p => p.order_date.startsWith(key)).sort((a, b) => b.order_date.localeCompare(a.order_date)), [purchases, key])
  const unresolvedOld = useMemo(() => purchases.filter(p => isUnresolved(p) && !p.order_date.startsWith(key)), [purchases, key])
  const allList   = useMemo(() => {
    const ids = new Set(filtered.map(p => p.id))
    return [...filtered, ...unresolvedOld.filter(p => !ids.has(p.id))]
  }, [filtered, unresolvedOld])

  const L = ({ children }: { children: React.ReactNode }) => (
    <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 800, color: '#475569', marginBottom: 5 }}>{children}</label>
  )

  /* ── 재고 색상 ── */
  const stockColor = (s: number) => s === 0 ? '#dc2626' : s <= 2 ? '#d97706' : '#059669'
  const stockBg    = (s: number) => s === 0 ? '#fff1f2' : s <= 2 ? '#fffbeb' : '#f0fdf4'

  return (
    <div className="pm-page" style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 10 }}>

      {/* ── 헤더 ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
        <h2 style={{ fontSize: '16px', fontWeight: 900, color: '#0f172a', margin: 0 }}>📦 발주관리</h2>
        <span style={{ fontSize: '11px', color: '#94a3b8' }}>
          추천 {qualOpts.length}건 · 선택 {selectedOpts.length}건
        </span>
      </div>

      {/* ── 2단 메인 레이아웃 ── */}
      <div style={{ display: 'grid', gridTemplateColumns: '3fr 2fr', gap: 10, flex: 1, overflow: 'hidden' }}>

        {/* ◀ 왼쪽: 발주 추천 목록 ── */}
        <div className="pm-card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
          {/* 패널 헤더 */}
          <div style={{ padding: '10px 14px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <AlertTriangle size={14} style={{ color: '#d97706' }} />
            <span style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>발주 추천 목록</span>
            <span style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 600 }}>판매중(active)·전송준비(ready_to_ship) · 재고 부족(≤3) 또는 발주일 이후 판매 · 판매예정 상품 제외</span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {qualOpts.filter(o => o.currentStock === 0).length > 0 && (
                <span style={{ fontSize: '11px', background: '#fff1f2', color: '#dc2626', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                  재고 0개: {qualOpts.filter(o => o.currentStock === 0).length}
                </span>
              )}
              {qualOpts.filter(o => o.currentStock > 0 && o.currentStock <= 3).length > 0 && (
                <span style={{ fontSize: '11px', background: '#fffbeb', color: '#d97706', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                  1~3개: {qualOpts.filter(o => o.currentStock > 0 && o.currentStock <= 3).length}
                </span>
              )}
              {qualOpts.filter(o => o.sold > 0).length > 0 && (
                <span style={{ fontSize: '11px', background: '#eef2ff', color: '#4f46e5', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                  발주 후 판매: {qualOpts.filter(o => o.sold > 0).length}
                </span>
              )}
            </div>
          </div>

          {/* 카테고리 필터 버튼 (상품관리탭과 동일한 카테고리 구성) */}
          {qualOpts.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '8px 10px', borderBottom: '1px solid #f1f5f9', overflowX: 'auto', flexShrink: 0 }} className="scrollbar-hide">
              {catTabs.map(cat => {
                const count = cat === '전체' ? qualOpts.length : qualOpts.filter(o => o.category === cat).length
                const active = selectedCat === cat
                return (
                  <button key={cat} onClick={() => setSelectedCat(cat)} style={{
                    flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4,
                    padding: '6px 11px', fontSize: '11.5px', fontWeight: 800,
                    color: active ? '#2563eb' : '#64748b',
                    background: active ? '#eff6ff' : '#f8fafc',
                    border: `1px solid ${active ? '#bfdbfe' : '#f1f5f9'}`,
                    borderRadius: 99, cursor: 'pointer', whiteSpace: 'nowrap', transition: 'all 150ms ease',
                  }}>
                    {cat}
                    <span style={{
                      fontSize: '10px', fontWeight: 800, padding: '1px 6px', borderRadius: 99,
                      background: active ? '#dbeafe' : '#eef2f7',
                      color: active ? '#2563eb' : '#94a3b8',
                    }}>
                      {count}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          {/* 목록 */}
          {loadError && (
            <div style={{ margin: '12px 14px', padding: '8px 12px', background: '#fff1f2', borderRadius: 6, fontSize: '11px', color: '#dc2626' }}>
              상품 로딩 오류: {loadError}
            </div>
          )}
          {displayGroups.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', gap: 8 }}>
              <Package size={36} style={{ opacity: 0.2 }} />
              <p style={{ fontSize: '13px', fontWeight: 700 }}>
                {products.length === 0 ? '상품 데이터 로딩 중...' : selectedCat === '전체' ? '발주가 필요한 상품이 없습니다' : `'${selectedCat}' 카테고리에는 발주가 필요한 상품이 없습니다`}
              </p>
              <p style={{ fontSize: '11px', color: '#cbd5e1' }}>{products.length === 0 ? '잠시 후 자동으로 표시됩니다' : '판매중·판매예정 기준으로 조건에 맞는 옵션이 없습니다'}</p>
            </div>
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead style={{ position: 'sticky', top: 0, background: '#f8fafc', zIndex: 1 }}>
                  <tr>
                    {[
                      ['', ''],
                      ['이미지', ''],
                      ['약어 / 옵션 / 바코드', ''],
                      ['총판매', '전체 누적'],
                      ['판매', '누적·발주일 이후'],
                      ['미입고', ''],
                      ['현재고', ''],
                      ['', ''],
                    ].map(([h, sub], hi) => (
                      <th key={`qual-h-${hi}`} style={{ padding: '7px 6px', fontWeight: 800, color: '#64748b', fontSize: '10px', textAlign: 'center', borderBottom: '1px solid #f1f5f9', whiteSpace: 'nowrap', lineHeight: 1.2 }}>
                        {h}{sub ? <><br /><span style={{ fontSize: '8.5px', fontWeight: 700, color: '#a5b4fc' }}>{sub}</span></> : null}
                      </th>
                    ))}
                  </tr>
                </thead>
                {displayGroups.map(group => (
                  <tbody key={group.category}>
                    {/* 카테고리 헤더: '전체' 선택 시에만 구분용으로 표시 (특정 카테고리 선택 시엔 버튼으로 이미 구분되므로 생략) */}
                    {selectedCat === '전체' && (
                      <tr>
                        <td colSpan={8} style={{ padding: '6px 10px', background: '#eef2ff', borderTop: '1px solid #e0e7ff', borderBottom: '1px solid #e0e7ff' }}>
                          <span style={{ fontSize: '11.5px', fontWeight: 900, color: '#4338ca' }}>{group.category}</span>
                          <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#818cf8', marginLeft: 6 }}>{group.opts.length}건</span>
                        </td>
                      </tr>
                    )}
                    {group.opts.map(opt => {
                      const sel = selectedKeys.has(opt.key)
                      const hasSalesRow = opt.sold > 0 && opt.currentStock > 0
                      const rowBg = sel
                        ? '#eff6ff'
                        : opt.currentStock === 0
                          ? '#fff7f7'
                          : hasSalesRow
                            ? '#f5f3ff'
                            : undefined
                      return (
                        <tr key={opt.key} style={{ borderBottom: '1px solid #f8fafc', background: rowBg, cursor: 'pointer', transition: 'background 0.15s' }}
                          onClick={() => toggleSelect(opt)}>
                          {/* 재고 / 발주 후 판매 배지 */}
                          <td style={{ padding: '5px 3px 5px 6px', textAlign: 'center', width: 44, flexShrink: 0 }}>
                            {opt.currentStock === 0 ? (
                              <span style={{ fontSize: '8.5px', background: '#fff1f2', color: '#dc2626', fontWeight: 800, padding: '1px 5px', borderRadius: 4, whiteSpace: 'nowrap' }}>품절</span>
                            ) : opt.sold > 0 ? (
                              <span style={{ fontSize: '8.5px', background: '#eef2ff', color: '#4f46e5', fontWeight: 800, padding: '1px 5px', borderRadius: 4, whiteSpace: 'nowrap' }}>판매</span>
                            ) : (
                              <span style={{ fontSize: '8.5px', background: '#fffbeb', color: '#d97706', fontWeight: 800, padding: '1px 5px', borderRadius: 4, whiteSpace: 'nowrap' }}>부족</span>
                            )}
                          </td>
                          {/* 이미지 (약어 앞으로 이동) */}
                          <td style={{ padding: '4px 5px', textAlign: 'center', width: 46 }}>
                            {(() => { const img = resolveQualImage(opt.barcode, opt.image); return img
                              ? <img src={img} alt="" style={{ width: 36, height: 36, objectFit: 'cover', borderRadius: 6, border: '1px solid #e2e8f0', display: 'block', margin: '0 auto' }} />
                              : <div style={{ width: 36, height: 36, background: '#f1f5f9', borderRadius: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                                  <Package size={14} style={{ color: '#cbd5e1' }} />
                                </div>
                            })()}
                          </td>
                          {/* 약어 · 옵션 · 바코드 */}
                          <td style={{ padding: '5px 6px', minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap', overflow: 'hidden' }}>
                              <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#1e293b', whiteSpace: 'nowrap', flexShrink: 0 }}>{opt.prodAbbr}</span>
                              <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                              <span style={{ fontSize: '10.5px', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1, minWidth: 0 }}>{opt.optName}</span>
                              <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                              <span data-pm-barcode="1" style={{ fontSize: 11, fontWeight: 900, color: '#000000', letterSpacing: '0.02em', whiteSpace: 'nowrap', flexShrink: 0 }}>{opt.barcode || '-'}</span>
                            </div>
                          </td>
                          {/* 총 판매수량 (전체 누적 — 진한 검정색) */}
                          <td style={{ padding: '5px 6px', textAlign: 'center', width: 40 }}>
                            <span style={{ fontSize: '12px', fontWeight: 900, color: '#000000' }}>{opt.totalSold > 0 ? opt.totalSold : '-'}</span>
                          </td>
                          {/* 판매수량 (발주일 이후) */}
                          <td style={{ padding: '5px 6px', textAlign: 'center', width: 40 }}>
                            <span style={{ fontSize: '12px', fontWeight: 900, color: opt.sold > 0 ? '#6366f1' : '#94a3b8' }}>{opt.sold > 0 ? opt.sold : '-'}</span>
                          </td>
                          {/* 미입고 */}
                          <td style={{ padding: '5px 6px', textAlign: 'center', width: 40 }}>
                            <span style={{ fontSize: '12px', fontWeight: 900, color: opt.unreceived > 0 ? '#d97706' : '#94a3b8' }}>{opt.unreceived > 0 ? opt.unreceived : '-'}</span>
                          </td>
                          {/* 현재고 */}
                          <td style={{ padding: '5px 6px', textAlign: 'center', width: 40 }}>
                            <span style={{ fontSize: '12px', fontWeight: 900, color: stockColor(opt.currentStock), background: stockBg(opt.currentStock), padding: '2px 6px', borderRadius: 99 }}>
                              {opt.currentStock}
                            </span>
                          </td>
                          {/* 선택 체크 */}
                          <td style={{ padding: '5px 6px', textAlign: 'center', width: 30 }}>
                            <div style={{
                              width: 18, height: 18, borderRadius: 4, border: `2px solid ${sel ? '#2563eb' : '#cbd5e1'}`,
                              background: sel ? '#2563eb' : 'white', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto',
                            }}>
                              {sel && <svg width="9" height="7" viewBox="0 0 10 8" fill="none"><path d="M1 4L4 7L9 1" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                ))}
              </table>
            </div>
          )}
        </div>

        {/* ▶ 오른쪽: 발주 확정 ── */}
        <div className="pm-card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
          {/* 패널 헤더 */}
          <div style={{ padding: '10px 14px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <PackagePlus size={14} style={{ color: '#2563eb' }} />
            <span style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>발주 확정</span>
            {selectedOpts.length > 0 && (
              <span style={{ fontSize: '11px', background: '#eff6ff', color: '#2563eb', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                {selectedOpts.length}종
              </span>
            )}
            <button
              onClick={() => setShowAddModal(true)}
              style={{ marginLeft: 'auto', fontSize: '11.5px', fontWeight: 800, color: '#059669', background: '#ecfdf5', border: 'none', borderRadius: 7, padding: '5px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>
              <Plus size={12} />발주등록
            </button>
            <button
              onClick={() => { loadPurchases(); loadProducts(true); setShippedOrders(loadShippedOrders()); setMappings(loadMappings()) }}
              style={{ fontSize: '11.5px', fontWeight: 700, color: '#2563eb', background: '#eff6ff', border: 'none', borderRadius: 7, padding: '5px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>
              <RefreshCw size={12} />새로고침
            </button>
          </div>

          {selectedOpts.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', gap: 8 }}>
              <PackagePlus size={36} style={{ opacity: 0.2 }} />
              <p style={{ fontSize: '13px', fontWeight: 700 }}>왼쪽에서 상품을 선택하세요</p>
              <p style={{ fontSize: '11px', color: '#cbd5e1' }}>선택한 상품이 여기 표시됩니다</p>
            </div>
          ) : (
            <>
              {/* 발주 기본 정보 */}
              <div style={{ padding: '12px 14px', borderBottom: '1px solid #f1f5f9', flexShrink: 0 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 8 }}>
                  <div>
                    <L>발주일 *</L>
                    <Input type="date" value={orderDate} onChange={e => setOrderDate(e.target.value)} />
                  </div>
                  <div>
                    <L>환율 (비원화→원화)</L>
                    <Input type="number" min="1" value={exchangeRate}
                      onChange={e => {
                        const v = Number(e.target.value) || 1
                        setExchangeRate(v)
                        try { localStorage.setItem('pm_exchange_rate', String(v)) } catch {}
                      }}
                      style={{ textAlign: 'right', fontWeight: 700 }} />
                  </div>
                </div>
                {/* 합계금액 표시 */}
                {(() => {
                  type FP = PmProduct & { cost_price?: number; cost_currency?: string }
                  const fp = products as unknown as FP[]
                  const total = selectedOpts.reduce((sum, s) => {
                    const p = fp.find(x => x.id === s.prodId)
                    const u = p?.cost_price ?? 0
                    const krw = unitToOrderKrw(u, p?.cost_currency || '원', exchangeRate)
                    return sum + krw * (Number(s.qty) || 0)
                  }, 0)
                  return (
                    <div style={{ background: '#f8fafc', borderRadius: 8, padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#64748b' }}>합계금액</span>
                      <span style={{ fontSize: '15px', fontWeight: 900, color: total > 0 ? '#0f172a' : '#cbd5e1' }}>
                        {total > 0 ? `₩ ${Math.round(total).toLocaleString()}` : '-'}
                      </span>
                    </div>
                  )
                })()}
              </div>

              {/* 선택 상품 목록 */}
              <div ref={confirmListRef} style={{ flex: 1, overflowY: 'auto', padding: '8px 14px' }}>
                {selectedOptsSorted.map(s => {
                  const img = resolveQualImage(s.barcode, s.image)
                  type FP = PmProduct & { cost_price?: number; cost_currency?: string }
                  const prod = (products as unknown as FP[]).find(p => p.id === s.prodId)
                  const unitCost = prod?.cost_price ?? null
                  const currency = prod?.cost_currency || '원'
                  const unitKrw = unitCost != null ? unitToOrderKrw(unitCost, currency, exchangeRate) : null
                  const lineKrw = unitKrw != null ? unitKrw * (Number(s.qty) || 0) : null
                  return (
                    <div key={s.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 0', borderBottom: '1px solid #f8fafc' }}>
                      {/* 이미지 */}
                      {img
                        ? <img src={img} alt="" style={{ width: 38, height: 38, objectFit: 'cover', borderRadius: 7, border: '1px solid #e2e8f0', flexShrink: 0, marginTop: 2 }} />
                        : <div style={{ width: 38, height: 38, background: '#f1f5f9', borderRadius: 7, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', marginTop: 2 }}>
                            <Package size={14} style={{ color: '#cbd5e1' }} />
                          </div>
                      }
                      {/* 상품 정보 */}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap', overflow: 'hidden' }}>
                          <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#1e293b', whiteSpace: 'nowrap', flexShrink: 0 }}>{s.prodAbbr}</span>
                          <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                          <span style={{ fontSize: '10.5px', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1, minWidth: 0 }}>{s.optName}</span>
                          <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                          <span data-pm-barcode="1" style={{ fontSize: 11, fontWeight: 900, color: '#000000', letterSpacing: '0.02em', whiteSpace: 'nowrap', flexShrink: 0 }}>{s.barcode || '-'}</span>
                        </div>
                        {/* 원가 + KRW 환산 */}
                        {unitCost != null && (
                          <div style={{ display: 'flex', gap: 6, marginTop: 3, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '10px', color: '#475569', fontWeight: 700 }}>
                              단가: {currency !== '원' ? `${unitCost.toLocaleString()} ${currency}` : `₩${unitCost.toLocaleString()}`}
                            </span>
                            {currency !== '원' && (
                              <span style={{ fontSize: '10px', color: '#94a3b8' }}>
                                (₩{Math.round(unitKrw!).toLocaleString()})
                              </span>
                            )}
                            {lineKrw != null && (
                              <span style={{ fontSize: '10px', fontWeight: 900, color: '#2563eb', marginLeft: 2 }}>
                                소계 ₩{Math.round(lineKrw).toLocaleString()}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {/* 수량 입력 */}
                      <Input type="number" min="1" value={s.qty}
                        onChange={e => setSelectedOpts(prev => prev.map(o => o.key === s.key ? { ...o, qty: e.target.value } : o))}
                        style={{ width: 64, textAlign: 'center', fontWeight: 800, flexShrink: 0 }} />
                      {/* 제거 버튼 */}
                      <button onClick={() => setSelectedOpts(prev => prev.filter(o => o.key !== s.key))}
                        style={{ width: 26, height: 26, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff1f2', color: '#dc2626', border: 'none', borderRadius: 6, cursor: 'pointer', flexShrink: 0, marginTop: 2 }}>
                        <X size={11} />
                      </button>
                    </div>
                  )
                })}
              </div>

              {/* 발주 확정 버튼 */}
              <div style={{ padding: '10px 14px', borderTop: '1px solid #f1f5f9', flexShrink: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 700 }}>
                    총 {selectedOpts.reduce((s, o) => s + (Number(o.qty) || 0), 0).toLocaleString()}개
                  </span>
                  <button onClick={() => { localStorage.removeItem(DRAFT_KEY); setSelectedOpts([]) }}
                    style={{ fontSize: '11px', color: '#94a3b8', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700 }}>
                    전체 선택 해제
                  </button>
                </div>
                {/* 발주 종합계 KRW */}
                {(() => {
                  type FP = PmProduct & { cost_price?: number; cost_currency?: string }
                  const fp = products as unknown as FP[]
                  const grandTotal = selectedOpts.reduce((sum, s) => {
                    const p = fp.find(x => x.id === s.prodId)
                    const u = p?.cost_price ?? 0
                    const krw = unitToOrderKrw(u, p?.cost_currency || '원', exchangeRate)
                    return sum + krw * (Number(s.qty) || 0)
                  }, 0)
                  if (grandTotal <= 0) return null
                  return (
                    <div style={{ background: '#eff6ff', borderRadius: 8, padding: '7px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <span style={{ fontSize: '11px', fontWeight: 700, color: '#2563eb' }}>발주 종합계</span>
                      <span style={{ fontSize: '15px', fontWeight: 900, color: '#1d4ed8' }}>₩ {Math.round(grandTotal).toLocaleString()}</span>
                    </div>
                  )
                })()}
                {/* 발주서 다운 → 발주 확정 순서 */}
                <button onClick={handleDownloadOrderSheet}
                  style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '9px 0', borderRadius: 8, border: '1.5px solid #e2e8f0', background: '#f8fafc', color: '#475569', fontWeight: 800, fontSize: '13px', cursor: 'pointer', marginBottom: 8 }}>
                  <FileDown size={14} />발주서 다운
                </button>
                <Button onClick={handleSubmitOrder} disabled={saving || !orderDate}
                  style={{ width: '100%', fontWeight: 800, height: 40, opacity: (saving || !orderDate) ? 0.6 : 1 }}>
                  <PackagePlus size={14} style={{ marginRight: 4 }} />
                  {saving ? '확정 중...' : '발주 확정'}
                </Button>
                {/* 상태 메시지 */}
                {saveMsg && (
                  <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 8, fontSize: '12px', fontWeight: 700, textAlign: 'center',
                    background: saveMsg.type === 'ok' ? '#ecfdf5' : '#fff1f2',
                    color:      saveMsg.type === 'ok' ? '#059669'  : '#dc2626',
                    border:    `1px solid ${saveMsg.type === 'ok' ? '#a7f3d0' : '#fecaca'}` }}>
                    {saveMsg.text}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* ── 발주 이력 (토글) ── */}
      <div className="pm-card" style={{ flexShrink: 0, padding: 0, overflow: 'hidden' }}>
        <button onClick={() => setShowHistory(v => !v)}
          style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
          <span>📋 발주 이력</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!showHistory && purchases.filter(isUnresolved).length > 0 && (
              <span style={{ fontSize: '11px', background: '#fffbeb', color: '#d97706', fontWeight: 700, padding: '2px 8px', borderRadius: 99 }}>
                미입고 {purchases.filter(isUnresolved).length}건
              </span>
            )}
            {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </div>
        </button>

        {showHistory && (
          <div style={{ borderTop: '1px solid #f1f5f9' }}>
            {/* DateNav */}
            <div style={{ padding: '8px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid #f8fafc' }}>
              <DateNav mode={mode} setMode={setMode} month={month} setMonth={setMonth} day={day} setDay={setDay} />
              <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                {allList.length}건
                {unresolvedOld.length > 0 && <span style={{ marginLeft: 8, color: '#d97706', fontWeight: 700 }}>⚠ 이전 미입고 {unresolvedOld.length}건 포함</span>}
              </span>
            </div>

            <div style={{ maxHeight: 320, overflowY: 'auto', overflowX: 'auto' }}>
              {allList.length === 0
                ? <div style={{ textAlign: 'center', padding: '24px 0', color: '#94a3b8' }}>
                    <p style={{ fontSize: '13px', fontWeight: 700 }}>발주 내역이 없습니다</p>
                  </div>
                : <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc' }}>
                        {['발주일', '구매처', '품목', '발주', '입고', '미입고', '상태', '관리'].map(h => (
                          <th key={h} style={{ padding: '6px 10px', fontWeight: 800, color: '#64748b', fontSize: '10.5px', textAlign: h === '구매처' || h === '발주일' ? 'left' : 'center', borderBottom: '1px solid #f1f5f9' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {allList.map(p => {
                        const tOrd = p.items.reduce((s, i) => s + i.ordered, 0)
                        const tRcv = p.items.reduce((s, i) => s + i.received, 0)
                        const tMis = tOrd - tRcv
                        const st = ST[p.status]
                        const old = isUnresolved(p) && !p.order_date.startsWith(key)
                        return (
                          <tr key={p.id} style={{ borderBottom: '1px solid #f8fafc', background: old ? '#fffbeb' : undefined }}>
                            <td style={{ padding: '7px 10px', fontWeight: 700, color: '#334155' }}>
                              {p.order_date}
                              {old && <span style={{ marginLeft: 5, fontSize: '9.5px', fontWeight: 800, color: '#d97706', background: '#fef3c7', padding: '1px 5px', borderRadius: 99 }}>이전↑</span>}
                            </td>
                            <td style={{ padding: '7px 10px', color: '#475569' }}>{p.supplier || '-'}</td>
                            <td style={{ textAlign: 'center', color: '#64748b' }}>{p.items.length}건</td>
                            <td style={{ textAlign: 'center', fontWeight: 800, color: '#1e293b' }}>{tOrd}</td>
                            <td style={{ textAlign: 'center', fontWeight: 800, color: '#0ea5e9' }}>{tRcv}</td>
                            <td style={{ textAlign: 'center', fontWeight: 900, color: tMis > 0 ? '#d97706' : '#94a3b8' }}>{tMis}</td>
                            <td style={{ textAlign: 'center' }}>
                              <span style={{ display: 'inline-flex', fontSize: '10.5px', fontWeight: 800, background: st.bg, color: st.color, padding: '3px 8px', borderRadius: 99 }}>{st.label}</span>
                            </td>
                            <td style={{ textAlign: 'center' }}>
                              <div style={{ display: 'flex', gap: 3, justifyContent: 'center' }}>
                                {p.status !== 'completed' && p.status !== 'cancelled' && (
                                  <button onClick={() => setReceiveTarget(p)}
                                    style={{ fontSize: '11px', fontWeight: 800, color: '#059669', background: '#ecfdf5', border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 2 }}>
                                    <Truck size={10} />입고
                                  </button>
                                )}
                                <button onClick={() => { setEditTarget(p); setEditFormData(JSON.parse(JSON.stringify(p))) }}
                                  style={{ fontSize: '11px', fontWeight: 800, color: '#7e22ce', background: '#fdf4ff', border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 2 }}>
                                  <Edit2 size={10} />수정
                                </button>
                                <button onClick={() => setDeleteTarget(p)}
                                  style={{ fontSize: '11px', fontWeight: 800, color: '#dc2626', background: '#fff1f2', border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 2 }}>
                                  <Trash2 size={10} />삭제
                                </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
              }
            </div>
          </div>
        )}
      </div>

      {/* ── 발주등록 — 상품 검색 모달 ── */}
      {showAddModal && (
        <AddProductModal
          products={products}
          qualImages={mergedBarcodeImages}
          selectedKeys={selectedKeys}
          onAdd={opt => {
            if (!selectedKeys.has(opt.key)) setSelectedOpts(prev => [...prev, opt])
          }}
          onClose={() => setShowAddModal(false)}
        />
      )}

      {/* ── 입고 처리 모달 ── */}
      {receiveTarget && (
        <ReceiveModal purchase={receiveTarget} onClose={() => setReceiveTarget(null)} onSave={handleReceive} />
      )}

      {/* ── 수정 모달 ── */}
      {editTarget && editFormData && (
        <Modal isOpen onClose={() => { setEditTarget(null); setEditFormData(null) }} title={`발주 수정 — ${editTarget.order_date}`} size="xl">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
            <div><L>발주일</L><Input type="date" value={editFormData.order_date} onChange={e => setEditFormData(f => f ? { ...f, order_date: e.target.value } : f)} /></div>
            <div><L>구매처</L><Input value={editFormData.supplier} onChange={e => setEditFormData(f => f ? { ...f, supplier: e.target.value } : f)} /></div>
          </div>
          {editFormData.items.map((item, i) => (
            <div key={i} style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 1.6fr 0.8fr 0.8fr auto', gap: 8, marginBottom: 8, alignItems: 'center' }}>
              <Input value={item.product_code} onChange={e => setEditFormData(f => { if (!f) return f; const it = [...f.items]; it[i] = { ...it[i], product_code: e.target.value }; return { ...f, items: it } })} />
              <Input value={item.option_name}  onChange={e => setEditFormData(f => { if (!f) return f; const it = [...f.items]; it[i] = { ...it[i], option_name: e.target.value }; return { ...f, items: it } })} />
              <Input value={item.barcode}       onChange={e => setEditFormData(f => { if (!f) return f; const it = [...f.items]; it[i] = { ...it[i], barcode: e.target.value }; return { ...f, items: it } })} />
              <Input type="number" value={item.ordered}  onChange={e => setEditFormData(f => { if (!f) return f; const it = [...f.items]; it[i] = { ...it[i], ordered: Number(e.target.value) || 0 }; return { ...f, items: it } })} />
              <Input type="number" value={item.received} onChange={e => setEditFormData(f => { if (!f) return f; const it = [...f.items]; it[i] = { ...it[i], received: Number(e.target.value) || 0 }; return { ...f, items: it } })} />
              <button onClick={() => setEditFormData(f => f ? { ...f, items: f.items.filter((_, j) => j !== i) } : f)}
                style={{ width: 32, height: 32, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff1f2', color: '#dc2626', border: 'none', borderRadius: 7, cursor: 'pointer' }}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button onClick={() => setEditFormData(f => f ? { ...f, items: [...f.items, { product_code: '', option_name: '', barcode: '', ordered: 0, received: 0 }] } : f)}
            style={{ fontSize: '12px', fontWeight: 800, color: '#2563eb', background: '#eff6ff', border: 'none', borderRadius: 8, padding: '6px 14px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, marginBottom: 16 }}>
            <Plus size={12} />상품 추가
          </button>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button variant="outline" onClick={() => { setEditTarget(null); setEditFormData(null) }}>취소</Button>
            <Button onClick={handleEditSave} disabled={saving}>저장</Button>
          </div>
        </Modal>
      )}

      {/* ── 삭제 확인 모달 ── */}
      {deleteTarget && (
        <Modal isOpen onClose={() => setDeleteTarget(null)} title="발주 삭제 확인" size="sm">
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <Trash2 size={36} style={{ color: '#dc2626', margin: '0 auto 12px' }} />
            <p style={{ fontSize: '14px', fontWeight: 800, color: '#1e293b', marginBottom: 8 }}>{deleteTarget.order_date} 발주를 삭제하시겠습니까?</p>
            <p style={{ fontSize: '12px', color: '#64748b' }}>삭제 시 발주/입고 수량이 상품관리에서 차감됩니다.</p>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>취소</Button>
            <Button onClick={() => handleDelete(deleteTarget)} disabled={saving}
              style={{ background: '#dc2626', borderColor: '#dc2626', opacity: saving ? 0.6 : 1 }}>
              <Trash2 size={13} />{saving ? '삭제 중...' : '삭제'}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}

/* ── 발주등록 — 상품 검색 모달 ── */
function AddProductModal({
  products, qualImages, selectedKeys, onAdd, onClose,
}: {
  products: PmProduct[]
  qualImages: Record<string, string>
  selectedKeys: Set<string>
  onAdd: (opt: SelectedOpt) => void
  onClose: () => void
}) {
  const [search, setSearch] = useState('')

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return []
    const results: SelectedOpt[] = []
    for (const prod of products) {
      const abbrMatch = (prod.abbr || prod.name || '').toLowerCase().includes(q)
      const codeMatch = (prod.code || '').toLowerCase().includes(q)
      for (const opt of prod.options ?? []) {
        const optMatch = (opt.name || '').toLowerCase().includes(q)
        const bcMatch  = (opt.barcode || '').toLowerCase().includes(q)
        if (abbrMatch || codeMatch || optMatch || bcMatch) {
          const key = `${prod.id}__${opt.barcode || opt.name}`
          results.push({
            key,
            prodId:       prod.id,
            prodCode:     prod.code,
            prodAbbr:     prod.abbr || prod.name,
            optName:      opt.name,
            barcode:      opt.barcode || '',
            image:        opt.image || '',
            currentStock: opt.current_stock ?? 0,
            unreceived:   0,
            sold:         0,
            totalSold:    optTotalSold(opt),
            reason:       'lowStock',
            category:     (prod.category || '').trim() || UNCATEGORIZED,
            qty:          '1',
          })
        }
      }
      if (results.length >= 80) break
    }
    return results
  }, [search, products])

  const stockColor = (s: number) => s === 0 ? '#dc2626' : s <= 3 ? '#d97706' : '#059669'
  const stockBg    = (s: number) => s === 0 ? '#fff1f2' : s <= 3 ? '#fffbeb' : '#f0fdf4'

  return (
    <Modal isOpen onClose={onClose} title="발주등록 — 상품 검색" size="lg">
      {/* 검색 입력 */}
      <div style={{ marginBottom: 12 }}>
        <input
          autoFocus
          placeholder="상품 약어, 품번, 옵션명, 바코드로 검색..."
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="pm-input"
          style={{ width: '100%' }}
        />
      </div>

      {!search.trim() ? (
        <div style={{ textAlign: 'center', padding: '32px 0', color: '#94a3b8' }}>
          <Package size={36} style={{ opacity: 0.2, margin: '0 auto 10px' }} />
          <p style={{ fontSize: '13px', fontWeight: 700 }}>검색어를 입력하세요</p>
          <p style={{ fontSize: '11px', color: '#cbd5e1', marginTop: 4 }}>약어, 품번, 옵션명, 바코드 모두 검색 가능합니다</p>
        </div>
      ) : filtered.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '32px 0', color: '#94a3b8' }}>
          <p style={{ fontSize: '13px', fontWeight: 700 }}>검색 결과가 없습니다</p>
          <p style={{ fontSize: '11px', color: '#cbd5e1', marginTop: 4 }}>다른 검색어를 입력해 보세요</p>
        </div>
      ) : (
        <div style={{ maxHeight: 420, overflowY: 'auto', border: '1px solid #f1f5f9', borderRadius: 10, overflow: 'hidden' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#f8fafc', zIndex: 1 }}>
              <tr>
                {['이미지', '약어 / 옵션 / 바코드', '현재고', ''].map(h => (
                  <th key={h} style={{ padding: '7px 8px', fontWeight: 800, color: '#64748b', fontSize: '10.5px', textAlign: 'center', borderBottom: '1px solid #f1f5f9', whiteSpace: 'nowrap' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map(item => {
                const img = qualImages[(item.barcode || '').trim()] || item.image
                const alreadySel = selectedKeys.has(item.key)
                return (
                  <tr key={item.key} style={{ borderBottom: '1px solid #f8fafc', background: alreadySel ? '#f0fdf4' : undefined }}>
                    {/* 이미지 */}
                    <td style={{ padding: '5px 8px', textAlign: 'center', width: 50 }}>
                      {img
                        ? <img src={img} alt="" style={{ width: 38, height: 38, objectFit: 'cover', borderRadius: 7, border: '1px solid #e2e8f0', display: 'block', margin: '0 auto' }} />
                        : <div style={{ width: 38, height: 38, background: '#f1f5f9', borderRadius: 7, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                            <Package size={14} style={{ color: '#cbd5e1' }} />
                          </div>
                      }
                    </td>
                    {/* 약어·옵션·바코드 */}
                    <td style={{ padding: '5px 8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap', overflow: 'hidden' }}>
                        <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#1e293b', whiteSpace: 'nowrap', flexShrink: 0 }}>{item.prodAbbr}</span>
                        <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                        <span style={{ fontSize: '10.5px', color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1, minWidth: 0 }}>{item.optName}</span>
                        <span style={{ fontSize: '10px', color: '#cbd5e1', flexShrink: 0 }}>·</span>
                        <span data-pm-barcode="1" style={{ fontSize: 11, fontWeight: 900, color: '#000000', letterSpacing: '0.02em', whiteSpace: 'nowrap', flexShrink: 0 }}>{item.barcode || '-'}</span>
                      </div>
                    </td>
                    {/* 현재고 */}
                    <td style={{ padding: '5px 8px', textAlign: 'center', width: 64 }}>
                      <span style={{ fontSize: '12px', fontWeight: 900, color: stockColor(item.currentStock), background: stockBg(item.currentStock), padding: '2px 8px', borderRadius: 99 }}>
                        {item.currentStock}
                      </span>
                    </td>
                    {/* 추가 버튼 */}
                    <td style={{ padding: '5px 10px', textAlign: 'center', width: 76 }}>
                      {alreadySel ? (
                        <span style={{ fontSize: '11px', fontWeight: 700, color: '#059669', background: '#ecfdf5', padding: '3px 9px', borderRadius: 6 }}>추가됨</span>
                      ) : (
                        <button
                          onClick={() => onAdd(item)}
                          style={{ fontSize: '11.5px', fontWeight: 800, color: '#2563eb', background: '#eff6ff', border: 'none', borderRadius: 7, padding: '5px 11px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                          <Plus size={11} />추가
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {filtered.length >= 80 && (
            <p style={{ textAlign: 'center', fontSize: '11px', color: '#94a3b8', padding: '8px 0', background: '#f8fafc' }}>
              최대 80개까지 표시됩니다. 검색어를 더 구체적으로 입력하세요.
            </p>
          )}
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
        <button onClick={onClose}
          style={{ fontSize: '13px', fontWeight: 700, color: '#64748b', background: '#f1f5f9', border: 'none', borderRadius: 8, padding: '8px 20px', cursor: 'pointer' }}>
          닫기
        </button>
      </div>
    </Modal>
  )
}

/* ── 입고 처리 모달 ── */
function ReceiveModal({ purchase, onClose, onSave }: { purchase: Purchase; onClose: () => void; onSave: (items: Record<number, number>) => void }) {
  const [qty, setQty] = useState<Record<number, string>>(
    () => Object.fromEntries(purchase.items.map((item, i) => [i, String(item.ordered - item.received)]))
  )
  return (
    <Modal isOpen onClose={onClose} title={`입고 처리 — ${purchase.order_date}`} size="md">
      <p style={{ fontSize: '12px', fontWeight: 700, color: '#64748b', marginBottom: 14 }}>실제 입고된 수량을 입력하세요.</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {purchase.items.map((item, i) => {
          const remain = item.ordered - item.received
          return (
            <div key={i} style={{ background: '#f8fafc', borderRadius: 12, padding: '12px 14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                <div>
                  <p style={{ fontSize: '13px', fontWeight: 800, color: '#1e293b', fontFamily: 'monospace' }}>{item.product_code}</p>
                  {item.option_name && <p style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: 2 }}>{item.option_name}</p>}
                </div>
                <div style={{ textAlign: 'right' }}>
                  <p style={{ fontSize: '11px', color: '#94a3b8' }}>발주 {item.ordered} / 기입고 {item.received}</p>
                  <p style={{ fontSize: '11.5px', fontWeight: 800, color: '#f59e0b' }}>미입고 {remain}</p>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label style={{ fontSize: '12px', fontWeight: 700, color: '#64748b', whiteSpace: 'nowrap' }}>입고 수량</label>
                <Input type="number" value={qty[i]} min={0} max={remain}
                  onChange={e => setQty(prev => ({ ...prev, [i]: e.target.value }))}
                  style={{ fontWeight: 800, fontSize: '14px' }} />
              </div>
            </div>
          )
        })}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <Button variant="outline" onClick={onClose}>취소</Button>
        <Button onClick={() => onSave(Object.fromEntries(Object.entries(qty).map(([k, v]) => [Number(k), Number(v) || 0])))}>
          <CheckCircle2 size={13} />입고 처리 완료
        </Button>
      </div>
    </Modal>
  )
}
