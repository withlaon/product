'use client'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  Purchase, PmProduct, PurchaseItem,
  getThisMonth, shiftMonth,
  fmtMonthLabel, fmtDateShort,
  apiFetchPurchases, apiUpdatePurchase, apiDeletePurchase,
  syncProductQty,
  isUnresolved,
  DEFAULT_EXCHANGE_RATE, unitToOrderKrw,
} from './_shared'
import { broadcastDashboardRefresh } from '@/lib/dashboard-sync'
import { ChevronLeft, ChevronRight, PackagePlus, ChevronDown, ChevronUp, Truck, Trash2, Pencil, Check, X, Search, PackageCheck } from 'lucide-react'

type FP = PmProduct & { cost_price?: number; cost_currency?: string }

const CACHE_KEY = 'pm_products_cache_v1'

function loadCachedProducts(): FP[] {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return []
    const { data } = JSON.parse(raw)
    return Array.isArray(data) ? (data as FP[]) : []
  } catch { return [] }
}

function saveCachedProducts(list: FP[]) {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    // 캐시가 비어있어도(raw 없음) 새로 생성 → "캐시가 없어서 상품을 못 찾는" 문제 방지
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ...parsed, ts: Date.now(), data: list }))
  } catch {}
}

/** 상품 데이터를 Supabase에서 직접 새로 조회 (로컬캐시 지연/공백에 의존하지 않음) */
async function fetchProductsLive(): Promise<FP[] | null> {
  try {
    const res = await fetch(`/api/pm-products?t=${Date.now()}`, { cache: 'no-store' })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data) ? (data as FP[]) : null
  } catch { return null }
}

function notifyProductsCacheSync() {
  try {
    window.dispatchEvent(new CustomEvent('pm_products_cache_sync'))
  } catch { /* ignore */ }
}

function resolveProductForItem(products: FP[], item: PurchaseItem): FP | null {
  const bc = (item.barcode || '').trim().toLowerCase()
  if (bc) {
    for (const p of products) {
      if (p.options.some(o => (o.barcode || '').trim().toLowerCase() === bc)) return p
    }
  }
  const code = (item.product_code || '').trim().toLowerCase()
  if (!code) return null
  return products.find(x => (x.code || '').trim().toLowerCase() === code) ?? null
}

/** Local cache: apply ordered/received delta */
function applyDeltaToCache(
  list: FP[],
  patches: { productCode: string; barcode: string; optionName: string; orderedDelta: number; receivedDelta: number }[],
): FP[] {
  return list.map(p => {
    const codeTrim = (p.code || '').trim()
    const relevant = patches.filter(r => (r.productCode || '').trim() === codeTrim)
    if (relevant.length === 0) return p
    return {
      ...p,
      options: p.options.map(o => {
        const bcO = (o.barcode || '').trim().toLowerCase()
        let orderedDelta = 0
        let receivedDelta = 0
        let hit = false
        for (const r of relevant) {
          const bcR = (r.barcode || '').trim().toLowerCase()
          const on = (r.optionName || '').trim()
          const byBarcode = !!bcR && !!bcO && bcR === bcO
          const byName = !byBarcode && !!on && (o.name === on || o.korean_name === on)
          if (!byBarcode && !byName) continue
          orderedDelta += r.orderedDelta
          receivedDelta += r.receivedDelta
          hit = true
        }
        if (!hit) return o
        return {
          ...o,
          ordered : Math.max(0, (o.ordered  ?? 0) + orderedDelta),
          received: Math.max(0, (o.received ?? 0) + receivedDelta),
        }
      }),
    }
  })
}

function calcOrderKrw(purchase: Purchase, products: FP[], exchangeRate: number): number {
  return purchase.items.reduce((sum, item) => {
    const ic = (item.product_code || '').trim()
    const prod = products.find(p => (p.code || '').trim() === ic)
    if (!prod?.cost_price) return sum
    const qty = Number(item.ordered) || 0
    return sum + unitToOrderKrw(prod.cost_price, prod.cost_currency || '원', exchangeRate) * qty
  }, 0)
}

function MonthNav({ month, setMonth }: { month: string; setMonth: (m: string) => void }) {
  const thisMonth = getThisMonth()
  const isFuture  = month >= thisMonth
  return (
    <div style={{ display:'flex', alignItems:'center', gap:5 }}>
      <button onClick={() => setMonth(shiftMonth(month, -1))}
        style={{ width:26, height:26, borderRadius:6, border:'1.5px solid #e2e8f0', background:'white', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
        <ChevronLeft size={12}/>
      </button>
      <span style={{ fontSize: '12px', fontWeight:800, color:'#0f172a', minWidth:80, textAlign:'center', whiteSpace:'nowrap' }}>
        {fmtMonthLabel(month)}
      </span>
      <button onClick={() => setMonth(shiftMonth(month, 1))} disabled={isFuture}
        style={{ width:26, height:26, borderRadius:6, border:'1.5px solid #e2e8f0', background:'white', cursor:isFuture?'not-allowed':'pointer', opacity:isFuture?0.4:1, display:'flex', alignItems:'center', justifyContent:'center' }}>
        <ChevronRight size={12}/>
      </button>
      <button onClick={() => setMonth(thisMonth)}
        style={{ fontSize: '10.5px', fontWeight:700, color:'#2563eb', background:'#eff6ff', border:'none', borderRadius:6, padding:'4px 9px', cursor:'pointer' }}>
        이번달
      </button>
    </div>
  )
}

export default function PurchaseMainPage() {
  const [purchases,    setPurchases]    = useState<Purchase[]>([])
  const [products,     setProducts]     = useState<FP[]>([])
  const [optImageFetchGen, setOptImageFetchGen] = useState(0)
  const [exchangeRate, setExchangeRate] = useState(DEFAULT_EXCHANGE_RATE)

  /* 좌측: 발주 목록 */
  const [poMonth,      setPoMonth]      = useState(getThisMonth())
  const [expandedPoId, setExpandedPoId] = useState<string | null>(null)

  /* 검색 */
  const [searchText, setSearchText] = useState('')

  /* 수량 편집 상태: "purchaseId-itemIdx" */
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [editQty,    setEditQty]    = useState('')
  const editInputRef = useRef<HTMLInputElement>(null)

  /* 저장 / 삭제 진행 중 */
  const [savingKeys,   setSavingKeys]   = useState<Set<string>>(new Set())
  const [deletingIds,  setDeletingIds]  = useState<Set<string>>(new Set())
  const [deletingItemKeys, setDeletingItemKeys] = useState<Set<string>>(new Set())

  /* 입고처리 모달 (발주 전체) */
  const [receiveModal, setReceiveModal] = useState<Purchase | null>(null)
  const [receiveQtys, setReceiveQtys] = useState<Record<number, string>>({})
  const [receiveSaving, setReceiveSaving] = useState(false)
  const receiveBdRef = useRef(false)

  /* 품목별 바로 입고처리 모달 */
  const [receiveItemModal, setReceiveItemModal] = useState<{ purchase: Purchase; itemIdx: number } | null>(null)
  const [receiveItemQty, setReceiveItemQty] = useState('')
  const [receiveItemSaving, setReceiveItemSaving] = useState(false)
  const receiveItemBdRef = useRef(false)

  /* 우측: 미입고 리스트 (전체·바코드순) */

  const loadPurchases = useCallback(async () => {
    const data = await apiFetchPurchases()
    setPurchases(data)
  }, [])

  /** 상품 캐시를 Supabase 최신 데이터로 강제 새로고침.
   *  발주 품목 삭제/수정 시 "상품을 찾지 못해 수량을 차감하지 않았습니다" 오류가
   *  로컬캐시 공백/지연 때문에 발생하지 않도록, 페이지 진입/포커스/주기마다 워밍하고
   *  실제 삭제·수정 시점에도 실패하면 즉시 재조회해서 재시도한다. */
  const refreshProducts = useCallback(async (): Promise<FP[] | null> => {
    const fresh = await fetchProductsLive()
    if (fresh) {
      saveCachedProducts(fresh)
      setProducts(fresh)
      setOptImageFetchGen(n => n + 1)
      notifyProductsCacheSync()
    }
    return fresh
  }, [])

  useEffect(() => {
    setProducts(loadCachedProducts())
    try {
      const er = Number(localStorage.getItem('pm_exchange_rate'))
      if (er > 0) setExchangeRate(er)
    } catch { /* ignore */ }

    loadPurchases()
    refreshProducts()
    const iv = setInterval(() => { refreshProducts() }, 60000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') { loadPurchases(); refreshProducts() }
    }
    const onFocus = () => { refreshProducts() }
    const onStorage = (e: StorageEvent) => {
      if (e.key === CACHE_KEY) {
        setProducts(loadCachedProducts())
        setOptImageFetchGen(n => n + 1)
      }
      if (e.key === 'pm_exchange_rate') {
        const er = Number(e.newValue)
        if (er > 0) setExchangeRate(er)
      }
    }
    const onPmProductsSync = () => {
      setProducts(loadCachedProducts())
      setOptImageFetchGen(n => n + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    window.addEventListener('storage', onStorage)
    window.addEventListener('pm_products_cache_sync', onPmProductsSync)
    return () => {
      clearInterval(iv)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pm_products_cache_sync', onPmProductsSync)
    }
  }, [loadPurchases, refreshProducts])

  /* ── 발주 목록: 해당 월의 ordered 상태 발주 ── */
  const poList = useMemo(() =>
    purchases
      .filter(p => p.order_date.startsWith(poMonth))
      .sort((a, b) => a.order_date.localeCompare(b.order_date))
  , [purchases, poMonth])

  /* ── 검색 필터 적용 ── */
  const filteredPoList = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    if (!q) return poList
    return poList.filter(p =>
      (p.supplier || '').toLowerCase().includes(q) ||
      p.items.some(i =>
        i.product_code.toLowerCase().includes(q) ||
        (i.option_name || '').toLowerCase().includes(q) ||
        (i.barcode || '').toLowerCase().includes(q)
      )
    )
  }, [poList, searchText])

  /* ── 발주 아이템 수량 수정 ── */
  const handleSaveItemQty = async (purchase: Purchase, itemIdx: number) => {
    const newQty = parseInt(editQty, 10)
    if (isNaN(newQty) || newQty < 0) { alert('올바른 수량을 입력하세요.'); return }
    const item   = purchase.items[itemIdx]
    const oldQty = item.ordered
    if (newQty === oldQty) { setEditingKey(null); return }

    const key = `${purchase.id}-${itemIdx}`
    setSavingKeys(prev => new Set(prev).add(key))
    try {
      const newItems = purchase.items.map((it, i) =>
        i === itemIdx ? { ...it, ordered: newQty } : it
      )
      const { error } = await apiUpdatePurchase(purchase.id, { items: newItems })
      if (error) { alert(`수정 실패: ${error}`); return }

      // 발주·매입액 KPI·행 금액은 purchases 기준이므로 API 반영 직후 로컬 상태 먼저 갱신
      setPurchases(prev => prev.map(p => p.id === purchase.id ? { ...p, items: newItems } : p))
      setEditingKey(null)

      let currentProducts = products as FP[]
      let prod = resolveProductForItem(currentProducts, item)
      if (!prod) {
        // 로컬캐시 공백/지연 대응: Supabase에서 즉시 재조회해 재시도
        const fresh = await refreshProducts()
        if (fresh) { currentProducts = fresh; prod = resolveProductForItem(currentProducts, item) }
      }
      if (prod) {
        try {
          const bcTrim = (item.barcode || '').trim()
          await syncProductQty(currentProducts, [{
            prodId:       prod.id,
            optName:      item.option_name || '',
            barcode:      bcTrim || undefined,
            orderedDelta:  newQty - oldQty,
            receivedDelta: 0,
          }])
          const patches = [{ productCode: prod.code, barcode: item.barcode || '', optionName: item.option_name || '', orderedDelta: newQty - oldQty, receivedDelta: 0 }]
          const updated = applyDeltaToCache(currentProducts, patches)
          saveCachedProducts(updated)
          setProducts(updated)
          notifyProductsCacheSync()
        } catch (syncErr) {
          alert(`발주 수량은 저장되었으나 상품관리 동기화에 실패했습니다.\n${String(syncErr)}`)
        }
      } else {
        alert('상품관리에서 해당 바코드·상품코드로 상품을 찾지 못해 발주 수량을 연동하지 않았습니다.')
      }

      try { localStorage.setItem('pm_products_mapping_signal', String(Date.now())) } catch { /* ignore */ }
      broadcastDashboardRefresh()
    } catch (e) {
      alert(`수정 중 오류: ${String(e)}`)
    } finally {
      setSavingKeys(prev => { const n = new Set(prev); n.delete(key); return n })
    }
  }

  /* ── 발주 전체 삭제 ── */
  const handleDeletePurchase = async (purchase: Purchase) => {
    const totalQty = purchase.items.reduce((s, i) => s + i.ordered, 0)
    if (!confirm(
      `발주 ${fmtDateShort(purchase.order_date)}${purchase.supplier ? ` (${purchase.supplier})` : ''} — ` +
      `${purchase.items.length}개 품목 / 총 ${totalQty}개를 삭제하시겠습니까?\n\n` +
      `상품관리탭의 발주 수량도 함께 차감됩니다.\n\n` +
      `⚠️ 이 작업은 되돌릴 수 없습니다. 직접 삭제 버튼을 누른 경우에만 삭제됩니다.`
    )) return

    setDeletingIds(prev => new Set(prev).add(purchase.id))
    try {
      let currentProducts = products as FP[]
      const needsQty = purchase.items.filter(i => i.ordered > 0 || i.received > 0)
      const hasUnresolved = needsQty.some(i => !resolveProductForItem(currentProducts, i))
      if (hasUnresolved) {
        // 로컬캐시 공백/지연 대응: Supabase에서 즉시 재조회해 재시도
        const fresh = await refreshProducts()
        if (fresh) currentProducts = fresh
      }

      const syncRows: { prodId: string; optName: string; barcode?: string; orderedDelta: number; receivedDelta: number }[] = []
      const patches: { productCode: string; barcode: string; optionName: string; orderedDelta: number; receivedDelta: number }[] = []
      const stillUnresolved: PurchaseItem[] = []
      for (const i of purchase.items) {
        if (i.ordered <= 0 && i.received <= 0) continue
        const prod = resolveProductForItem(currentProducts, i)
        if (!prod) { stillUnresolved.push(i); continue }
        const bcTrim = (i.barcode || '').trim()
        syncRows.push({
          prodId: prod.id,
          optName: i.option_name || '',
          barcode: bcTrim || undefined,
          orderedDelta: -i.ordered,
          receivedDelta: -i.received,
        })
        patches.push({
          productCode: prod.code,
          barcode: i.barcode || '',
          optionName: i.option_name || '',
          orderedDelta: -i.ordered,
          receivedDelta: -i.received,
        })
      }

      if (syncRows.length > 0) {
        await syncProductQty(currentProducts, syncRows)
        const updated = applyDeltaToCache(currentProducts, patches)
        saveCachedProducts(updated)
        setProducts(updated)
        notifyProductsCacheSync()
      }
      if (stillUnresolved.length > 0) {
        alert(`상품관리에서 다음 ${stillUnresolved.length}개 품목을 찾지 못해 발주 수량을 차감하지 않았습니다.\n${stillUnresolved.map(i => `- ${i.product_code} / ${i.option_name || '-'} / ${(i.barcode || '').trim() || '-'}`).join('\n')}`)
      }

      const { error } = await apiDeletePurchase(purchase.id)
      if (error) { alert(`삭제 실패: ${error}`); return }

      setPurchases(prev => prev.filter(p => p.id !== purchase.id))
      if (expandedPoId === purchase.id) setExpandedPoId(null)
      try { localStorage.setItem('pm_products_mapping_signal', String(Date.now())) } catch { /* ignore */ }
      broadcastDashboardRefresh()
    } catch (e) {
      alert(`삭제 중 오류: ${String(e)}`)
    } finally {
      setDeletingIds(prev => { const n = new Set(prev); n.delete(purchase.id); return n })
    }
  }

  /* ── 발주 건 내 개별 품목 삭제 (발주수량·월매입·상품관리 반영) ── */
  const handleDeletePurchaseItem = async (purchase: Purchase, itemIdx: number) => {
    const item = purchase.items[itemIdx]
    if (!item) return
    const label = `${item.product_code} / ${item.option_name || '-'} / ${(item.barcode || '').trim() || '-'}`
    if (!confirm(
      `이 발주 품목을 삭제할까요?\n${label}\n발주 ${item.ordered}개\n\n` +
      `상품관리 발주수량이 차감되고, 이 달 발주금액(월누적)에도 반영됩니다.`
    )) return

    const opKey = `${purchase.id}-${itemIdx}`
    setDeletingItemKeys(prev => new Set(prev).add(opKey))
    try {
      let currentProducts = products as FP[]
      let prod = resolveProductForItem(currentProducts, item)
      if (!prod && (item.ordered > 0 || item.received > 0)) {
        // 로컬캐시 공백/지연 대응: Supabase에서 즉시 재조회해 재시도
        const fresh = await refreshProducts()
        if (fresh) { currentProducts = fresh; prod = resolveProductForItem(currentProducts, item) }
      }
      const patches = prod
        ? [{
            productCode: prod.code,
            barcode:       item.barcode || '',
            optionName:    item.option_name || '',
            orderedDelta:  -item.ordered,
            receivedDelta: -item.received,
          }]
        : []
      const bcTrim = (item.barcode || '').trim()
      const syncRows = prod
        ? [{ prodId: prod.id, optName: item.option_name || '', barcode: bcTrim || undefined, orderedDelta: -item.ordered, receivedDelta: -item.received }]
        : []

      const warnNoPmSync = syncRows.length === 0 && (item.ordered > 0 || item.received > 0)

      if (syncRows.length > 0) {
        await syncProductQty(currentProducts, syncRows)
        const updated = applyDeltaToCache(currentProducts, patches)
        saveCachedProducts(updated)
        setProducts(updated)
        notifyProductsCacheSync()
      }

      const newItems = purchase.items.filter((_, i) => i !== itemIdx)
      if (newItems.length === 0) {
        const { error } = await apiDeletePurchase(purchase.id)
        if (error) { alert(`삭제 실패: ${error}`); return }
        setPurchases(prev => prev.filter(p => p.id !== purchase.id))
        if (expandedPoId === purchase.id) setExpandedPoId(null)
      } else {
        const { error } = await apiUpdatePurchase(purchase.id, { items: newItems })
        if (error) { alert(`삭제 실패: ${error}`); return }
        setPurchases(prev => prev.map(p => (p.id === purchase.id ? { ...p, items: newItems } : p)))
      }


      if (warnNoPmSync) {
        alert('상품관리에서 해당 바코드·상품코드로 상품을 찾지 못해 발주 수량을 차감하지 않았습니다. 발주 목록에서는 삭제되었습니다.')
      }
      setEditingKey(null)
      try { localStorage.setItem('pm_products_mapping_signal', String(Date.now())) } catch { /* ignore */ }
      broadcastDashboardRefresh()
    } catch (e) {
      alert(`삭제 중 오류: ${String(e)}`)
    } finally {
      setDeletingItemKeys(prev => { const n = new Set(prev); n.delete(opKey); return n })
    }
  }

  /* ── 입고처리 모달 오픈 ── */
  const openReceiveModal = (p: Purchase) => {
    const qtys: Record<number, string> = {}
    p.items.forEach((item, i) => {
      const remaining = Math.max(0, item.ordered - item.received)
      qtys[i] = remaining > 0 ? String(remaining) : ''
    })
    setReceiveQtys(qtys)
    setReceiveModal(p)
  }

  /* ── 입고처리 확정 ── */
  const handleReceiveConfirm = async () => {
    if (!receiveModal) return
    const p = receiveModal

    const deltas: { idx: number; delta: number }[] = []
    p.items.forEach((item, i) => {
      const qty = parseInt(receiveQtys[i] ?? '', 10)
      if (!isNaN(qty) && qty > 0) deltas.push({ idx: i, delta: qty })
    })
    if (deltas.length === 0) { alert('입고할 수량을 입력하세요.'); return }

    setReceiveSaving(true)
    try {
      const newItems = p.items.map((item, i) => {
        const d = deltas.find(x => x.idx === i)
        if (!d) return item
        return { ...item, received: item.received + d.delta }
      })
      const allReceived = newItems.every(item => item.received >= item.ordered)
      const newStatus = allReceived ? 'completed' : 'partial'
      const now = new Date().toISOString()

      const { error } = await apiUpdatePurchase(p.id, {
        items: newItems,
        status: newStatus,
        received_at: now,
      })
      if (error) { alert(`입고처리 실패: ${error}`); return }

      // 상품 재고 동기화
      let currentProducts = products as FP[]
      const hasUnresolved = deltas.some(({ idx }) => !resolveProductForItem(currentProducts, p.items[idx]))
      if (hasUnresolved) {
        const fresh = await refreshProducts()
        if (fresh) currentProducts = fresh
      }
      const syncRows: { prodId: string; optName: string; barcode?: string; orderedDelta: number; receivedDelta: number }[] = []
      const patches: { productCode: string; barcode: string; optionName: string; orderedDelta: number; receivedDelta: number }[] = []
      const unresolvedItems: PurchaseItem[] = []
      deltas.forEach(({ idx, delta }) => {
        const item = p.items[idx]
        const prod = resolveProductForItem(currentProducts, item)
        if (!prod) { unresolvedItems.push(item); return }
        const bcTrim = (item.barcode || '').trim()
        syncRows.push({ prodId: prod.id, optName: item.option_name || '', barcode: bcTrim || undefined, orderedDelta: 0, receivedDelta: delta })
        patches.push({ productCode: prod.code, barcode: item.barcode || '', optionName: item.option_name || '', orderedDelta: 0, receivedDelta: delta })
      })
      if (syncRows.length > 0) {
        await syncProductQty(currentProducts, syncRows)
        const updated = applyDeltaToCache(currentProducts, patches)
        saveCachedProducts(updated)
        setProducts(updated)
        notifyProductsCacheSync()
      }

      setPurchases(prev => prev.map(x => x.id === p.id ? { ...x, items: newItems, status: newStatus, received_at: now } : x))
      try { localStorage.setItem('pm_products_mapping_signal', String(Date.now())) } catch { /* ignore */ }
      broadcastDashboardRefresh()
      setReceiveModal(null)
      if (unresolvedItems.length > 0) {
        alert(`입고처리는 완료됐지만, 상품관리에서 다음 품목을 찾지 못해 재고에 반영되지 않았습니다.\n${unresolvedItems.map(i => `- ${i.product_code} / ${i.option_name || '-'}`).join('\n')}`)
      } else {
        alert(`입고처리 완료! (${deltas.reduce((s, d) => s + d.delta, 0)}개 입고)`)
      }
    } catch (e) {
      alert(`입고처리 중 오류: ${String(e)}`)
    } finally {
      setReceiveSaving(false)
    }
  }

  /* ── 품목별 바로 입고처리 ── */
  const openReceiveForItem = (p: Purchase, itemIdx: number) => {
    const item = p.items[itemIdx]
    const remaining = Math.max(0, item.ordered - item.received)
    setReceiveItemQty(remaining > 0 ? String(remaining) : '')
    setReceiveItemModal({ purchase: p, itemIdx })
  }

  const handleReceiveItemConfirm = async () => {
    if (!receiveItemModal) return
    const { purchase: p, itemIdx: i } = receiveItemModal
    const item = p.items[i]
    const qty = parseInt(receiveItemQty, 10)
    if (isNaN(qty) || qty <= 0) { alert('입고 수량을 입력하세요.'); return }

    setReceiveItemSaving(true)
    try {
      const newItems = p.items.map((it, idx) =>
        idx === i ? { ...it, received: it.received + qty } : it
      )
      const allReceived = newItems.every(it => it.received >= it.ordered)
      const newStatus = allReceived ? 'completed' : 'partial'
      const now = new Date().toISOString()

      const { error } = await apiUpdatePurchase(p.id, { items: newItems, status: newStatus, received_at: now })
      if (error) { alert(`입고처리 실패: ${error}`); return }

      let currentProducts = products as FP[]
      let prod = resolveProductForItem(currentProducts, item)
      if (!prod) {
        const fresh = await refreshProducts()
        if (fresh) { currentProducts = fresh; prod = resolveProductForItem(currentProducts, item) }
      }
      if (prod) {
        const bcTrim = (item.barcode || '').trim()
        await syncProductQty(currentProducts, [{ prodId: prod.id, optName: item.option_name || '', barcode: bcTrim || undefined, orderedDelta: 0, receivedDelta: qty }])
        const updated = applyDeltaToCache(currentProducts, [{ productCode: prod.code, barcode: item.barcode || '', optionName: item.option_name || '', orderedDelta: 0, receivedDelta: qty }])
        saveCachedProducts(updated)
        setProducts(updated)
        notifyProductsCacheSync()
      }

      await loadPurchases()
      setReceiveItemModal(null)
      if (prod) {
        alert(`입고 완료! ${item.option_name || item.product_code} ${qty}개 입고`)
      } else {
        alert(`입고처리는 완료됐지만, 상품관리에서 해당 품목(${item.product_code} / ${item.option_name || '-'})을 찾지 못해 재고에 반영되지 않았습니다.`)
      }
    } catch (e) {
      alert(`입고처리 중 오류: ${String(e)}`)
    } finally {
      setReceiveItemSaving(false)
    }
  }

  /* ── 옵션 이미지 맵: 바코드(트림) → 이미지 — 상품관리탭과 동일 ── */
  const optImages = useMemo(() => {
    const map: Record<string, string> = {}
    for (const p of products) {
      for (const o of p.options) {
        const bc = (o.barcode || '').trim()
        if (bc && o.image) map[bc] = o.image
      }
    }
    return map
  }, [products])

  /* ── 발주 목록 품목: 캐시에 이미지 없을 때 imageIds API로 바코드별 보강 ── */
  const poListImageProdIdsKey = useMemo(() => {
    const ids = new Set<string>()
    for (const p of poList) {
      for (const it of p.items) {
        const prod = products.find(x => x.code === it.product_code)
        if (prod?.id) ids.add(prod.id)
      }
    }
    return [...ids].sort().join(',')
  }, [poList, products])

  const [poListApiImages, setPoListApiImages] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!poListImageProdIdsKey) return
    const prodIds = poListImageProdIdsKey.split(',').filter(Boolean)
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
          if (!cancelled && Object.keys(imgs).length > 0) {
            setPoListApiImages(prev => ({ ...prev, ...imgs }))
          }
        } catch { /* ignore */ }
      }
    })()
    return () => { cancelled = true }
  }, [poListImageProdIdsKey, optImageFetchGen])

  /* ── 미입고 리스트: 상품관리탭 products 옵션 기준 (바코드별 ordered-received > 0) ── */
  const miItems = useMemo(() => {
    const rows: {
      barcode: string; productCode: string; optionName: string
      image: string
      ordered: number; received: number; missing: number
    }[] = []
    for (const p of products) {
      for (const o of p.options) {
        const ordered  = Number(o.ordered)  || 0
        const received = Number(o.received) || 0
        const missing  = Math.max(0, ordered - received)
        if (missing <= 0) continue
        rows.push({
          barcode:     (o.barcode || '').trim(),
          productCode: p.code,
          optionName:  o.name || (o as { korean_name?: string }).korean_name || '',
          image:       (o as { image?: string }).image || '',
          ordered,
          received,
          missing,
        })
      }
    }
    return rows.sort((a, b) => {
      const pc = a.productCode.localeCompare(b.productCode)
      if (pc !== 0) return pc
      return (a.barcode || '').localeCompare(b.barcode || '')
    })
  }, [products])

  /* KPI */
  const poOrderedQty = useMemo(() =>
    poList.reduce((s,p) => s + p.items.reduce((ss,i) => ss + i.ordered, 0), 0)
  , [poList])

  const poMonthKrw = useMemo(() =>
    poList.reduce((s,p) => s + calcOrderKrw(p, products, exchangeRate), 0)
  , [poList, products, exchangeRate])

  const miTotalQty = useMemo(() =>
    miItems.reduce((s, r) => s + r.missing, 0)
  , [miItems])

  const thStyle = (align: 'left'|'center' = 'center'): React.CSSProperties => ({
    padding:'6px 8px', fontWeight:800, color:'#64748b', fontSize: '10.5px', textAlign:align,
    borderBottom:'1px solid #f1f5f9', whiteSpace:'nowrap',
  })
  const tdStyle = (align: 'left'|'center' = 'center'): React.CSSProperties => ({
    padding:'7px 8px', textAlign:align, verticalAlign:'middle',
  })

  return (
    <div className="pm-page" style={{ display:'flex', flexDirection:'column', height:'100%', gap:0 }}>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12, flex:1, overflow:'hidden' }}>

        {/* ── 좌측: 발주 목록 ── */}
        <div style={{ display:'flex', flexDirection:'column', gap:10, overflow:'hidden' }}>

          {/* KPI 카드 */}
          <div className="pm-card" style={{ padding:'10px 14px', flexShrink:0 }}>
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:10 }}>
              <span style={{ fontSize: '14px', fontWeight:900, color:'#0f172a' }}>📦 발주/입고 목록</span>
              <span style={{ fontSize: '11px', color:'#94a3b8' }}>전체 {poList.length}건</span>
            </div>
            <MonthNav month={poMonth} setMonth={v => { setPoMonth(v); setExpandedPoId(null) }}/>
            <div style={{ display:'grid', gridTemplateColumns:'repeat(3,1fr)', gap:6, marginTop:10 }}>
              <div style={{ background:'#eff6ff', borderRadius:8, padding:'6px 10px' }}>
                <p style={{ fontSize: '9.5px', fontWeight:800, color:'#94a3b8' }}>총 발주건수</p>
                <p style={{ fontSize: '18px', fontWeight:900, color:'#2563eb', lineHeight:1 }}>{poList.length}</p>
              </div>
              <div style={{ background:'#f8fafc', borderRadius:8, padding:'6px 10px' }}>
                <p style={{ fontSize: '9.5px', fontWeight:800, color:'#94a3b8' }}>발주 수량</p>
                <p style={{ fontSize: '18px', fontWeight:900, color:'#1e293b', lineHeight:1 }}>{poOrderedQty.toLocaleString()}</p>
              </div>
              <div style={{ background:'#fefce8', borderRadius:8, padding:'6px 10px' }}>
                <p style={{ fontSize: '9.5px', fontWeight:800, color:'#94a3b8' }}>발주금액 (월누적)</p>
                <p style={{ fontSize: poMonthKrw > 0 ? 14 : 18, fontWeight:900,
                  color: poMonthKrw > 0 ? '#92400e' : '#cbd5e1', lineHeight:1,
                  marginTop: poMonthKrw > 0 ? 3 : 0 }}>
                  {poMonthKrw > 0 ? `₩${Math.round(poMonthKrw).toLocaleString()}` : '-'}
                </p>
              </div>
            </div>
          </div>

          {/* 검색바 */}
          <div className="pm-card" style={{ padding:'8px 12px', flexShrink:0, display:'flex', alignItems:'center', gap:8 }}>
            <div style={{ position:'relative', flex:1 }}>
              <Search size={13} style={{ position:'absolute', left:9, top:'50%', transform:'translateY(-50%)', color:'#94a3b8', pointerEvents:'none' }} />
              <input
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                placeholder="구매처 · 상품코드 · 옵션명 · 바코드 검색"
                style={{ width:'100%', height:32, paddingLeft:30, paddingRight:searchText ? 30 : 10, fontSize: '12px', fontWeight:600, border:'1.5px solid #e2e8f0', borderRadius:8, outline:'none', color:'#0f172a', boxSizing:'border-box' }}
              />
              {searchText && (
                <button onClick={() => setSearchText('')}
                  style={{ position:'absolute', right:8, top:'50%', transform:'translateY(-50%)', background:'none', border:'none', cursor:'pointer', display:'flex', alignItems:'center', padding:0 }}>
                  <X size={13} style={{ color:'#94a3b8' }} />
                </button>
              )}
            </div>
            {searchText && (
              <span style={{ fontSize: '11px', fontWeight:700, color:'#2563eb', background:'#eff6ff', padding:'3px 8px', borderRadius:6, whiteSpace:'nowrap' }}>
                {filteredPoList.length}건
              </span>
            )}
          </div>

          {/* 목록 테이블 */}
          <div className="pm-card" style={{ flex:1, overflow:'auto', padding:0 }}>
            {poList.length === 0
              ? <div style={{ textAlign:'center', padding:'40px 0', color:'#94a3b8' }}>
                  <PackagePlus size={28} style={{ opacity:0.2, margin:'0 auto 8px' }}/>
                  <p style={{ fontSize: '13px', fontWeight:700 }}>이 달의 발주 내역이 없습니다</p>
                </div>
              : filteredPoList.length === 0
              ? <div style={{ textAlign:'center', padding:'40px 0', color:'#94a3b8' }}>
                  <Search size={28} style={{ opacity:0.2, margin:'0 auto 8px' }}/>
                  <p style={{ fontSize: '13px', fontWeight:700 }}>검색 결과가 없습니다</p>
                </div>
              : <table style={{ width:'100%', borderCollapse:'collapse', fontSize: '12px' }}>
                  <thead style={{ position:'sticky', top:0, zIndex:1 }}>
                    <tr style={{ background:'#f8fafc' }}>
                      <th style={thStyle('left')}>발주일</th>
                      <th style={thStyle('left')}>구매처</th>
                      <th style={thStyle()}>품목</th>
                      <th style={thStyle()}>발주수량</th>
                      <th style={thStyle()}>발주금액</th>
                      <th style={{ ...thStyle(), width:72 }}>입고처리</th>
                      <th style={{ ...thStyle(), width:28 }}></th>
                      <th style={{ ...thStyle(), width:32 }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPoList.map(p => {
                      const tOrd      = p.items.reduce((s,i) => s + i.ordered, 0)
                      const lineKrw   = calcOrderKrw(p, products, exchangeRate)
                      const isOpen    = expandedPoId === p.id
                      const isDeleting = deletingIds.has(p.id)
                      return (
                        <>
                          <tr key={p.id}
                            onClick={() => { if (!isDeleting) setExpandedPoId(isOpen ? null : p.id) }}
                            style={{ borderBottom:'1px solid #f8fafc', cursor: isDeleting ? 'not-allowed' : 'pointer', background: isDeleting ? '#fef2f2' : isOpen ? '#eff6ff' : p.status === 'completed' ? '#f0fdf4' : p.status === 'partial' ? '#fffbeb' : undefined, opacity: isDeleting ? 0.6 : 1 }}
                            onMouseEnter={e => { if (!isOpen && !isDeleting) e.currentTarget.style.background='#f8fafc' }}
                            onMouseLeave={e => { if (!isOpen && !isDeleting) e.currentTarget.style.background = p.status === 'completed' ? '#f0fdf4' : p.status === 'partial' ? '#fffbeb' : '' }}
                          >
                            <td style={tdStyle('left')}>
                              <span style={{ fontSize: '11.5px', fontWeight:700, color:'#334155' }}>{fmtDateShort(p.order_date)}</span>
                              <span style={{ display:'block', fontSize: '10px', color:'#94a3b8' }}>{p.order_date}</span>
                            </td>
                            <td style={{ ...tdStyle('left'), fontSize: '11.5px', color:'#475569' }}>{p.supplier||'-'}</td>
                            <td style={{ ...tdStyle(), color:'#64748b' }}>{p.items.length}건</td>
                            <td style={{ ...tdStyle(), fontWeight:800, color:'#1e293b' }}>{tOrd.toLocaleString()}</td>
                            <td style={{ ...tdStyle(), fontWeight:900, color: lineKrw > 0 ? '#92400e' : '#cbd5e1', fontSize: '11.5px' }}>
                              {lineKrw > 0 ? `₩${Math.round(lineKrw).toLocaleString()}` : '-'}
                            </td>
                            <td style={tdStyle()}>
                              {isOpen ? <ChevronUp size={13} color="#94a3b8"/> : <ChevronDown size={13} color="#94a3b8"/>}
                            </td>
                            {/* 입고처리 버튼 */}
                            <td style={tdStyle()} onClick={e => e.stopPropagation()}>
                              {p.status === 'completed' ? (
                                <span style={{ fontSize:'9.5px', fontWeight:800, color:'#059669', background:'#dcfce7', padding:'3px 7px', borderRadius:5, whiteSpace:'nowrap' }}>입고완료</span>
                              ) : p.status === 'partial' ? (
                                <button
                                  onClick={() => openReceiveModal(p)}
                                  disabled={isDeleting}
                                  title="추가 입고처리"
                                  style={{ display:'inline-flex', alignItems:'center', gap:3, padding:'3px 8px', background:'#fff7ed', color:'#d97706', border:'1px solid #fed7aa', borderRadius:6, fontSize:'10px', fontWeight:800, cursor:isDeleting?'not-allowed':'pointer' }}>
                                  <PackageCheck size={11}/>부분입고
                                </button>
                              ) : (
                                <button
                                  onClick={() => openReceiveModal(p)}
                                  disabled={isDeleting}
                                  title="입고처리"
                                  style={{ display:'inline-flex', alignItems:'center', gap:3, padding:'3px 8px', background:'#ecfdf5', color:'#059669', border:'1px solid #bbf7d0', borderRadius:6, fontSize:'10px', fontWeight:800, cursor:isDeleting?'not-allowed':'pointer' }}>
                                  <PackageCheck size={11}/>입고
                                </button>
                              )}
                            </td>
                            {/* 삭제 버튼 */}
                            <td style={tdStyle()} onClick={e => e.stopPropagation()}>
                              <button
                                onClick={() => handleDeletePurchase(p)}
                                disabled={isDeleting}
                                title="발주 삭제"
                                style={{ width:24, height:24, borderRadius:6, border:'1px solid #fecaca', background:'#fef2f2', cursor: isDeleting ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', padding:0 }}
                                onMouseEnter={e => { e.currentTarget.style.background='#fee2e2'; e.currentTarget.style.borderColor='#ef4444' }}
                                onMouseLeave={e => { e.currentTarget.style.background='#fef2f2'; e.currentTarget.style.borderColor='#fecaca' }}
                              >
                                <Trash2 size={11} color={isDeleting ? '#94a3b8' : '#ef4444'} />
                              </button>
                            </td>
                          </tr>
                          {isOpen && (
                            <tr key={`${p.id}-detail`}>
                              <td colSpan={8} style={{ padding:0, background:'#f0f9ff' }}>
                                <table style={{ width:'100%', borderCollapse:'collapse', fontSize: '11px' }}>
                                  <thead>
                                    <tr style={{ background:'#dbeafe' }}>
                                      {['','상품코드','옵션명','바코드','발주수량','입고','편집','삭제'].map((h, hi) => (
                                        <th key={hi} style={{ padding:'4px 8px', fontWeight:800, color:'#1d4ed8', textAlign: hi === 4 || hi === 5 ? 'center' : 'left', fontSize: '10px' }}>{h}</th>
                                      ))}
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {p.items.map((item, i) => {
                                      const key      = `${p.id}-${i}`
                                      const isEditing = editingKey === key
                                      const isSaving  = savingKeys.has(key)
                                      const isItemDel = deletingItemKeys.has(key)
                                      const bc        = (item.barcode || '').trim()
                                      const itemImg   = bc ? (optImages[bc] || poListApiImages[bc]) : ''
                                      return (
                                        <tr key={i} style={{ borderBottom:'1px solid #e0f2fe', background: isEditing ? '#fafffe' : isItemDel ? '#fef2f2' : undefined, opacity: isItemDel ? 0.65 : 1 }}>
                                          <td style={{ padding:'4px 8px', width:36 }}>
                                            <div style={{ width:28, height:28, borderRadius:5, overflow:'hidden', background:'#dbeafe', flexShrink:0 }}>
                                              {itemImg
                                                ? <img src={itemImg} alt="" style={{ width:'100%', height:'100%', objectFit:'cover' }}/>
                                                : <div style={{ width:'100%', height:'100%' }}/>}
                                            </div>
                                          </td>
                                          <td style={{ padding:'4px 8px', color:'#334155', fontFamily:'monospace', fontSize: '10.5px' }}>{item.product_code}</td>
                                          <td style={{ padding:'4px 8px', color:'#475569', fontSize: '10.5px' }}>{item.option_name||'-'}</td>
                                          <td data-pm-barcode="1" style={{ padding:'4px 8px', fontFamily:'monospace', fontSize: '10px' }}>{item.barcode||'-'}</td>
                                          {/* 발주수량 - 편집 모드 */}
                                          <td style={{ padding:'4px 8px', textAlign:'center' }}>
                                            {isEditing ? (
                                              <input
                                                ref={editInputRef}
                                                type="number" min={0}
                                                value={editQty}
                                                onChange={e => setEditQty(e.target.value)}
                                                onKeyDown={e => {
                                                  if (e.key === 'Enter') handleSaveItemQty(p, i)
                                                  if (e.key === 'Escape') setEditingKey(null)
                                                }}
                                                style={{ width:58, height:24, fontSize: '11.5px', fontWeight:800, textAlign:'center', border:'1.5px solid #3b82f6', borderRadius:6, outline:'none', padding:'0 4px' }}
                                              />
                                            ) : (
                                              <span style={{ fontWeight:800, color:'#1d4ed8' }}>{item.ordered}</span>
                                            )}
                                          </td>
                                          {/* 품목별 바로 입고 버튼 */}
                                          <td style={{ padding:'4px 8px', textAlign:'center' }}>
                                            <button
                                              type="button"
                                              onClick={() => openReceiveForItem(p, i)}
                                              disabled={isEditing || isSaving || isItemDel || isDeleting || item.received >= item.ordered}
                                              title={item.received >= item.ordered ? '이미 완전입고됨' : '이 품목만 입고처리'}
                                              style={{
                                                display:'inline-flex', alignItems:'center', gap:2,
                                                padding:'3px 7px', borderRadius:5,
                                                border:'1px solid #bbf7d0', background:'#ecfdf5',
                                                color:'#059669', fontSize:'9.5px', fontWeight:800,
                                                cursor: (isEditing || isSaving || isItemDel || isDeleting || item.received >= item.ordered) ? 'not-allowed' : 'pointer',
                                                opacity: (isEditing || isSaving || isItemDel || isDeleting || item.received >= item.ordered) ? 0.4 : 1,
                                              }}
                                            >
                                              <PackageCheck size={9}/>입고
                                            </button>
                                          </td>
                                          {/* 편집/저장/취소 버튼 */}
                                          <td style={{ padding:'4px 8px', textAlign:'center', whiteSpace:'nowrap' }}>
                                            {isEditing ? (
                                              <span style={{ display:'inline-flex', gap:4 }}>
                                                <button
                                                  onClick={() => handleSaveItemQty(p, i)}
                                                  disabled={isSaving}
                                                  title="저장"
                                                  style={{ width:22, height:22, borderRadius:5, border:'none', background:'#059669', cursor: isSaving ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                                                  <Check size={12} color="white" />
                                                </button>
                                                <button
                                                  onClick={() => setEditingKey(null)}
                                                  title="취소"
                                                  style={{ width:22, height:22, borderRadius:5, border:'none', background:'#f1f5f9', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                                                  <X size={12} color="#64748b" />
                                                </button>
                                              </span>
                                            ) : (
                                              <button
                                                onClick={() => { setEditingKey(key); setEditQty(String(item.ordered)); setTimeout(() => editInputRef.current?.select(), 30) }}
                                                title="수량 수정"
                                                style={{ width:22, height:22, borderRadius:5, border:'1px solid #e2e8f0', background:'#f8fafc', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}
                                                onMouseEnter={e => { e.currentTarget.style.background='#eff6ff'; e.currentTarget.style.borderColor='#3b82f6' }}
                                                onMouseLeave={e => { e.currentTarget.style.background='#f8fafc'; e.currentTarget.style.borderColor='#e2e8f0' }}>
                                                <Pencil size={10} color="#64748b" />
                                              </button>
                                            )}
                                          </td>
                                          <td style={{ padding:'4px 8px', textAlign:'center' }}>
                                            <button
                                              type="button"
                                              onClick={() => void handleDeletePurchaseItem(p, i)}
                                              disabled={isEditing || isSaving || isItemDel || isDeleting}
                                              title="이 품목만 삭제"
                                              style={{
                                                width:22, height:22, borderRadius:5, border:'1px solid #fecaca', background:'#fef2f2',
                                                cursor: (isEditing || isSaving || isItemDel || isDeleting) ? 'not-allowed' : 'pointer',
                                                display:'inline-flex', alignItems:'center', justifyContent:'center', padding:0, opacity: (isEditing || isSaving || isItemDel || isDeleting) ? 0.45 : 1,
                                              }}
                                            >
                                              <Trash2 size={10} color="#ef4444" />
                                            </button>
                                          </td>
                                        </tr>
                                      )
                                    })}
                                  </tbody>
                                </table>
                              </td>
                            </tr>
                          )}
                        </>
                      )
                    })}
                  </tbody>
                </table>
            }
          </div>
        </div>

        {/* ── 우측: 미입고 리스트 (전체·바코드순) ── */}
        <div style={{ display:'flex', flexDirection:'column', gap:10, overflow:'hidden' }}>

          {/* KPI 카드 */}
          <div className="pm-card" style={{ padding:'10px 14px', flexShrink:0 }}>
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:10 }}>
              <span style={{ fontSize: '14px', fontWeight:900, color:'#0f172a' }}>🚚 미입고 리스트</span>
              <span style={{ fontSize: '11px', color:'#94a3b8' }}>전체 {miItems.length}건</span>
            </div>
            <div style={{ display:'grid', gridTemplateColumns:'repeat(2,1fr)', gap:6 }}>
              <div style={{ background:'#fff7ed', borderRadius:8, padding:'6px 10px' }}>
                <p style={{ fontSize: '9.5px', fontWeight:800, color:'#94a3b8' }}>미입고 품목 수</p>
                <p style={{ fontSize: '18px', fontWeight:900, color:'#d97706', lineHeight:1 }}>{miItems.length}</p>
              </div>
              <div style={{ background:'#f8fafc', borderRadius:8, padding:'6px 10px' }}>
                <p style={{ fontSize: '9.5px', fontWeight:800, color:'#94a3b8' }}>미입고 수량</p>
                <p style={{ fontSize: '18px', fontWeight:900, color:'#1e293b', lineHeight:1 }}>{miTotalQty.toLocaleString()}</p>
              </div>
            </div>
          </div>

          {/* 목록 테이블 */}
          <div className="pm-card" style={{ flex:1, overflow:'auto', padding:0 }}>
            {miItems.length === 0
              ? <div style={{ textAlign:'center', padding:'40px 0', color:'#94a3b8' }}>
                  <Truck size={28} style={{ opacity:0.2, margin:'0 auto 8px' }}/>
                  <p style={{ fontSize: '13px', fontWeight:700 }}>미입고 항목이 없습니다</p>
                </div>
              : <table style={{ width:'100%', borderCollapse:'collapse', fontSize: '12px' }}>
                  <thead style={{ position:'sticky', top:0, zIndex:1 }}>
                    <tr style={{ background:'#f8fafc' }}>
                      <th style={thStyle()}>이미지</th>
                      <th style={thStyle()}>바코드</th>
                      <th style={thStyle('left')}>상품코드</th>
                      <th style={thStyle('left')}>옵션명</th>
                      <th style={thStyle()}>발주</th>
                      <th style={thStyle()}>입고</th>
                      <th style={thStyle()}>미입고</th>
                    </tr>
                  </thead>
                  <tbody>
                    {miItems.map((row, idx) => (
                      <tr key={idx}
                        style={{ borderBottom:'1px solid #f8fafc' }}
                        onMouseEnter={e => { e.currentTarget.style.background='#fffbeb' }}
                        onMouseLeave={e => { e.currentTarget.style.background='' }}
                      >
                        <td style={{ ...tdStyle(), width:36 }}>
                          <div style={{ width:28, height:28, borderRadius:6, overflow:'hidden', background:'#f1f5f9', flexShrink:0, margin:'0 auto' }}>
                            {row.image
                              ? <img src={row.image} alt="" style={{ width:'100%', height:'100%', objectFit:'cover' }}/>
                              : <div style={{ width:'100%', height:'100%' }}/>}
                          </div>
                        </td>
                        <td data-pm-barcode="1" style={{ ...tdStyle(), fontFamily:'monospace', fontSize: '10.5px', whiteSpace:'nowrap' }}>
                          {row.barcode || '-'}
                        </td>
                        <td style={{ ...tdStyle('left'), fontFamily:'monospace', fontSize: '11px', color:'#059669', fontWeight:800 }}>
                          {row.productCode}
                        </td>
                        <td style={{ ...tdStyle('left'), fontSize: '11px', color:'#475569', maxWidth:100 }}>
                          <span style={{ display:'block', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                            {row.optionName || '-'}
                          </span>
                        </td>
                        <td style={{ ...tdStyle(), fontWeight:700, color:'#64748b' }}>{row.ordered}</td>
                        <td style={{ ...tdStyle(), fontWeight:700, color:'#059669' }}>{row.received}</td>
                        <td style={{ ...tdStyle() }}>
                          <span style={{ fontSize: '12px', fontWeight:900, background:'#fff7ed', color:'#d97706',
                            padding:'2px 8px', borderRadius:6 }}>
                            {row.missing}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
            }
          </div>
        </div>

      </div>

      {/* ── 입고처리 모달 ── */}
      {receiveModal && (
        <div
          onMouseDown={e => { receiveBdRef.current = e.target === e.currentTarget }}
          onClick={e => { if (receiveBdRef.current && e.target === e.currentTarget) setReceiveModal(null) }}
          style={{ position:'fixed', inset:0, background:'rgba(15,23,42,0.5)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:20 }}>
          <div className="pm-card" style={{ width:'100%', maxWidth:560, maxHeight:'80vh', overflow:'auto' }}>
            <div style={{ padding:'16px 20px', borderBottom:'1px solid #f1f5f9', display:'flex', alignItems:'center', gap:10 }}>
              <div style={{ width:32, height:32, borderRadius:10, background:'#ecfdf5', display:'flex', alignItems:'center', justifyContent:'center' }}>
                <PackageCheck size={16} color="#059669"/>
              </div>
              <div>
                <p style={{ fontSize:'14px', fontWeight:900, color:'#0f172a' }}>입고처리</p>
                <p style={{ fontSize:'11px', color:'#94a3b8' }}>
                  {receiveModal.order_date} {receiveModal.supplier ? `· ${receiveModal.supplier}` : ''} — {receiveModal.items.length}개 품목
                </p>
              </div>
              <div style={{ flex:1 }}/>
              <button onClick={() => setReceiveModal(null)}
                style={{ width:28, height:28, borderRadius:8, border:'none', background:'#f1f5f9', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                <X size={14} color="#64748b"/>
              </button>
            </div>
            <div style={{ padding:'16px 20px' }}>
              <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'12px' }}>
                <thead>
                  <tr style={{ background:'#f8fafc' }}>
                    {['상품코드','옵션명','바코드','발주','기입고','입고수량'].map(h => (
                      <th key={h} style={{ padding:'6px 8px', fontWeight:800, color:'#64748b', fontSize:'10.5px', textAlign: h==='입고수량'?'center':'left', borderBottom:'1px solid #f1f5f9' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {receiveModal.items.map((item, i) => {
                    const remaining = Math.max(0, item.ordered - item.received)
                    return (
                      <tr key={i} style={{ borderBottom:'1px solid #f8fafc' }}>
                        <td style={{ padding:'7px 8px', fontFamily:'monospace', fontSize:'11px', color:'#059669', fontWeight:800 }}>{item.product_code}</td>
                        <td style={{ padding:'7px 8px', fontSize:'11px', color:'#475569' }}>{item.option_name||'-'}</td>
                        <td data-pm-barcode="1" style={{ padding:'7px 8px', fontFamily:'monospace', fontSize:'10px' }}>{item.barcode||'-'}</td>
                        <td style={{ padding:'7px 8px', fontWeight:700, color:'#64748b', textAlign:'center' }}>{item.ordered}</td>
                        <td style={{ padding:'7px 8px', fontWeight:700, color:'#059669', textAlign:'center' }}>{item.received}</td>
                        <td style={{ padding:'7px 8px', textAlign:'center' }}>
                          <input
                            type="number" min="0" max={item.ordered}
                            value={receiveQtys[i] ?? ''}
                            onChange={e => setReceiveQtys(prev => ({ ...prev, [i]: e.target.value }))}
                            placeholder={String(remaining)}
                            style={{ width:64, height:28, textAlign:'center', fontSize:'12px', fontWeight:800, border:`1.5px solid ${remaining > 0 ? '#86efac' : '#e2e8f0'}`, borderRadius:7, outline:'none', color:'#059669' }}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <div style={{ display:'flex', justifyContent:'flex-end', gap:8, marginTop:16 }}>
                <button onClick={() => setReceiveModal(null)}
                  style={{ padding:'8px 18px', background:'#f1f5f9', color:'#475569', border:'none', borderRadius:9, fontSize:'13px', fontWeight:800, cursor:'pointer' }}>
                  취소
                </button>
                <button onClick={handleReceiveConfirm} disabled={receiveSaving}
                  style={{ display:'flex', alignItems:'center', gap:6, padding:'8px 20px', background:'#059669', color:'white', border:'none', borderRadius:9, fontSize:'13px', fontWeight:800, cursor:receiveSaving?'not-allowed':'pointer', opacity:receiveSaving?0.7:1 }}>
                  <PackageCheck size={14}/>
                  {receiveSaving ? '처리 중...' : '입고확정'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── 품목별 바로 입고처리 모달 ── */}
      {receiveItemModal && (() => {
        const { purchase: p, itemIdx: i } = receiveItemModal
        const item = p.items[i]
        const remaining = Math.max(0, item.ordered - item.received)
        return (
          <div
            onMouseDown={e => { receiveItemBdRef.current = e.target === e.currentTarget }}
            onClick={e => { if (receiveItemBdRef.current && e.target === e.currentTarget) setReceiveItemModal(null) }}
            style={{ position:'fixed', inset:0, background:'rgba(15,23,42,0.5)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1100, padding:20 }}>
            <div className="pm-card" style={{ width:'100%', maxWidth:400 }}>
              <div style={{ padding:'14px 18px', borderBottom:'1px solid #f1f5f9', display:'flex', alignItems:'center', gap:10 }}>
                <div style={{ width:30, height:30, borderRadius:9, background:'#ecfdf5', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  <PackageCheck size={15} color="#059669"/>
                </div>
                <div>
                  <p style={{ fontSize:'13px', fontWeight:900, color:'#0f172a' }}>품목 입고처리</p>
                  <p style={{ fontSize:'10.5px', color:'#94a3b8' }}>
                    {p.order_date}{p.supplier ? ` · ${p.supplier}` : ''}
                  </p>
                </div>
                <div style={{ flex:1 }}/>
                <button onClick={() => setReceiveItemModal(null)}
                  style={{ width:26, height:26, borderRadius:7, border:'none', background:'#f1f5f9', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  <X size={13} color="#64748b"/>
                </button>
              </div>
              <div style={{ padding:'16px 18px' }}>
                {/* 품목 정보 */}
                <div style={{ background:'#f8fafc', borderRadius:8, padding:'10px 14px', marginBottom:14 }}>
                  <div style={{ display:'grid', gridTemplateColumns:'auto 1fr', gap:'4px 12px' }}>
                    <span style={{ fontSize:'10px', color:'#94a3b8', fontWeight:700 }}>상품코드</span>
                    <span style={{ fontSize:'11px', fontWeight:800, color:'#059669', fontFamily:'monospace' }}>{item.product_code}</span>
                    <span style={{ fontSize:'10px', color:'#94a3b8', fontWeight:700 }}>옵션명</span>
                    <span style={{ fontSize:'11px', color:'#334155', fontWeight:700 }}>{item.option_name || '-'}</span>
                    <span style={{ fontSize:'10px', color:'#94a3b8', fontWeight:700 }}>바코드</span>
                    <span style={{ fontSize:'11px', color:'#475569', fontFamily:'monospace' }}>{item.barcode || '-'}</span>
                    <span style={{ fontSize:'10px', color:'#94a3b8', fontWeight:700 }}>발주/기입고</span>
                    <span style={{ fontSize:'11px', fontWeight:800, color:'#1e293b' }}>
                      {item.ordered}개 / {item.received}개 입고됨
                      {remaining > 0 && <span style={{ color:'#d97706', marginLeft:6 }}>({remaining}개 미입고)</span>}
                    </span>
                  </div>
                </div>
                {/* 입고 수량 입력 */}
                <div style={{ marginBottom:16 }}>
                  <p style={{ fontSize:'11px', fontWeight:800, color:'#0f172a', marginBottom:7 }}>입고 수량</p>
                  <input
                    type="number" min="1" max={item.ordered}
                    value={receiveItemQty}
                    onChange={e => setReceiveItemQty(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && void handleReceiveItemConfirm()}
                    placeholder={String(remaining)}
                    autoFocus
                    style={{ width:'100%', height:40, textAlign:'center', fontSize:'18px', fontWeight:900, border:`2px solid #86efac`, borderRadius:8, outline:'none', color:'#059669', boxSizing:'border-box' }}
                  />
                </div>
                {/* 버튼 */}
                <div style={{ display:'flex', gap:8 }}>
                  <button onClick={() => setReceiveItemModal(null)} disabled={receiveItemSaving}
                    style={{ flex:1, padding:'9px 0', borderRadius:8, border:'1px solid #e2e8f0', background:'#f8fafc', color:'#64748b', fontSize:'12px', fontWeight:800, cursor:'pointer' }}>
                    취소
                  </button>
                  <button onClick={() => void handleReceiveItemConfirm()} disabled={receiveItemSaving}
                    style={{ flex:2, padding:'9px 0', borderRadius:8, border:'none', background: receiveItemSaving ? '#bbf7d0' : '#059669', color:'#fff', fontSize:'13px', fontWeight:900, cursor: receiveItemSaving ? 'not-allowed' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
                    <PackageCheck size={14}/>
                    {receiveItemSaving ? '처리 중...' : '입고 확정'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
