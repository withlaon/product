'use client'
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import * as XLSX from 'xlsx'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/modal'
import {
  Purchase, PurchaseItem, PmProduct, PmOption,
  getToday, shiftDay, fmtDayLabel,
  syncProductQty,
  apiFetchPurchases, apiInsertPurchase, apiUpdatePurchase, apiDeletePurchase,
} from '../_shared'
import { broadcastPmProductsCacheSync } from '@/lib/dashboard-sync'
import { dropRegenerableCaches, evacuateOrderRegRawSync, idbGet, idbSet } from '@/lib/local-quota'
import {
  Edit2, Trash2, X, Plus, PackagePlus, CheckCircle2,
  Upload, ChevronLeft, ChevronRight, Package, ChevronDown, ChevronUp,
} from 'lucide-react'

const CACHE_KEY = 'pm_products_cache_v1'
const CACHE_TTL = 30 * 60 * 1000
const PM_PRODUCTS_CACHE_SYNC_KEY = 'pm_products_cache_sync'

/* ──
  syncProductQty 성공 후 API 재조회 없이 로컬 products 상태를 직접 패치.
  /api/pm-sync-qty 서버 로직과 동일한 계산을 클라이언트에서도 수행.
── */
type SyncDelta = { prodId: string; optName: string; barcode?: string; orderedDelta: number; receivedDelta: number }
const normBc = (s?: string | null) => String(s ?? '').trim()
const normKey = (s?: string | null) => String(s ?? '').trim().replace(/\s+/g, ' ').toUpperCase()

/** 바코드가 옵션 하나와 맞으면 그 옵션. 아니면 옵션명·한글명이 하나일 때만 그 옵션. */
function findReceiveOption(prod: PmProduct, barcode: string, optName: string): PmOption | null {
  const bc = normKey(barcode)
  if (bc) {
    const hits = prod.options.filter(o => normKey(o.barcode) === bc)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) return null
  }
  const on = normKey(optName)
  if (!on) return null
  const hits = prod.options.filter(o => normKey(o.name) === on || normKey(o.korean_name) === on)
  return hits.length === 1 ? hits[0] : null
}

function resolveReceiveTarget(
  products: PmProduct[],
  barcode: string,
  productCode: string,
  optName: string,
): { prod: PmProduct; opt: PmOption } | null {
  const bc = normKey(barcode)
  if (bc) {
    const hits: { prod: PmProduct; opt: PmOption }[] = []
    for (const prod of products) {
      const opt = prod.options.find(o => normKey(o.barcode) === bc)
      if (opt) hits.push({ prod, opt })
    }
    if (hits.length === 1) return hits[0]
  }
  const code = normKey(productCode)
  if (!code) return null
  const prod = products.find(p => normKey(p.code) === code)
  if (!prod) return null
  const opt = findReceiveOption(prod, '', optName)
  return opt ? { prod, opt } : null
}

function optionReceived(products: PmProduct[], prodId: string, barcode: string, optName: string): number | null {
  const prod = products.find(p => p.id === prodId)
  if (!prod) return null
  const opt = findReceiveOption(prod, barcode, optName)
  if (!opt) return null
  return opt.received || 0
}

function applyProductDeltas(prods: PmProduct[], deltas: SyncDelta[]): PmProduct[] {
  return prods.map(prod => {
    const related = deltas.filter(d => d.prodId === prod.id)
    if (!related.length) return prod
    const orderedAdd = prod.options.map(() => 0)
    const receivedAdd = prod.options.map(() => 0)
    for (const d of related) {
      const opt = findReceiveOption(prod, d.barcode || '', d.optName)
      const idx = opt ? prod.options.indexOf(opt) : -1
      if (idx < 0) continue
      orderedAdd[idx] += d.orderedDelta
      receivedAdd[idx] += d.receivedDelta
    }
    const updatedOptions = prod.options.map((opt: PmOption, idx: number) => {
      const orderedDelta = orderedAdd[idx]
      const receivedDelta = receivedAdd[idx]
      if (orderedDelta === 0 && receivedDelta === 0) return opt
      const newOrdered  = Math.max(0, (opt.ordered  || 0) + orderedDelta)
      const newReceived = Math.max(0, (opt.received || 0) + receivedDelta)
      const prevStock   = opt.current_stock ?? Math.max(0, (opt.received || 0) - (opt.sold || 0))
      const newStock    = Math.max(0, prevStock + receivedDelta)
      return { ...opt, ordered: newOrdered, received: newReceived, current_stock: newStock }
    })
    // 품절 상태이고 입고 후 전체 재고 합산 > 0 이면 자동으로 판매중 복구
    const totalStock = updatedOptions.reduce((sum, opt) => {
      const st = opt.current_stock ?? Math.max(0, (opt.received || 0) - (opt.sold || 0))
      return sum + st
    }, 0)
    const nextStatus = prod.status === 'soldout' && totalStock > 0 ? 'active' : prod.status
    return { ...prod, options: updatedOptions, status: nextStatus }
  })
}

/* ── 일별 날짜 네비 ── */
function DayNav({ day, setDay }: { day: string; setDay: (d: string) => void }) {
  const today    = getToday()
  const isFuture = day >= today
  return (
    <div style={{ display:'flex', alignItems:'center', gap:5 }}>
      <button onClick={() => setDay(shiftDay(day, -1))}
        style={{ width:26, height:26, borderRadius:6, border:'1.5px solid #e2e8f0', background:'white', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
        <ChevronLeft size={12}/>
      </button>
      <span style={{ fontSize: '11.5px', fontWeight:800, color:'#0f172a', minWidth:120, textAlign:'center', whiteSpace:'nowrap' }}>
        {fmtDayLabel(day)}
      </span>
      <button onClick={() => setDay(shiftDay(day, 1))} disabled={isFuture}
        style={{ width:26, height:26, borderRadius:6, border:'1.5px solid #e2e8f0', background:'white', cursor:isFuture?'not-allowed':'pointer', opacity:isFuture?0.4:1, display:'flex', alignItems:'center', justifyContent:'center' }}>
        <ChevronRight size={12}/>
      </button>
      <button onClick={() => setDay(today)}
        style={{ fontSize: '10.5px', fontWeight:700, color:'#2563eb', background:'#eff6ff', border:'none', borderRadius:6, padding:'4px 9px', cursor:'pointer' }}>
        오늘
      </button>
    </div>
  )
}

/* ── 입고확정 표시. 브라우저 저장이 가득 차도 입고 반영을 실패로 보이지 않게 한다. ── */
const CONFIRMED_KEY = 'pm_receive_confirmed_v1'

type ConfirmedDoc = { keys: string[]; updatedAt: string }

function parseConfirmedRaw(raw: unknown): ConfirmedDoc {
  if (Array.isArray(raw)) {
    return { keys: raw.filter((x): x is string => typeof x === 'string'), updatedAt: '' }
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as ConfirmedDoc).keys)) {
    const doc = raw as ConfirmedDoc
    return {
      keys: doc.keys.filter((x): x is string => typeof x === 'string'),
      updatedAt: String(doc.updatedAt ?? ''),
    }
  }
  return { keys: [], updatedAt: '' }
}

function readConfirmedLocal(): ConfirmedDoc {
  if (typeof window === 'undefined') return { keys: [], updatedAt: '' }
  try { return parseConfirmedRaw(JSON.parse(localStorage.getItem(CONFIRMED_KEY) || 'null')) }
  catch { return { keys: [], updatedAt: '' } }
}

function pickConfirmed(local: ConfirmedDoc, idb: ConfirmedDoc | null): string[] {
  if (!idb || (idb.keys.length === 0 && !idb.updatedAt)) return local.keys
  if (!local.updatedAt && idb.updatedAt) return idb.keys
  if (local.updatedAt && !idb.updatedAt) return local.keys
  if (local.updatedAt && idb.updatedAt) return local.updatedAt >= idb.updatedAt ? local.keys : idb.keys
  return [...new Set([...local.keys, ...idb.keys])]
}

function saveConfirmedKeys(keys: Set<string>) {
  const doc: ConfirmedDoc = { keys: [...keys], updatedAt: new Date().toISOString() }
  void idbSet(CONFIRMED_KEY, doc).catch(() => {})
  const json = JSON.stringify(doc)
  const write = () => {
    try { localStorage.setItem(CONFIRMED_KEY, json); return true } catch { return false }
  }
  if (write()) return
  evacuateOrderRegRawSync()
  dropRegenerableCaches()
  write()
}

/* ── 초기 폼 상태 ── */
const EMPTY_FORM = () => ({
  order_date: getToday(),
  supplier: '',
  items: [{ product_code: '', option_name: '', barcode: '', qty: '' }],
})

/* ── 오른쪽 패널 펼친 아이템 타입 ── */
interface RcItem {
  purchaseId:   string
  itemIndex:    number
  product_code: string
  option_name:  string
  barcode:      string
  received:     number
  confirmed:    boolean
  prodId:       string
  prodAbbr:     string
  optImage:     string
}

/* ── 바코드 기준 합산된 아이템 타입 ── */
interface RcItemMerged {
  mergeKey:      string       // barcode 또는 product_code|||option_name
  barcode:       string
  product_code:  string
  option_name:   string
  totalReceived: number       // 합산 수량
  sourceItems:   RcItem[]     // 원본 아이템 목록
  confirmed:     boolean      // 모든 원본이 확정
  prodId:        string
  prodAbbr:      string
  optImage:      string
}

function loadLocalSet(): Set<string> {
  return new Set(readConfirmedLocal().keys)
}

export default function ReceiveManagePage() {
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [products,  setProducts]  = useState<PmProduct[]>([])
  const [saving,    setSaving]    = useState(false)

  /* 오른쪽 날짜 네비 (일별) */
  const [day, setDay] = useState(getToday())

  /* 체크박스 */
  const [selectedKeys,  setSelectedKeys]  = useState<Set<string>>(new Set())

  /* 확정된 아이템 키 */
  const [confirmedKeys, setConfirmedKeys] = useState<Set<string>>(() => loadLocalSet())

  /* 입고 등록 모달 */
  const [isAdd, setIsAdd] = useState(false)
  const [form,  setForm]  = useState(EMPTY_FORM)
  const fileInputRef = useRef<HTMLInputElement>(null)

  /* 개별 아이템 수정/삭제 */
  const [editItem,       setEditItem]       = useState<{ purchase: Purchase; itemIndex: number } | null>(null)
  const [editItemForm,   setEditItemForm]   = useState<PurchaseItem | null>(null)
  const [deleteItem,     setDeleteItem]     = useState<{ purchase: Purchase; itemIndex: number } | null>(null)
  /* 발주 그룹 전체 삭제 */
  const [deletePurchase, setDeletePurchase] = useState<Purchase | null>(null)
  /* 일별 전체 삭제 */
  const [deleteAllDayOpen, setDeleteAllDayOpen] = useState(false)

  /* 미입고 선택 → 입고확정 */
  const [miSelected,    setMiSelected]    = useState<Set<string>>(new Set())
  const [miQtys,        setMiQtys]        = useState<Record<string, string>>({})
  /* 미입고 수량 수정값. 저장 전에는 목록 숫자와 따로 둔다. */
  const [miEditQtys,    setMiEditQtys]    = useState<Record<string, string>>({})
  const [loadedImages,  setLoadedImages]  = useState<Record<string, string>>({})
  const [optImageFetchGen, setOptImageFetchGen] = useState(0)

  /* ── 데이터 로드 ── */
  const loadPurchases = useCallback(async () => {
    const data = await apiFetchPurchases()
    setPurchases(data)
  }, [])
  const loadProducts = useCallback(async (force = false): Promise<PmProduct[] | null> => {
    if (!force) {
      try {
        const raw = localStorage.getItem(CACHE_KEY)
        if (raw) {
          const { ts, data } = JSON.parse(raw)
          if (Date.now() - ts < CACHE_TTL && Array.isArray(data) && data.length > 0) {
            setProducts(data as PmProduct[])
            return data as PmProduct[]
          }
        }
      } catch { /* ignore */ }
    }
    try {
      const res = await fetch(`/api/pm-products${force ? `?t=${Date.now()}` : ''}`, { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data)) {
          setProducts(data as PmProduct[])
          try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data })) } catch { /* ignore */ }
          return data as PmProduct[]
        }
      }
    } catch { /* ignore */ }
    return null
  }, [])
  useEffect(() => { loadPurchases(); loadProducts() }, [loadPurchases, loadProducts])

  useEffect(() => {
    let cancel = false
    void idbGet<unknown>(CONFIRMED_KEY).then(saved => {
      if (cancel) return
      const idb = saved == null ? null : parseConfirmedRaw(saved)
      const keys = pickConfirmed(readConfirmedLocal(), idb)
      setConfirmedKeys(new Set(keys))
    })
    return () => { cancel = true }
  }, [])

  /* ── 상품관리탭 발주·입고 변경 → 미입고 내역 실시간 반영 ── */
  useEffect(() => {
    const reload = () => {
      setOptImageFetchGen(n => n + 1)
      void loadProducts(true)
    }
    const onStorage = (e: StorageEvent) => {
      if (
        e.key === PM_PRODUCTS_CACHE_SYNC_KEY ||
        e.key === CACHE_KEY ||
        e.key === 'pm_products_mapping_signal'
      ) {
        reload()
      }
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('pm_products_cache_sync', reload)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pm_products_cache_sync', reload)
    }
  }, [loadProducts])

  /* 서버 수량 반영 후 이 화면과 상품관리 목록을 바로 맞춘다 */
  const commitQty = async (deltas: SyncDelta[]) => {
    const rows = deltas.filter(d => d.prodId && (d.orderedDelta !== 0 || d.receivedDelta !== 0))
    if (!rows.length) return products
    await syncProductQty(products, rows)
    // 미입고 목록은 서버의 received를 기준으로 다시 그린다. 로컬 추정만 하면 반영 누락이 화면에 남을 수 있다.
    const fresh = await loadProducts(true)
    const updated = fresh ?? applyProductDeltas(products, rows)
    if (!fresh) {
      setProducts(updated)
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data: updated })) } catch { /* ignore */ }
    }
    broadcastPmProductsCacheSync()
    try { localStorage.setItem('pm_products_mapping_signal', Date.now().toString()) } catch { /* ignore */ }
    return updated
  }

  /* ── uKey: 미입고 항목 고유키 ── */
  const uKey = (u: { prodId: string; barcode: string; optName: string }) =>
    `${u.prodId}||${u.barcode || u.optName}`

  /* ── 왼쪽: 미입고 목록 (pm_products 기준 ordered > received, 상품코드·바코드 오름차순) ── */
  const unreceivedList = useMemo(() => {
    const list: {
      prodId: string; prodCode: string; abbr: string; optName: string
      barcode: string; image: string; qty: number
    }[] = []
    for (const prod of products) {
      for (const opt of prod.options) {
        const unreceived = (opt.ordered || 0) - (opt.received || 0)
        if (unreceived > 0) {
          list.push({
            prodId:   prod.id,
            prodCode: prod.code,
            abbr:     prod.abbr || prod.name || prod.code,
            optName:  opt.name || opt.korean_name || '',
            barcode:  opt.barcode || '',
            image:    opt.image   || '',
            qty:      unreceived,
          })
        }
      }
    }
    return list.sort((a, b) => {
      const c = a.prodCode.localeCompare(b.prodCode)
      if (c !== 0) return c
      return (a.barcode || '').localeCompare(b.barcode || '')
    })
  }, [products])

  /* ── 오른쪽: 날짜 필터 입고 목록 (일별) ── */
  const rcPurchases = useMemo(() =>
    purchases
      .filter(p => p.status !== 'ordered' && p.status !== 'cancelled')
      .filter(p => {
        const ref = (p.received_at ?? p.order_date).slice(0, 10)
        return ref === day
      })
      .sort((a, b) => {
        const aD = (a.received_at ?? a.order_date).slice(0, 10)
        const bD = (b.received_at ?? b.order_date).slice(0, 10)
        return aD.localeCompare(bD)
      })
  , [purchases, day])

  /* ── 오른쪽: 펼친 아이템 목록 (상품코드·옵션·바코드 오름차순) ── */
  const rcItems = useMemo((): RcItem[] => {
    const items: RcItem[] = []
    for (const p of rcPurchases) {
      for (let i = 0; i < p.items.length; i++) {
        const item = p.items[i]
        const barcode  = item.barcode || ''
        const itemKey  = `${p.id}|${i}`

        let prodId = '', prodAbbr = '', optImage = ''
        const hit = resolveReceiveTarget(products, barcode, item.product_code, item.option_name)
        if (hit) {
          prodId = hit.prod.id
          prodAbbr = hit.prod.abbr || hit.prod.name
          optImage = hit.opt.image || ''
        }

        items.push({
          purchaseId: p.id, itemIndex: i,
          product_code: item.product_code, option_name: item.option_name,
          barcode, received: item.received,
          confirmed: confirmedKeys.has(itemKey),
          prodId, prodAbbr, optImage,
        })
      }
    }
    return items.sort((a, b) => {
      const c = a.product_code.localeCompare(b.product_code)
      if (c !== 0) return c
      const o = (a.option_name || '').localeCompare(b.option_name || '')
      if (o !== 0) return o
      return (a.barcode || '').localeCompare(b.barcode || '')
    })
  }, [rcPurchases, products, confirmedKeys])

  /* ── 바코드 기준 합산 목록 (같은 바코드는 수량 합계로 1행 표시) ── */
  const rcItemsMerged = useMemo((): RcItemMerged[] => {
    const groups = new Map<string, RcItemMerged>()
    for (const item of rcItems) {
      const key = (item.barcode || '').trim() || `${item.product_code}|||${item.option_name}`
      if (!groups.has(key)) {
        groups.set(key, {
          mergeKey: key,
          barcode: item.barcode,
          product_code: item.product_code,
          option_name: item.option_name,
          totalReceived: 0,
          sourceItems: [],
          confirmed: true,
          prodId: item.prodId || '',
          prodAbbr: item.prodAbbr || '',
          optImage: item.optImage || '',
        })
      }
      const g = groups.get(key)!
      g.totalReceived += item.received
      g.sourceItems.push(item)
      if (!g.prodId   && item.prodId)   g.prodId   = item.prodId
      if (!g.prodAbbr && item.prodAbbr) g.prodAbbr = item.prodAbbr
      if (!g.optImage && item.optImage) g.optImage = item.optImage
    }
    for (const g of groups.values()) {
      g.confirmed = g.sourceItems.every(i => confirmedKeys.has(`${i.purchaseId}|${i.itemIndex}`))
    }
    return [...groups.values()].sort((a, b) => {
      const c = a.product_code.localeCompare(b.product_code)
      if (c !== 0) return c
      const o = (a.option_name || '').localeCompare(b.option_name || '')
      if (o !== 0) return o
      return (a.barcode || '').localeCompare(b.barcode || '')
    })
  }, [rcItems, confirmedKeys])

  /* ── 이미지 배치 로딩 ── */
  const imageProdIdsKey = useMemo(
    () => [...new Set([
      ...unreceivedList.map(u => u.prodId),
      ...rcItems.map(i => i.prodId),
    ])].filter(Boolean).sort().join(','),
    [unreceivedList, rcItems]
  )
  useEffect(() => {
    if (!imageProdIdsKey) return
    const prodIds = imageProdIdsKey.split(',').filter(Boolean)
    let cancelled = false
    const chunks: string[][] = []
    for (let i = 0; i < prodIds.length; i += 20) chunks.push(prodIds.slice(i, i + 20))
    ;(async () => {
      for (const chunk of chunks) {
        if (cancelled) break
        try {
          const res = await fetch(`/api/pm-products?imageIds=${chunk.join(',')}`, { cache: 'no-store' })
          if (!res.ok || cancelled) continue
          const data = await res.json() as Array<{ id: string; options?: Array<{ barcode?: string; image?: string }> }>
          if (!Array.isArray(data)) continue
          const imgs: Record<string, string> = {}
          data.forEach(prod => (prod.options ?? []).forEach(o => {
            const b = (o.barcode && String(o.barcode).trim()) || ''
            if (b && o.image) imgs[b] = o.image
          }))
          if (!cancelled && Object.keys(imgs).length > 0) setLoadedImages(prev => ({ ...prev, ...imgs }))
        } catch { /* ignore */ }
      }
    })()
    return () => { cancelled = true }
  }, [imageProdIdsKey, optImageFetchGen])

  /* ── 입고확정 ── */
  const handleConfirm = async () => {
    const toConfirm = rcItems.filter(item => {
      const k = `${item.purchaseId}|${item.itemIndex}`
      return selectedKeys.has(k) && !confirmedKeys.has(k)
    })
    if (selectedKeys.size === 0) { alert('확정할 항목을 선택하세요.'); return }
    if (!toConfirm.length)       { alert('선택한 항목이 이미 모두 확정되었습니다.'); return }

    setSaving(true)
    try {
      const catalog = (await loadProducts(true)) ?? products
      if (!catalog.length) {
        alert('상품 목록을 불러오지 못해 입고확정을 하지 않았습니다.')
        return
      }

      type ResolvedLine = {
        item: RcItem
        prodId: string
        optName: string
        barcode: string
        qty: number
      }
      const resolved: ResolvedLine[] = []
      const missed: string[] = []
      for (const item of toConfirm) {
        const hit = resolveReceiveTarget(catalog, item.barcode, item.product_code, item.option_name)
        if (!hit) {
          missed.push(`${item.product_code || '-'} / ${item.option_name || '-'} / ${normBc(item.barcode) || '-'}`)
          continue
        }
        resolved.push({
          item,
          prodId: hit.prod.id,
          optName: hit.opt.name || hit.opt.korean_name || item.option_name,
          barcode: normBc(hit.opt.barcode) || normBc(item.barcode),
          qty: Number(item.received) || 0,
        })
      }
      if (missed.length > 0) {
        alert(`아래 품목은 상품 옵션을 찾지 못해 입고확정하지 않았습니다.\n${missed.map(s => `- ${s}`).join('\n')}`)
        return
      }

      const mergedDeltas: SyncDelta[] = []
      for (const line of resolved) {
        if (line.qty === 0) continue
        const existing = mergedDeltas.find(m =>
          m.prodId === line.prodId &&
          (line.barcode && m.barcode ? normKey(m.barcode) === normKey(line.barcode) : normKey(m.optName) === normKey(line.optName))
        )
        if (existing) existing.receivedDelta += line.qty
        else mergedDeltas.push({
          prodId: line.prodId,
          optName: line.optName,
          barcode: line.barcode || undefined,
          orderedDelta: 0,
          receivedDelta: line.qty,
        })
      }

      const before = new Map<string, number>()
      for (const d of mergedDeltas) {
        const key = `${d.prodId}||${normKey(d.barcode) || normKey(d.optName)}`
        const prev = optionReceived(catalog, d.prodId, d.barcode || '', d.optName)
        if (prev == null) {
          alert(`입고 전 수량을 확인하지 못해 입고확정하지 않았습니다.\n${d.optName} / ${d.barcode || '-'}`)
          return
        }
        before.set(key, prev)
      }

      let fresh: PmProduct[] | null = catalog
      let syncError = ''
      if (mergedDeltas.length) {
        try {
          const updated = await commitQty(mergedDeltas)
          fresh = updated
        } catch (e) {
          syncError = e instanceof Error ? e.message : String(e)
          fresh = await loadProducts(true)
        }
      }

      const appliedKeys = new Set<string>()
      const short: string[] = []
      if (mergedDeltas.length === 0) {
        for (const line of resolved) appliedKeys.add(`${line.item.purchaseId}|${line.item.itemIndex}`)
      } else if (!fresh) {
        if (!syncError) {
          for (const line of resolved) appliedKeys.add(`${line.item.purchaseId}|${line.item.itemIndex}`)
        }
      } else {
        const gainedOk = new Map<string, boolean>()
        for (const d of mergedDeltas) {
          const key = `${d.prodId}||${normKey(d.barcode) || normKey(d.optName)}`
          const prev = before.get(key) ?? 0
          const now = optionReceived(fresh, d.prodId, d.barcode || '', d.optName)
          const ok = now != null && now >= prev + d.receivedDelta
          gainedOk.set(key, ok)
          if (!ok) short.push(`${d.optName} / ${d.barcode || '-'} (${d.receivedDelta}개)`)
        }
        for (const line of resolved) {
          if (line.qty === 0) {
            appliedKeys.add(`${line.item.purchaseId}|${line.item.itemIndex}`)
            continue
          }
          const key = `${line.prodId}||${normKey(line.barcode) || normKey(line.optName)}`
          if (gainedOk.get(key)) appliedKeys.add(`${line.item.purchaseId}|${line.item.itemIndex}`)
        }
      }

      if (appliedKeys.size > 0) {
        const newKeys = new Set(confirmedKeys)
        for (const k of appliedKeys) newKeys.add(k)
        setConfirmedKeys(newKeys)
        saveConfirmedKeys(newKeys)
      }
      setSelectedKeys(new Set())

      if (short.length > 0 || syncError) {
        alert(
          `입고 수량이 상품에 반영되지 않은 품목이 있어 해당 품목은 확정하지 않았습니다.\n` +
          (short.length ? `${short.map(s => `- ${s}`).join('\n')}\n` : '') +
          (syncError ? syncError : '잠시 후 다시 입고확정해 주세요.')
        )
      }
    } catch (e) {
      alert(`입고 확정 실패: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  /* ── 미입고 선택 입고확정 ── */
  const handleConfirmFromUnreceived = async () => {
    const confirmed = unreceivedList.filter(u => miSelected.has(uKey(u)) && (Number(miQtys[uKey(u)]) || 0) > 0)
    if (!confirmed.length) { alert('입고 수량을 1개 이상 입력하세요.'); return }
    setSaving(true)
    try {
      const items: PurchaseItem[] = confirmed.map(u => ({
        product_code: u.prodCode, option_name: u.optName, barcode: u.barcode,
        ordered:  Number(miQtys[uKey(u)]) || 0,
        received: Number(miQtys[uKey(u)]) || 0,
      }))
      const { data: newPurchase, error } = await apiInsertPurchase({
        order_date: getToday(), supplier: '미입고확정',
        status: 'completed', ordered_at: new Date().toISOString(), received_at: new Date().toISOString(), items,
      })
      if (error) throw new Error(error)

      const deltas: SyncDelta[] = confirmed.map((u, i) => ({
        prodId: u.prodId, optName: items[i].option_name, barcode: normBc(u.barcode) || undefined,
        orderedDelta: 0, receivedDelta: items[i].received,
      })).filter(d => d.prodId && d.receivedDelta > 0)

      if (deltas.length !== confirmed.length) {
        throw new Error('상품 옵션을 찾지 못한 미입고 품목이 있어 수량을 반영하지 않았습니다.')
      }

      const catalog = products
      const before = deltas.map(d => optionReceived(catalog, d.prodId, d.barcode || '', d.optName))
      if (before.some(v => v == null)) throw new Error('입고 전 수량을 확인하지 못했습니다.')

      const fresh = deltas.length ? await commitQty(deltas) : catalog
      const short = deltas.filter((d, i) => {
        const now = optionReceived(fresh, d.prodId, d.barcode || '', d.optName)
        return now == null || now < (before[i] as number) + d.receivedDelta
      })
      if (short.length > 0) {
        throw new Error('입고 수량이 상품에 반영되지 않아 확정하지 않았습니다. 다시 시도해 주세요.')
      }

      // 수량이 반영된 뒤에만 확정 표시. 먼저 표시하면 미입고가 남은 채로 확정처럼 보인다.
      if (newPurchase) {
        const newCK = new Set(confirmedKeys)
        newPurchase.items.forEach((_, idx) => newCK.add(`${newPurchase.id}|${idx}`))
        setConfirmedKeys(newCK)
        saveConfirmedKeys(newCK)
      }

      await loadPurchases()
      setMiSelected(new Set()); setMiQtys({})
    } catch (e) {
      alert(`입고 확정 실패: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  /* ── 미입고 선택 삭제: 발주·미입고를 바코드 기준으로 줄인다 ── */
  const handleDeleteUnreceived = async () => {
    const targets = unreceivedList.filter(u => miSelected.has(uKey(u)) && u.qty > 0)
    if (!targets.length) { alert('삭제할 미입고 품목을 선택하세요.'); return }
    if (!window.confirm(`선택한 ${targets.length}개 품목을 미입고 내역에서 삭제할까요?\n상품관리의 해당 바코드 발주수량과 미입고 수량도 같이 줄어듭니다.`)) return
    setSaving(true)
    try {
      const deltas: SyncDelta[] = targets.map(u => ({
        prodId: u.prodId,
        optName: u.optName,
        barcode: normBc(u.barcode) || undefined,
        orderedDelta: -u.qty,
        receivedDelta: 0,
      }))
      await commitQty(deltas)
      setMiSelected(new Set())
      setMiQtys({})
      setMiEditQtys({})
    } catch (e) {
      alert(`삭제 실패: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  const miEditDirty = unreceivedList.filter(u => {
    const raw = miEditQtys[uKey(u)]
    if (raw == null || raw.trim() === '') return false
    const next = Number(raw)
    return Number.isInteger(next) && next !== u.qty
  })

  /* ── 미입고 수량 저장: 발주수량을 고쳐 미입고(발주-입고)가 입력값과 같아지게 한다 ── */
  const handleSaveUnreceivedQty = async () => {
    const changes: { u: typeof unreceivedList[number]; next: number }[] = []
    for (const u of unreceivedList) {
      const raw = miEditQtys[uKey(u)]
      if (raw == null || raw.trim() === '') continue
      const next = Number(raw)
      if (!Number.isInteger(next) || next < 0) {
        alert(`${u.prodCode} / ${u.optName || u.barcode || '-'} 미입고 수량은 0 이상의 정수로 입력하세요.`)
        return
      }
      if (next !== u.qty) changes.push({ u, next })
    }
    if (!changes.length) { alert('수정한 미입고 수량이 없습니다.'); return }

    setSaving(true)
    try {
      const catalog = (await loadProducts(true)) ?? products
      const deltas: SyncDelta[] = []
      for (const { u, next } of changes) {
        const hit = resolveReceiveTarget(catalog, u.barcode, u.prodCode, u.optName)
        if (!hit) {
          alert(`${u.prodCode} / ${u.optName || '-'} 상품 옵션을 찾지 못해 저장하지 않았습니다.`)
          return
        }
        const ordered = hit.opt.ordered || 0
        const received = hit.opt.received || 0
        const current = ordered - received
        if (current !== u.qty) {
          alert(`${u.prodCode} / ${u.optName || '-'} 미입고 수량이 바뀌었습니다. 화면을 확인한 뒤 다시 저장해 주세요.`)
          setMiEditQtys({})
          return
        }
        deltas.push({
          prodId: hit.prod.id,
          optName: hit.opt.name || hit.opt.korean_name || u.optName,
          barcode: normBc(hit.opt.barcode) || normBc(u.barcode) || undefined,
          orderedDelta: next - current,
          receivedDelta: 0,
        })
      }

      const fresh = await commitQty(deltas)
      const missed = changes.filter(({ u, next }) => {
        const hit = resolveReceiveTarget(fresh, u.barcode, u.prodCode, u.optName)
        if (!hit) return next !== 0
        return ((hit.opt.ordered || 0) - (hit.opt.received || 0)) !== next
      })
      if (missed.length > 0) {
        alert('미입고 수량이 저장되지 않은 품목이 있습니다. 다시 저장해 주세요.')
        return
      }

      setMiEditQtys({})
      setMiQtys(prev => {
        const nq = { ...prev }
        for (const { u, next } of changes) {
          const k = uKey(u)
          if (nq[k] == null) continue
          const typed = Number(nq[k]) || 0
          if (next <= 0) delete nq[k]
          else if (typed > next || typed === u.qty) nq[k] = String(next)
        }
        return nq
      })
      setMiSelected(prev => {
        const ns = new Set(prev)
        for (const { u, next } of changes) {
          if (next <= 0) ns.delete(uKey(u))
        }
        return ns
      })
    } catch (e) {
      alert(`미입고 수량 저장 실패: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  /* ── 아이템 1개 수정 저장 ── */
  const handleItemEditSave = async () => {
    if (!editItem || !editItemForm) return
    setSaving(true)
    const { purchase, itemIndex } = editItem
    const oldItem = purchase.items[itemIndex]
    const newItem = editItemForm
    const k = `${purchase.id}|${itemIndex}`
    const wasConfirmed = confirmedKeys.has(k)

    // 확정된 아이템만 재고 차이 반영 (바코드 우선 매칭)
    const rD = wasConfirmed ? newItem.received - oldItem.received : 0
    if (rD !== 0) {
      const bc = (newItem.barcode || oldItem.barcode || '').trim()
      let prodId = ''
      if (bc) {
        for (const prod of products) {
          if (prod.options.find(o => (o.barcode || '').trim() === bc)) { prodId = prod.id; break }
        }
      }
      if (!prodId) {
        const prod = products.find(p => p.code === newItem.product_code || p.code === oldItem.product_code)
        prodId = prod?.id ?? ''
      }
      if (prodId) {
        await syncProductQty(products, [{ prodId, optName: newItem.option_name, barcode: bc || undefined, orderedDelta: 0, receivedDelta: rD }])
      }
    }

    const newItems = [...purchase.items]
    newItems[itemIndex] = { ...newItem }
    await apiUpdatePurchase(purchase.id, { items: newItems })

    localStorage.removeItem(CACHE_KEY)
    try {
      window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
      localStorage.setItem('pm_products_mapping_signal', Date.now().toString())
    } catch { /* ignore */ }

    await loadPurchases(); await loadProducts(true)
    setEditItem(null); setEditItemForm(null); setSaving(false)
  }

  /* ── 아이템 1개 삭제 ── */
  const handleItemDelete = async () => {
    if (!deleteItem) return
    setSaving(true)
    const { purchase, itemIndex } = deleteItem
    const item = purchase.items[itemIndex]
    const k    = `${purchase.id}|${itemIndex}`
    // confirmedKeys에 있거나 purchase 자체가 completed/partial이면 수량 역산
    const wasConfirmed = confirmedKeys.has(k) ||
      purchase.status === 'completed' || purchase.status === 'partial'

    // 확정됐던 아이템이면 재고에서 차감 (바코드 우선 매칭)
    if (wasConfirmed && item.received > 0) {
      const bc = (item.barcode || '').trim()
      let prodId = ''
      if (bc) {
        for (const prod of products) {
          if (prod.options.find(o => (o.barcode || '').trim() === bc)) { prodId = prod.id; break }
        }
      }
      if (!prodId) {
        const prod = products.find(pr => pr.code === item.product_code)
        prodId = prod?.id ?? ''
      }
      if (prodId) {
        await syncProductQty(products, [{ prodId, optName: item.option_name, barcode: bc || undefined, orderedDelta: 0, receivedDelta: -item.received }])
      }
    }

    const newItems = purchase.items.filter((_, i) => i !== itemIndex)
    if (newItems.length === 0) {
      // 마지막 아이템이면 발주 레코드 자체 삭제
      await apiDeletePurchase(purchase.id)
      const newCK = new Set([...confirmedKeys].filter(ck => !ck.startsWith(`${purchase.id}|`)))
      setConfirmedKeys(newCK)
      saveConfirmedKeys(newCK)
    } else {
      await apiUpdatePurchase(purchase.id, { items: newItems })
      if (wasConfirmed) {
        const newCK = new Set(confirmedKeys); newCK.delete(k)
        setConfirmedKeys(newCK)
        saveConfirmedKeys(newCK)
      }
    }

    localStorage.removeItem(CACHE_KEY)
    try {
      window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
      localStorage.setItem('pm_products_mapping_signal', Date.now().toString())
    } catch { /* ignore */ }

    await loadPurchases(); await loadProducts(true)
    setDeleteItem(null); setSaving(false)
  }

  /* ── 발주 그룹 전체 삭제: 모든 입고수량 역산 후 발주 레코드 삭제 ── */
  const handlePurchaseDelete = async () => {
    if (!deletePurchase) return
    setSaving(true)
    const deltas: SyncDelta[] = []
    for (let i = 0; i < deletePurchase.items.length; i++) {
      const item = deletePurchase.items[i]
      if (item.received <= 0) continue
      // confirmedKeys 또는 purchase 상태가 completed/partial이면 수량 역산
      const isConfirmed = confirmedKeys.has(`${deletePurchase.id}|${i}`) ||
        deletePurchase.status === 'completed' || deletePurchase.status === 'partial'
      if (!isConfirmed) continue
      const bc = (item.barcode || '').trim()
      let prodId = ''
      if (bc) {
        for (const prod of products) {
          if (prod.options.find(o => (o.barcode || '').trim() === bc)) { prodId = prod.id; break }
        }
      }
      if (!prodId) {
        const prod = products.find(pr => pr.code === item.product_code)
        prodId = prod?.id ?? ''
      }
      if (prodId) {
        deltas.push({ prodId, optName: item.option_name, barcode: bc || undefined, orderedDelta: 0, receivedDelta: -item.received })
      }
    }
    if (deltas.length) await syncProductQty(products, deltas)
    await apiDeletePurchase(deletePurchase.id)
    const newCK = new Set([...confirmedKeys].filter(k => !k.startsWith(`${deletePurchase.id}|`)))
    setConfirmedKeys(newCK)
    saveConfirmedKeys(newCK)
    localStorage.removeItem(CACHE_KEY)
    try {
      window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
      localStorage.setItem('pm_products_mapping_signal', Date.now().toString())
    } catch { /* ignore */ }
    await loadPurchases()
    await loadProducts(true)
    setDeletePurchase(null)
    setSaving(false)
  }

  /* ── 일별 입고 목록 전체 삭제: 해당 날짜 rcPurchases 모두 역산 후 삭제 ── */
  const handleDeleteAllDay = async () => {
    if (rcPurchases.length === 0) return
    setSaving(true)
    // 모든 발주의 수량 역산 델타를 한번에 수집
    const allDeltas: SyncDelta[] = []
    for (const purchase of rcPurchases) {
      for (let i = 0; i < purchase.items.length; i++) {
        const item = purchase.items[i]
        if (item.received <= 0) continue
        const isConfirmed = confirmedKeys.has(`${purchase.id}|${i}`) ||
          purchase.status === 'completed' || purchase.status === 'partial'
        if (!isConfirmed) continue
        const bc = (item.barcode || '').trim()
        let prodId = ''
        if (bc) {
          for (const prod of products) {
            if (prod.options.find(o => (o.barcode || '').trim() === bc)) { prodId = prod.id; break }
          }
        }
        if (!prodId) {
          const prod = products.find(pr => pr.code === item.product_code)
          prodId = prod?.id ?? ''
        }
        if (prodId) {
          allDeltas.push({ prodId, optName: item.option_name, barcode: bc || undefined, orderedDelta: 0, receivedDelta: -item.received })
        }
      }
    }
    // 수량 역산 (한번에 처리)
    if (allDeltas.length) await syncProductQty(products, allDeltas)
    // 모든 발주 레코드 삭제
    await Promise.all(rcPurchases.map(p => apiDeletePurchase(p.id)))
    // confirmedKeys 정리
    const purgeIds = new Set(rcPurchases.map(p => p.id))
    const newCK = new Set([...confirmedKeys].filter(k => !purgeIds.has(k.split('|')[0])))
    setConfirmedKeys(newCK)
    saveConfirmedKeys(newCK)
    localStorage.removeItem(CACHE_KEY)
    try {
      window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
      localStorage.setItem('pm_products_mapping_signal', Date.now().toString())
    } catch { /* ignore */ }
    await loadPurchases()
    await loadProducts(true)
    setDeleteAllDayOpen(false)
    setSaving(false)
  }

  /* ── 파일 업로드 ──
     [패킹리스트(装箱单) 시트 우선]
       E열 29행~ = 상품 바코드, I열 29행~ = 입고수량
     [그 외 시트 / 폴백]
       1. W로 시작하는 상품코드만 표시
       2. 한국어 옵션명 → pm_products의 영어 옵션명(name)으로 자동변환
       3. 바코드 자동완성
       4. 상품코드 내림차순 정렬
  ── */
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = (ev) => {
      try {
        const wb = XLSX.read(ev.target?.result, { type: 'binary' })

        let parsedItems: { product_code:string; option_name:string; barcode:string; qty:string }[] = []
        let dateVal = ''; let supplierVal = ''

        /* 패킹리스트(装箱单) 시트 탐색 */
        const packingSheetName = wb.SheetNames.find(name =>
          name.includes('装箱单') || name.includes('패킹리스트')
        )

        if (packingSheetName) {
          /* ── 패킹리스트(装箱单): 헤더명으로 컬럼 동적 탐색
             - 바코드: '款号' 또는 '품번'이 포함된 열
             - 수량:   '수량' 또는 '数量'이 포함된 열 ── */
          const ws  = wb.Sheets[packingSheetName]
          const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' })

          /* 헤더 행 탐색: 어느 열이든 '款号' 또는 '품번' 포함 셀 있는 행 */
          const hIdx = aoa.findIndex(row =>
            (row as unknown[]).some(cell =>
              String(cell).includes('款号') || String(cell).includes('품번')
            )
          )
          if (hIdx >= 0) {
            const headerRow = aoa[hIdx] as unknown[]
            /* 바코드·수량 열 인덱스를 헤더명으로 동적 결정 */
            const barcodeCol = headerRow.findIndex(c =>
              String(c).includes('款号') || String(c).includes('품번')
            )
            const qtyCol = headerRow.findIndex(c =>
              String(c).includes('수량') || String(c).includes('数量')
            )
            if (barcodeCol >= 0 && qtyCol >= 0) {
              /* 데이터 행: 바코드 열에 영문+숫자 값이 있는 행만 처리 */
              const dataRows = aoa.slice(hIdx + 1).filter(row => {
                const bc = String((row as unknown[])[barcodeCol] || '').trim()
                return bc && /^[A-Za-z0-9]/.test(bc) && !bc.includes('합계') && !bc.includes('총')
              })
              parsedItems = dataRows.map(row => {
                const r = row as unknown[]
                const barcode = String(r[barcodeCol] || '').trim()
                const qty     = String(r[qtyCol] || '').trim()
                let product_code = ''
                let option_name  = ''
                for (const prod of products) {
                  const opt = prod.options.find(o => normKey(o.barcode) === normKey(barcode))
                  if (opt) {
                    product_code = prod.code
                    option_name  = opt.name || ''
                    break
                  }
                }
                return { product_code, option_name, barcode, qty }
              }).filter(i => i.barcode && Number(i.qty) > 0)
            }
          }
        } else {
          /* ── 폴백: 첫 번째 시트 기존 로직 ── */
          const ws  = wb.Sheets[wb.SheetNames[0]]
          const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '', header: 'A' })

          /* 헤더 행 탐색 (B열이 '품번' | '상품코드' 포함) */
          const headerIdx = raw.findIndex(row =>
            String(row['B'] || '').trim().includes('품번') ||
            String(row['B'] || '').trim().includes('상품코드') ||
            String(row['B'] || '').toLowerCase().trim() === 'product_code'
          )

          if (headerIdx >= 0) {
            /* ── 패킹리스트 형식: B=품번, D=컬러, E=수량 ── */
            const dataRows = raw.slice(headerIdx + 2)
              .filter(row =>
                String(row['B'] || '').trim() &&
                !String(row['B'] || '').includes('합계') &&
                !String(row['B'] || '').includes('총')
              )
            parsedItems = dataRows.map(row => ({
              product_code: String(row['B'] || '').trim(),
              option_name:  String(row['D'] || '').trim(),
              barcode:      '',
              qty:          String(row['E'] || '').trim(),
            })).filter(i => i.product_code && i.qty && Number(i.qty) > 0)
          } else {
            /* ── 기존 헤더 기반 파싱 ── */
            const allRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' })
            if (!allRows.length) return
            const COL = {
              product_code: ['상품코드','product_code','상품 코드','코드','품번'],
              option_name:  ['옵션명','option_name','옵션','옵션 명','옵션이름','컬러','색상','color'],
              barcode:      ['바코드','barcode','바 코드','BARCODE'],
              qty:          ['입고수량','수량','입고 수량','qty','QTY','Qty','입고량'],
              order_date:   ['입고일','입고일자','날짜','date','입고 일자'],
              supplier:     ['구매처','공급처','supplier','거래처'],
            }
            const headers   = Object.keys(allRows[0])
            const findCol   = (keys: string[]) =>
              headers.find(h => keys.map(k => k.toLowerCase()).includes(h.toLowerCase())) ?? ''
            const cCode = findCol(COL.product_code); const cOpt = findCol(COL.option_name)
            const cBar  = findCol(COL.barcode);      const cQty = findCol(COL.qty)
            const cDate = findCol(COL.order_date);   const cSup = findCol(COL.supplier)
            parsedItems = allRows
              .map(row => ({
                product_code: String(row[cCode] ?? '').trim(),
                option_name:  String(row[cOpt]  ?? '').trim(),
                barcode:      String(row[cBar]  ?? '').trim(),
                qty:          String(row[cQty]  ?? '').trim(),
              }))
              .filter(i => i.product_code || i.barcode)
            if (cDate) dateVal     = String(allRows[0][cDate] ?? '').slice(0, 10)
            if (cSup)  supplierVal = String(allRows[0][cSup]  ?? '').trim()
          }

          /* ── 1. W로 시작하는 상품코드만 (폴백 포맷에만 적용) ── */
          parsedItems = parsedItems.filter(i =>
            i.product_code.toUpperCase().startsWith('W')
          )
        }

        /* ── 2. 영어 옵션명 자동변환 + 3. 바코드 자동완성 ── */
        parsedItems = parsedItems.map(item => {
          const prod = products.find(p => p.code === item.product_code)
          if (!prod) return item

          /* korean_name 또는 name으로 옵션 매칭 */
          const opt = prod.options.find(o => {
            const kn = (o.korean_name || '').trim()
            const en = (o.name || '').trim()
            const q  = item.option_name.trim()
            return kn === q || en === q ||
              (kn && kn.includes(q)) || (q && q.includes(kn)) ||
              (en && en.includes(q)) || (q && q.includes(en))
          })

          if (!opt) return item
          return {
            ...item,
            option_name: opt.name || item.option_name,
            barcode:     opt.barcode || item.barcode,
          }
        })

        /* ── 4. 상품코드 내림차순 정렬 ── */
        parsedItems = parsedItems.sort((a, b) => b.product_code.localeCompare(a.product_code))

        if (!parsedItems.length) {
          alert('파싱 가능한 데이터가 없습니다. 파일 형식을 확인해 주세요.')
          return
        }
        setForm(f => ({
          // 입고일은 등록 창에서 고른 날짜를 유지한다. 파일을 고른 뒤에도 과거 입고일이 오늘로 바뀌지 않게 한다.
          order_date: f.order_date || dateVal,
          supplier:   supplierVal || f.supplier,
          items:      parsedItems,
        }))
      } catch (err) {
        console.error(err); alert('파일 파싱 오류가 발생했습니다.')
      } finally {
        if (fileInputRef.current) fileInputRef.current.value = ''
      }
    }
    reader.readAsBinaryString(file)
  }

  /* ── 입고 등록 모달 닫기 (폼 리셋 포함) ── */
  const closeAddModal = () => {
    setIsAdd(false)
    setForm(EMPTY_FORM)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  /* ── 입고 등록 ── */
  const handleAdd = async () => {
    if (!form.order_date) return
    const items: PurchaseItem[] = form.items
      .filter(i => i.product_code || i.barcode)
      .map(i => {
        const hit = resolveReceiveTarget(products, i.barcode, i.product_code, i.option_name)
        return {
          product_code: hit?.prod.code || i.product_code,
          option_name: hit?.opt.name || i.option_name,
          barcode: normBc(hit?.opt.barcode) || normBc(i.barcode),
          ordered: Number(i.qty) || 0,
          received: Number(i.qty) || 0,
        }
      })
    if (!items.length) return
    setSaving(true)
    const receiveDay = form.order_date.slice(0, 10)
    const payload = {
      order_date: receiveDay,
      supplier: form.supplier || '직접입고', status: 'completed' as const,
      ordered_at: new Date().toISOString(),
      // 목록은 received_at의 날짜로 묶는다. 지금 시각을 넣으면 과거 입고일이 오늘 목록으로 간다.
      received_at: `${receiveDay}T12:00:00.000Z`,
      items,
    }
    const { error } = await apiInsertPurchase(payload)
    if (error) {
      alert(`입고 등록 실패: ${error}`)
      setSaving(false)
      return
    }
    await loadPurchases()
    setDay(receiveDay)
    closeAddModal()
    setSaving(false)
  }

  /* KPI */
  const kpiQty = useMemo(() =>
    rcPurchases.reduce((s, p) => s + p.items.reduce((ss, i) => ss + i.received, 0), 0),
    [rcPurchases]
  )

  const L = ({ children }: { children: React.ReactNode }) => (
    <label style={{ display:'block', fontSize: '11.5px', fontWeight:800, color:'#475569', marginBottom:5 }}>{children}</label>
  )

  /* 전체 체크박스 */
  // 합산 목록 기준: 모든 merged 행의 모든 sourceItem이 선택됐는지
  const allChecked = rcItemsMerged.length > 0 && rcItemsMerged.every(m =>
    m.sourceItems.every(i => selectedKeys.has(`${i.purchaseId}|${i.itemIndex}`))
  )
  const toggleAll = (v: boolean) => {
    if (v) {
      const keys = new Set<string>()
      for (const m of rcItemsMerged) {
        for (const i of m.sourceItems) keys.add(`${i.purchaseId}|${i.itemIndex}`)
      }
      setSelectedKeys(keys)
    } else {
      setSelectedKeys(new Set())
    }
  }

  return (
    <div className="pm-page" style={{ display:'flex', flexDirection:'column', height:'100%', gap:10 }}>

      {/* ── 상단: KPI + 등록 버튼 ── */}
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', flexShrink:0 }}>
        <div style={{ display:'flex', gap:8 }}>
          {[
            { label:'당일 입고 건수',   value:rcPurchases.length,    color:'#059669', bg:'#f0fdf4' },
            { label:'입고 수량',        value:kpiQty,                color:'#1e293b', bg:'#f8fafc' },
            { label:'전체 미입고 종류', value:unreceivedList.length, color:unreceivedList.length>0?'#d97706':'#94a3b8', bg:unreceivedList.length>0?'#fffbeb':'#f8fafc' },
          ].map(c => (
            <div key={c.label} className="pm-card" style={{ padding:'8px 16px', background:c.bg, minWidth:130 }}>
              <p style={{ fontSize: '10px', fontWeight:800, color:'#94a3b8', marginBottom:2 }}>{c.label}</p>
              <p style={{ fontSize: '20px', fontWeight:900, color:c.color, lineHeight:1 }}>{c.value.toLocaleString()}</p>
            </div>
          ))}
        </div>
        <button onClick={() => setIsAdd(true)}
          style={{ display:'flex', alignItems:'center', gap:5, fontSize: '12.5px', fontWeight:800, color:'white', background:'#059669', border:'none', borderRadius:8, padding:'8px 16px', cursor:'pointer' }}>
          <Plus size={13}/>입고 등록
        </button>
      </div>

      {/* ── 2분할 메인 영역 ── */}
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10, flex:1, overflow:'hidden' }}>

        {/* ══ 왼쪽: 미입고 내역 ══ */}
        <div className="pm-card" style={{ display:'flex', flexDirection:'column', overflow:'hidden', padding:0 }}>
          <div style={{ padding:'10px 14px', borderBottom:'1px solid #f1f5f9', display:'flex', alignItems:'center', justifyContent:'space-between', flexShrink:0 }}>
            <div style={{ display:'flex', alignItems:'center', gap:8 }}>
              <span style={{ fontSize: '13px', fontWeight:800, color:'#0f172a' }}>미입고 내역</span>
              <span style={{ fontSize: '11px', color:'#94a3b8' }}>{unreceivedList.length}종</span>
              {miSelected.size > 0 && (
                <span style={{ fontSize: '11px', background:'#ecfdf5', color:'#059669', fontWeight:700, padding:'2px 8px', borderRadius:99 }}>
                  {miSelected.size}개 선택
                </span>
              )}
            </div>
            <div style={{ display:'flex', alignItems:'center', gap:8 }}>
              {miEditDirty.length > 0 && (
                <button onClick={() => void handleSaveUnreceivedQty()} disabled={saving}
                  style={{ fontSize: '11px', fontWeight:800, color:'white', background: saving ? '#a3a3a3' : '#2563eb', border:'none', borderRadius:6, padding:'4px 10px', cursor: saving ? 'not-allowed' : 'pointer' }}>
                  {saving ? '저장 중...' : `미입고 저장 (${miEditDirty.length})`}
                </button>
              )}
              {miSelected.size > 0 && (
                <button onClick={() => { setMiSelected(new Set()); setMiQtys({}) }}
                  style={{ fontSize: '11px', color:'#94a3b8', background:'none', border:'none', cursor:'pointer', fontWeight:700 }}>
                  선택 해제
                </button>
              )}
            </div>
          </div>
          <div style={{ flex:1, overflow:'auto' }}>
            {unreceivedList.length === 0
              ? (
                <div style={{ textAlign:'center', padding:'40px 0', color:'#94a3b8' }}>
                  <CheckCircle2 size={32} style={{ opacity:0.2, margin:'0 auto 10px' }}/>
                  <p style={{ fontSize: '13px', fontWeight:700 }}>미입고 상품이 없습니다</p>
                </div>
              )
              : (
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background:'#f8fafc', position:'sticky', top:0, zIndex:1 }}>
                      <th style={{ padding:'6px 8px', borderBottom:'1px solid #f1f5f9', width:32, textAlign:'center' }}>
                        <input type="checkbox"
                          checked={unreceivedList.length > 0 && unreceivedList.every(u => miSelected.has(uKey(u)))}
                          onChange={e => {
                            if (e.target.checked) {
                              const ns = new Set<string>(); const nq: Record<string,string> = {}
                              unreceivedList.forEach(u => { const k = uKey(u); ns.add(k); nq[k] = String(u.qty) })
                              setMiSelected(ns); setMiQtys(nq)
                            } else { setMiSelected(new Set()); setMiQtys({}) }
                          }} style={{ cursor:'pointer' }}/>
                      </th>
                      {['이미지','상품약어 / 옵션','바코드'].map(h => (
                        <th key={h} style={{ padding:'6px 8px', fontWeight:800, color:'#64748b', fontSize: '10.5px', textAlign:'center', borderBottom:'1px solid #f1f5f9', whiteSpace:'nowrap' }}>{h}</th>
                      ))}
                      <th style={{ padding:'6px 8px', fontWeight:800, color:'#64748b', fontSize: '10.5px', textAlign:'center', borderBottom:'1px solid #f1f5f9', whiteSpace:'nowrap', position:'sticky', right:0, background:'#f8fafc', zIndex:2 }}>미입고</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unreceivedList.map((u, idx) => {
                      const k = uKey(u)
                      const sel = miSelected.has(k)
                      const bc = (u.barcode || '').trim()
                      const img = (bc && loadedImages[bc]) || u.image
                      return (
                        <tr key={idx}
                          onClick={() => {
                            const ns = new Set(miSelected)
                            if (sel) { ns.delete(k); setMiQtys(q => { const nq = {...q}; delete nq[k]; return nq }) }
                            else { ns.add(k); setMiQtys(q => ({ ...q, [k]: String(u.qty) })) }
                            setMiSelected(ns)
                          }}
                          style={{ borderBottom:'1px solid #f8fafc', background: sel ? '#f0fdf4' : undefined, cursor:'pointer', transition:'background 0.12s' }}>
                          <td style={{ textAlign:'center', padding:'5px 8px' }} onClick={e => e.stopPropagation()}>
                            <input type="checkbox" checked={sel}
                              onChange={e => {
                                const ns = new Set(miSelected)
                                if (e.target.checked) { ns.add(k); setMiQtys(q => ({ ...q, [k]: String(u.qty) })) }
                                else { ns.delete(k); setMiQtys(q => { const nq = {...q}; delete nq[k]; return nq }) }
                                setMiSelected(ns)
                              }} style={{ cursor:'pointer' }}/>
                          </td>
                          <td style={{ textAlign:'center', padding:'5px 6px', width:46 }}>
                            {img
                              ? <img src={img} alt="" style={{ width:36, height:36, objectFit:'cover', borderRadius:6, border:'1px solid #e2e8f0', display:'block', margin:'0 auto' }}/>
                              : <div style={{ width:36, height:36, background:'#f1f5f9', borderRadius:6, margin:'0 auto', display:'flex', alignItems:'center', justifyContent:'center' }}>
                                  <Package size={14} style={{ color:'#cbd5e1' }}/>
                                </div>}
                          </td>
                          <td style={{ padding:'5px 8px', minWidth:0 }}>
                            <div style={{ fontSize: '11.5px', fontWeight:800, color:'#1e293b', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{u.abbr}</div>
                            <div style={{ fontSize: '10.5px', color:'#64748b', marginTop:1, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{u.optName}</div>
                          </td>
                          <td data-pm-barcode="1" style={{ padding:'5px 8px', fontSize: 11, fontWeight: 900, color: '#000000', letterSpacing: '0.02em', whiteSpace:'nowrap' }}>{u.barcode || '-'}</td>
                          <td style={{ padding:'5px 6px', width:72, textAlign:'center', position:'sticky', right:0, background: sel ? '#f0fdf4' : '#fff', zIndex:1 }} onClick={e => e.stopPropagation()}>
                            <input type="number" min="0" step="1"
                              value={miEditQtys[k] ?? String(u.qty)}
                              onChange={e => setMiEditQtys(prev => ({ ...prev, [k]: e.target.value }))}
                              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void handleSaveUnreceivedQty() } }}
                              style={{ width:58, border:'1.5px solid #fecaca', borderRadius:6, padding:'3px 5px', fontSize: '12px', fontWeight:900, textAlign:'center', outline:'none', color:'#dc2626', background:'#fff' }}/>
                            {sel && (
                              <input type="number" min="1"
                                value={miQtys[k] ?? ''}
                                onChange={e => setMiQtys(prev => ({ ...prev, [k]: e.target.value }))}
                                title="입고수량"
                                style={{ width:58, marginTop:4, border:'1.5px solid #059669', borderRadius:6, padding:'3px 5px', fontSize: '11.5px', fontWeight:800, textAlign:'center', outline:'none', color:'#059669' }}/>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )
            }
          </div>
          {/* 미입고 입고확정 버튼 */}
          {miSelected.size > 0 && (
            <div style={{ padding:'10px 14px', borderTop:'1px solid #f1f5f9', flexShrink:0, display:'flex', gap:8 }}>
              <button onClick={handleDeleteUnreceived} disabled={saving}
                style={{ flex:1, fontSize: '12.5px', fontWeight:800, color:'#dc2626', background:'white', border:'1.5px solid #fca5a5', borderRadius:8, padding:'9px 0', cursor:saving?'not-allowed':'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:5 }}>
                <Trash2 size={13}/>{saving ? '처리 중...' : `삭제 (${miSelected.size}종)`}
              </button>
              <button onClick={handleConfirmFromUnreceived} disabled={saving}
                style={{ flex:1, fontSize: '12.5px', fontWeight:800, color:'white', background:saving?'#a3a3a3':'#059669', border:'none', borderRadius:8, padding:'9px 0', cursor:saving?'not-allowed':'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:5 }}>
                <CheckCircle2 size={13}/>{saving ? '처리 중...' : `입고확정 (${miSelected.size}종)`}
              </button>
            </div>
          )}
        </div>

        {/* ══ 오른쪽: 일별 입고 목록 ══ */}
        <div className="pm-card" style={{ display:'flex', flexDirection:'column', overflow:'hidden', padding:0 }}>
          {/* 헤더 */}
          <div style={{ padding:'10px 14px', borderBottom:'1px solid #f1f5f9', display:'flex', alignItems:'center', gap:8, flexShrink:0, flexWrap:'wrap' }}>
            <CheckCircle2 size={14} style={{ color:'#059669' }}/>
            <span style={{ fontSize: '13px', fontWeight:800, color:'#0f172a' }}>일별 입고 목록</span>
            <DayNav day={day} setDay={setDay}/>
            <span style={{ fontSize: '11px', color:'#94a3b8', marginLeft:'auto' }}>{rcItems.length}건</span>
            {rcPurchases.length > 0 && (
              <button
                onClick={() => setDeleteAllDayOpen(true)}
                style={{ fontSize:'10px', fontWeight:800, color:'#dc2626', background:'#fff1f2', border:'1px solid #fca5a5', borderRadius:6, padding:'4px 10px', cursor:'pointer', display:'flex', alignItems:'center', gap:4, whiteSpace:'nowrap' }}>
                <Trash2 size={11}/>일별 전체 삭제
              </button>
            )}
          </div>

          {/* 컨텐츠 */}
          {rcPurchases.length === 0 ? (
            <div style={{ flex:1, display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center', color:'#94a3b8', gap:8, padding:'2rem' }}>
              <PackagePlus size={32} style={{ opacity:0.2 }}/>
              <p style={{ fontSize: '13px', fontWeight:700 }}>{fmtDayLabel(day)} 입고 내역 없음</p>
              <p style={{ fontSize: '11px', color:'#cbd5e1' }}>상단 입고 등록 버튼으로 내역을 추가하세요</p>
            </div>
          ) : (
            <>
              <div style={{ flex:1, overflowY:'auto', overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize: '11px' }}>
                  <thead>
                    <tr style={{ background:'#f8fafc', position:'sticky', top:0, zIndex:1 }}>
                      <th style={{ padding:'5px 8px', borderBottom:'1px solid #f1f5f9', width:28 }}>
                        <input type="checkbox" checked={allChecked} onChange={e => toggleAll(e.target.checked)} style={{ cursor:'pointer' }}/>
                      </th>
                      {['이미지','약어','옵션','바코드','수량','확정','수정/삭제'].map(h => (
                        <th key={h} style={{ padding:'5px 6px', fontWeight:800, color:'#64748b', fontSize: '10px', textAlign:'center', borderBottom:'1px solid #f1f5f9', whiteSpace:'nowrap' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {/* 발주 그룹 헤더 (그룹별 삭제 버튼 보존) */}
                    {rcPurchases.map(purchase => {
                      const totalQty = purchase.items.reduce((s, i) => s + i.received, 0)
                      return (
                        <tr key={purchase.id} style={{ background:'#f1f5f9' }}>
                          <td colSpan={8} style={{ padding:'5px 10px' }}>
                            <div style={{ display:'flex', alignItems:'center', gap:8, flexWrap:'wrap' }}>
                              <span style={{ fontSize:'10.5px', fontWeight:800, color:'#334155' }}>
                                {purchase.supplier || '직접입고'}
                              </span>
                              <span style={{ fontSize:'10px', color:'#94a3b8' }}>
                                {purchase.items.length}종 · 총 {totalQty}개
                              </span>
                              <button
                                onClick={() => setDeletePurchase(purchase)}
                                style={{ marginLeft:'auto', fontSize:'9px', fontWeight:800, color:'#dc2626', background:'#fff1f2', border:'1px solid #fca5a5', borderRadius:4, padding:'2px 8px', cursor:'pointer', display:'flex', alignItems:'center', gap:3 }}>
                                <Trash2 size={9}/>전체 삭제
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                    {/* 바코드 기준 합산 행 */}
                    {rcItemsMerged.map(merged => {
                      const allSrcSelected = merged.sourceItems.every(i => selectedKeys.has(`${i.purchaseId}|${i.itemIndex}`))
                      const anySrcSelected = merged.sourceItems.some(i => selectedKeys.has(`${i.purchaseId}|${i.itemIndex}`))
                      const bc  = (merged.barcode || '').trim()
                      const img = (bc && loadedImages[bc]) || merged.optImage
                      const isMulti = merged.sourceItems.length > 1
                      // 단일 소스 아이템이면 편집/삭제 버튼 표시 가능
                      const singleSrc  = merged.sourceItems.length === 1 ? merged.sourceItems[0] : null
                      const srcPurchase = singleSrc ? rcPurchases.find(p => p.id === singleSrc.purchaseId) : null
                      return (
                        <tr key={merged.mergeKey} style={{ borderBottom:'1px solid #f8fafc', background: merged.confirmed ? '#f0fdf4' : 'white' }}>
                          <td style={{ textAlign:'center', padding:'4px 8px' }}>
                            <input type="checkbox"
                              checked={allSrcSelected}
                              ref={el => { if (el) el.indeterminate = anySrcSelected && !allSrcSelected }}
                              onChange={e => {
                                const ns = new Set(selectedKeys)
                                for (const i of merged.sourceItems) {
                                  const k = `${i.purchaseId}|${i.itemIndex}`
                                  e.target.checked ? ns.add(k) : ns.delete(k)
                                }
                                setSelectedKeys(ns)
                              }} style={{ cursor:'pointer' }}/>
                          </td>
                          <td style={{ textAlign:'center', padding:'4px 6px', width:40 }}>
                            {img
                              ? <img src={img} alt="" style={{ width:30, height:30, objectFit:'cover', borderRadius:5, border:'1px solid #e2e8f0', display:'block', margin:'0 auto' }}/>
                              : <div style={{ width:30, height:30, background:'#f1f5f9', borderRadius:5, margin:'0 auto', display:'flex', alignItems:'center', justifyContent:'center' }}>
                                  <Package size={12} style={{ color:'#cbd5e1' }}/>
                                </div>}
                          </td>
                          <td style={{ padding:'4px 6px', fontWeight:700, color:'#0f172a', fontSize:'10.5px', maxWidth:70, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                            {merged.prodAbbr || merged.product_code}
                          </td>
                          <td style={{ padding:'4px 6px', color:'#475569', fontSize:'10.5px', maxWidth:80, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                            {merged.option_name}
                          </td>
                          <td data-pm-barcode="1" style={{ padding:'4px 6px', fontSize:11, letterSpacing:'0.02em', color: merged.barcode ? '#000000' : '#f59e0b', fontWeight: merged.barcode ? 900 : 700, maxWidth:80, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                            {merged.barcode || '미매핑'}
                          </td>
                          <td style={{ textAlign:'center', fontWeight:800, color:'#0ea5e9', fontSize:'12px' }}>
                            {merged.totalReceived}
                            {isMulti && (
                              <span style={{ fontSize:'9px', color:'#94a3b8', fontWeight:600, marginLeft:3 }}>
                                ({merged.sourceItems.length}건 합)
                              </span>
                            )}
                          </td>
                          <td style={{ textAlign:'center' }}>
                            {merged.confirmed
                              ? <span style={{ fontSize:'9px', fontWeight:800, color:'#15803d', background:'#dcfce7', padding:'2px 6px', borderRadius:99 }}>확정</span>
                              : <span style={{ fontSize:'9px', fontWeight:800, color:'#d97706', background:'#fef3c7', padding:'2px 6px', borderRadius:99 }}>대기</span>}
                          </td>
                          <td style={{ textAlign:'center', padding:'4px 4px', whiteSpace:'nowrap' }}>
                            {/* 단일 소스 아이템에만 편집/삭제 버튼 표시 */}
                            {srcPurchase && singleSrc && (
                              <>
                                <button
                                  onClick={() => { setEditItem({ purchase: srcPurchase, itemIndex: singleSrc.itemIndex }); setEditItemForm({ ...srcPurchase.items[singleSrc.itemIndex] }) }}
                                  style={{ fontSize:'9px', fontWeight:800, color:'#7e22ce', background:'#fdf4ff', border:'none', borderRadius:4, padding:'2px 6px', cursor:'pointer', marginRight:3 }}>
                                  <Edit2 size={9} style={{ display:'inline', verticalAlign:'middle', marginRight:2 }}/>수정
                                </button>
                                <button
                                  onClick={() => setDeleteItem({ purchase: srcPurchase, itemIndex: singleSrc.itemIndex })}
                                  style={{ fontSize:'9px', fontWeight:800, color:'#dc2626', background:'#fff1f2', border:'none', borderRadius:4, padding:'2px 6px', cursor:'pointer' }}>
                                  <Trash2 size={9} style={{ display:'inline', verticalAlign:'middle', marginRight:2 }}/>삭제
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {selectedKeys.size > 0 && (
                <div style={{ padding:'10px 14px', borderTop:'1px solid #f1f5f9', flexShrink:0 }}>
                  <button onClick={handleConfirm} disabled={saving}
                    style={{ width:'100%', fontSize: '12.5px', fontWeight:800, color:'white', background:saving?'#a3a3a3':'#059669', border:'none', borderRadius:8, padding:'9px 0', cursor:saving?'not-allowed':'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:5 }}>
                    <CheckCircle2 size={13}/>{saving ? '처리 중...' : `입고확정 (${selectedKeys.size}건)`}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* ── 입고 등록 모달 ── */}
      <Modal isOpen={isAdd} onClose={closeAddModal} title="입고 등록" size="xl">
        <div style={{ marginBottom:14, padding:'10px 14px', background:'#f8fafc', borderRadius:8, border:'1px dashed #cbd5e1', display:'flex', alignItems:'center', gap:10 }}>
          <Upload size={15} style={{ color:'#64748b', flexShrink:0 }}/>
          <div style={{ flex:1 }}>
            <p style={{ fontSize: '12px', fontWeight:800, color:'#334155', marginBottom:2 }}>입고 파일 업로드 (선택)</p>
            <p style={{ fontSize: '10.5px', color:'#94a3b8' }}>패킹리스트(B=품번·D=컬러·E=수량) — W 상품코드만 표시, 영어 옵션명·바코드 자동완성</p>
          </div>
          <input ref={fileInputRef} type="file" accept=".xlsx,.xls,.csv" style={{ display:'none' }} onChange={handleFileUpload}/>
          <button onClick={() => fileInputRef.current?.click()}
            style={{ fontSize: '12px', fontWeight:800, color:'#0ea5e9', background:'#f0f9ff', border:'1px solid #bae6fd', borderRadius:7, padding:'6px 14px', cursor:'pointer', whiteSpace:'nowrap', display:'flex', alignItems:'center', gap:5 }}>
            <Upload size={12}/>파일 선택
          </button>
        </div>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12 }}>
          <div><L>입고일 *</L><Input type="date" value={form.order_date} onChange={e => setForm(f => ({ ...f, order_date: e.target.value }))}/></div>
          <div><L>구매처</L><Input placeholder="구매처" value={form.supplier} onChange={e => setForm(f => ({ ...f, supplier: e.target.value }))}/></div>
          <div style={{ gridColumn:'1/-1', marginTop:8 }}>
            <p style={{ fontSize: '12px', fontWeight:800, color:'#059669', paddingBottom:6, borderBottom:'1px solid #f0fdf4', marginBottom:10 }}>✅ 입고 상품</p>
            {form.items.map((item, i) => (
              <div key={i} style={{ display:'grid', gridTemplateColumns:'1.5fr 1fr 1.5fr 1fr auto', gap:8, marginBottom:8 }}>
                <Input placeholder="상품코드(품번)" value={item.product_code} onChange={e => { const it=[...form.items]; it[i]={...it[i],product_code:e.target.value}; setForm(f=>({...f,items:it})) }}/>
                <Input placeholder="옵션명" value={item.option_name} onChange={e => { const it=[...form.items]; it[i]={...it[i],option_name:e.target.value}; setForm(f=>({...f,items:it})) }}/>
                <Input placeholder="바코드" value={item.barcode} onChange={e => { const it=[...form.items]; it[i]={...it[i],barcode:e.target.value}; setForm(f=>({...f,items:it})) }}/>
                <Input type="number" placeholder="입고수량" value={item.qty} onChange={e => { const it=[...form.items]; it[i]={...it[i],qty:e.target.value}; setForm(f=>({...f,items:it})) }}/>
                {form.items.length > 1 && (
                  <button onClick={() => setForm(f => ({ ...f, items: f.items.filter((_, j) => j !== i) }))}
                    style={{ width:36, height:36, display:'flex', alignItems:'center', justifyContent:'center', background:'#fff1f2', color:'#dc2626', border:'none', borderRadius:8, cursor:'pointer' }}>
                    <X size={13}/>
                  </button>
                )}
              </div>
            ))}
            <button onClick={() => setForm(f => ({ ...f, items: [...f.items, { product_code:'', option_name:'', barcode:'', qty:'' }] }))}
              style={{ fontSize: '12px', fontWeight:800, color:'#059669', background:'#f0fdf4', border:'none', borderRadius:8, padding:'6px 14px', cursor:'pointer', display:'flex', alignItems:'center', gap:4 }}>
              <Plus size={12}/>상품 추가
            </button>
          </div>
        </div>
        <div style={{ marginTop:12, padding:'8px 12px', background:'#fef3c7', borderRadius:8 }}>
          <p style={{ fontSize: '11px', color:'#92400e' }}>
            ⚠️ 입고 등록 후 <strong>입고확정</strong> 버튼을 눌러야 재고에 반영됩니다.
          </p>
        </div>
        <div style={{ display:'flex', justifyContent:'flex-end', gap:8, marginTop:16 }}>
          <Button variant="outline" onClick={closeAddModal}>취소</Button>
          <Button onClick={handleAdd} disabled={saving} style={{ background:'#059669', borderColor:'#059669' }}>
            <CheckCircle2 size={13}/>{saving ? '저장 중...' : '입고 등록'}
          </Button>
        </div>
      </Modal>

      {/* ── 아이템 수정 모달 ── */}
      {editItem && editItemForm && (() => {
        const { purchase, itemIndex } = editItem
        return (
          <Modal isOpen onClose={() => { setEditItem(null); setEditItemForm(null) }} title={`상품 수정 — ${purchase.supplier || '직접입고'}`} size="md">
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12, marginBottom:16 }}>
              <div><L>상품코드</L><Input value={editItemForm.product_code} onChange={e => setEditItemForm(f => f ? { ...f, product_code: e.target.value } : f)}/></div>
              <div><L>옵션명</L><Input value={editItemForm.option_name} onChange={e => setEditItemForm(f => f ? { ...f, option_name: e.target.value } : f)}/></div>
              <div style={{ gridColumn:'1/-1' }}><L>바코드</L><Input value={editItemForm.barcode} onChange={e => setEditItemForm(f => f ? { ...f, barcode: e.target.value } : f)}/></div>
              <div><L>발주수량</L><Input type="number" min="0" value={editItemForm.ordered} onChange={e => setEditItemForm(f => f ? { ...f, ordered: Number(e.target.value) || 0 } : f)}/></div>
              <div><L>입고수량</L><Input type="number" min="0" value={editItemForm.received} onChange={e => setEditItemForm(f => f ? { ...f, received: Number(e.target.value) || 0 } : f)}/></div>
            </div>
            {confirmedKeys.has(`${purchase.id}|${itemIndex}`) && (
              <div style={{ padding:'8px 12px', background:'#eff6ff', borderRadius:8, marginBottom:12 }}>
                <p style={{ fontSize:'11px', color:'#1d4ed8' }}>
                  ✅ 이미 확정된 항목입니다. 입고수량 변경 시 상품관리탭 재고에 즉시 반영됩니다.
                </p>
              </div>
            )}
            <div style={{ display:'flex', justifyContent:'flex-end', gap:8 }}>
              <Button variant="outline" onClick={() => { setEditItem(null); setEditItemForm(null) }}>취소</Button>
              <Button onClick={handleItemEditSave} disabled={saving} style={{ background:'#7e22ce', borderColor:'#7e22ce' }}>
                <Edit2 size={12}/>{saving ? '저장 중...' : '저장'}
              </Button>
            </div>
          </Modal>
        )
      })()}

      {/* ── 아이템 삭제 확인 모달 ── */}
      {deleteItem && (() => {
        const { purchase, itemIndex } = deleteItem
        const item = purchase.items[itemIndex]
        const wasConfirmed = confirmedKeys.has(`${purchase.id}|${itemIndex}`) ||
          purchase.status === 'completed' || purchase.status === 'partial'
        return (
          <Modal isOpen onClose={() => setDeleteItem(null)} title="입고 항목 삭제 확인" size="sm">
            <div style={{ textAlign:'center', padding:'16px 0' }}>
              <Trash2 size={36} style={{ color:'#dc2626', margin:'0 auto 12px' }}/>
              <p style={{ fontSize:'14px', fontWeight:800, color:'#1e293b', marginBottom:6 }}>
                {item.product_code} / {item.option_name}
              </p>
              <p style={{ fontSize:'12px', color:'#64748b', marginBottom:4 }}>
                입고수량 <strong>{item.received}개</strong>
              </p>
              {wasConfirmed && item.received > 0
                ? <p style={{ fontSize:'11px', color:'#dc2626', background:'#fff1f2', padding:'6px 12px', borderRadius:7 }}>
                    ⚠️ 확정된 항목입니다. 삭제 시 재고에서 <strong>{item.received}개</strong>가 차감됩니다.
                  </p>
                : <p style={{ fontSize:'11px', color:'#64748b' }}>미확정 항목 — 재고에는 영향이 없습니다.</p>
              }
            </div>
            <div style={{ display:'flex', justifyContent:'flex-end', gap:8, marginTop:20 }}>
              <Button variant="outline" onClick={() => setDeleteItem(null)}>취소</Button>
              <Button onClick={handleItemDelete} disabled={saving}
                style={{ background:'#dc2626', borderColor:'#dc2626', opacity: saving ? 0.6 : 1 }}>
                <Trash2 size={13}/>{saving ? '삭제 중...' : '삭제'}
              </Button>
            </div>
          </Modal>
        )
      })()}

      {/* ── 발주 그룹 전체 삭제 확인 모달 ── */}
      {deletePurchase && (() => {
        const totalReceived = deletePurchase.items.reduce((s, i) => s + i.received, 0)
        const isConfirmedBatch = deletePurchase.status === 'completed' || deletePurchase.status === 'partial'
        return (
          <Modal isOpen onClose={() => setDeletePurchase(null)} title="입고 목록 전체 삭제 확인" size="sm">
            <div style={{ textAlign:'center', padding:'16px 0' }}>
              <Trash2 size={36} style={{ color:'#dc2626', margin:'0 auto 12px' }}/>
              <p style={{ fontSize:'14px', fontWeight:800, color:'#1e293b', marginBottom:4 }}>
                {deletePurchase.supplier || '직접입고'}
              </p>
              <p style={{ fontSize:'12px', color:'#64748b', marginBottom:8 }}>
                {deletePurchase.items.length}종 · 총 입고수량 <strong>{totalReceived}개</strong>
              </p>
              {isConfirmedBatch && totalReceived > 0
                ? <p style={{ fontSize:'11px', color:'#dc2626', background:'#fff1f2', padding:'8px 14px', borderRadius:7, lineHeight:1.6 }}>
                    ⚠️ 입고확정된 목록입니다.<br/>
                    삭제 시 상품관리탭 입고수량에서 <strong>{totalReceived}개</strong>가 바코드 기준으로 즉시 차감됩니다.
                  </p>
                : <p style={{ fontSize:'11px', color:'#64748b' }}>미확정 목록 — 재고에는 영향이 없습니다.</p>
              }
            </div>
            <div style={{ display:'flex', justifyContent:'flex-end', gap:8, marginTop:20 }}>
              <Button variant="outline" onClick={() => setDeletePurchase(null)}>취소</Button>
              <Button onClick={handlePurchaseDelete} disabled={saving}
                style={{ background:'#dc2626', borderColor:'#dc2626', opacity: saving ? 0.6 : 1 }}>
                <Trash2 size={13}/>{saving ? '삭제 중...' : '전체 삭제'}
              </Button>
            </div>
          </Modal>
        )
      })()}

      {/* ── 일별 전체 삭제 확인 모달 ── */}
      {deleteAllDayOpen && (() => {
        const totalItems = rcPurchases.reduce((s, p) => s + p.items.length, 0)
        const totalReceived = rcPurchases.reduce((s, p) => s + p.items.reduce((ss, i) => ss + i.received, 0), 0)
        const hasConfirmed = rcPurchases.some(p => p.status === 'completed' || p.status === 'partial')
        return (
          <Modal isOpen onClose={() => setDeleteAllDayOpen(false)} title={`${fmtDayLabel(day)} 입고 목록 전체 삭제`} size="sm">
            <div style={{ textAlign:'center', padding:'16px 0' }}>
              <Trash2 size={40} style={{ color:'#dc2626', margin:'0 auto 14px' }}/>
              <p style={{ fontSize:'14px', fontWeight:800, color:'#1e293b', marginBottom:6 }}>
                {fmtDayLabel(day)}
              </p>
              <p style={{ fontSize:'12px', color:'#64748b', marginBottom:10 }}>
                {rcPurchases.length}건 · {totalItems}종 · 총 입고수량 <strong>{totalReceived}개</strong>
              </p>
              {hasConfirmed && totalReceived > 0
                ? <div style={{ fontSize:'11px', color:'#dc2626', background:'#fff1f2', padding:'10px 14px', borderRadius:8, lineHeight:1.7, textAlign:'left' }}>
                    ⚠️ <strong>입고확정된 내역이 포함되어 있습니다.</strong><br/>
                    삭제 시 상품관리탭 입고수량에서 <strong>총 {totalReceived}개</strong>가<br/>
                    바코드 기준으로 즉시 차감되어 확정 이전 상태로 되돌아갑니다.
                  </div>
                : <p style={{ fontSize:'11px', color:'#64748b' }}>미확정 목록 — 재고에는 영향이 없습니다.</p>
              }
            </div>
            <div style={{ display:'flex', justifyContent:'flex-end', gap:8, marginTop:20 }}>
              <Button variant="outline" onClick={() => setDeleteAllDayOpen(false)}>취소</Button>
              <Button onClick={handleDeleteAllDay} disabled={saving}
                style={{ background:'#dc2626', borderColor:'#dc2626', opacity: saving ? 0.6 : 1 }}>
                <Trash2 size={13}/>{saving ? '삭제 중...' : '전체 삭제'}
              </Button>
            </div>
          </Modal>
        )
      })()}
    </div>
  )
}
