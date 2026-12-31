import { broadcastDashboardRefresh } from './dashboard-sync'
import { canonicalMallDisplayName } from './mall-display-names'
import { dropRegenerableCaches, evacuateOrderRegRawSync, idbGet, idbSet, writeLocalOrders } from './local-quota'
import { scheduleLivePush } from './live-sync'

/* ─── 출고내역 타입 ─────────────────────────────────────── */
export interface ShippedOrder extends Omit<Order, 'status'> {
  status: 'shipped' | 'delivered'
  shipped_at: string        // 출고확정 시각 ISO string
  history_moved?: boolean   // 송장전송파일 탭에서 출고내역 탭으로 이동 완료 여부
  stock_applied?: boolean   // 출고확정 시 재고 차감 완료 여부
}

export const SHIPPED_ORDERS_KEY = 'pm_shipped_orders_v1'

export function loadShippedOrders(): ShippedOrder[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(SHIPPED_ORDERS_KEY)
    const list = raw ? (JSON.parse(raw) as ShippedOrder[]) : []
    // 11/2 출고내역 쇼핑몰명 보정(카페24·모바일웹 → 위드라온) — 읽을 때 즉시 적용 + 서버 원본 1회 갱신
    return readWithLegacyRename(SHIPPED_ORDERS_KEY, list, changed => {
      if (withlaonShippedServerSynced) return
      withlaonShippedServerSynced = true
      void persistShippedUpsertsToServer(changed)
    })
  } catch { return [] }
}

async function persistShippedUpsertsToServer(updates: ShippedOrder[]) {
  if (typeof window === 'undefined' || updates.length === 0) return
  try {
    await fetch('/api/pm-shipped-orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upserts: updates }),
    })
  } catch { /* ignore */ }
}

async function persistShippedDeletesToServer(ids: string[]) {
  if (typeof window === 'undefined' || ids.length === 0) return
  try {
    await fetch('/api/pm-shipped-orders', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
  } catch { /* ignore */ }
}

/** localStorage 용량 초과(QuotaExceededError) 시 이미 "출고내역으로 이동" 처리되어
 *  서버에도 안전하게 남아있는 오래된 건부터 로컬 캐시에서 정리한 뒤 재시도한다.
 *  ※ 서버(Supabase pm_shipped_orders)에는 원본이 그대로 남아있으므로 데이터 손실은 없고,
 *    필요 시 hydrateShippedOrdersFromServer() 로 언제든 복구된다.
 *  이 저장 함수가 도입되기 전에는 목록이 커지면 저장이 "조용히" 실패해
 *  방금 저장한 송장이 송장전송파일 탭에 아예 표시되지 않는 문제가 있었다. */
function safeSetShippedOrders(list: ShippedOrder[]): boolean {
  const trySet = (arr: ShippedOrder[]) => {
    try { localStorage.setItem(SHIPPED_ORDERS_KEY, JSON.stringify(arr)); return true }
    catch { return false }
  }
  if (trySet(list)) return true

  const byOldestMovedFirst = [...list]
    .filter(o => o.history_moved === true)
    .sort((a, b) => {
      const ad = (a.shipped_at || a.order_date || '')
      const bd = (b.shipped_at || b.order_date || '')
      return ad.localeCompare(bd)
    })

  let pruned = list
  let removed = 0
  for (const victim of byOldestMovedFirst) {
    pruned = pruned.filter(o => o.id !== victim.id)
    removed++
    if (trySet(pruned)) {
      console.warn(`[pm_shipped_orders_v1] 저장 공간 부족으로 이미 이동 완료된 과거 출고건 ${removed}개를 로컬 캐시에서 정리했습니다. (서버 데이터는 유지됨)`)
      return true
    }
  }
  console.error('[pm_shipped_orders_v1] localStorage 저장 실패 — 서버에는 반영되었으나 이 브라우저 캐시에는 즉시 표시되지 않을 수 있습니다. 새로고침하면 서버에서 자동 복구됩니다.')
  return false
}

/** 서버(pm_shipped_orders)와 로컬 캐시 병합. DB가 비어 있고 로컬만 있으면 1회 업로드 */
export async function hydrateShippedOrdersFromServer(): Promise<void> {
  if (typeof window === 'undefined') return
  try {
    const res = await fetch('/api/pm-shipped-orders')
    if (!res.ok) return
    const json = (await res.json()) as { orders?: ShippedOrder[] }
    const remote = Array.isArray(json.orders) ? json.orders : []
    const local = loadShippedOrders()

    if (remote.length === 0 && local.length > 0) {
      const fixedLocal = renameLegacyWithlaonShippedChannels(local)
      if (fixedLocal.changed.length > 0) safeSetShippedOrders(fixedLocal.next)
      await persistShippedUpsertsToServer(fixedLocal.next)
      return
    }

    const byId = new Map<string, ShippedOrder>()
    for (const o of local) byId.set(o.id, o)
    for (const o of remote) byId.set(o.id, o)
    // 11/2 출고내역 쇼핑몰명 보정(카페24·모바일웹 → 위드라온) — 서버 원본도 함께 갱신
    const fixed = renameLegacyWithlaonShippedChannels(Array.from(byId.values()))
    safeSetShippedOrders(fixed.next)
    if (fixed.changed.length > 0) void persistShippedUpsertsToServer(fixed.changed)
    broadcastDashboardRefresh()
  } catch { /* ignore */ }
}

/** 출고 저장소: id 기준 병합만 (전달하지 않은 id는 삭제하지 않음). 제거는 removeShippedOrdersByIds. */
export function upsertShippedOrders(updates: ShippedOrder[]) {
  if (updates.length === 0) return
  const prev = loadShippedOrders()
  const upd  = new Map(updates.map(o => [o.id, o]))
  const next: ShippedOrder[] = prev.map(o => upd.get(o.id) ?? o)
  for (const o of updates) {
    if (!prev.some(p => p.id === o.id)) next.push(o)
  }
  safeSetShippedOrders(next)
  broadcastDashboardRefresh()
  void persistShippedUpsertsToServer(updates)
}

/** 사용자가 명시적으로 삭제·출고취소한 출고 건만 제거 */
export function removeShippedOrdersByIds(ids: string[]) {
  if (ids.length === 0) return
  const idSet = new Set(ids)
  const prev = loadShippedOrders()
  safeSetShippedOrders(prev.filter(o => !idSet.has(o.id)))
  broadcastDashboardRefresh()
  void persistShippedDeletesToServer(ids)
}

/** @deprecated 호환용: 내용은 upsertShippedOrders 와 동일(부분 배열로 기존 데이터를 지우지 않음) */
export function saveShippedOrders(orders: ShippedOrder[]) {
  upsertShippedOrders(orders)
}

/** 출고내역 탭 표시 조건: 송장 탭에서 '이동'한 건 + 출고확정(delivered). stored JSON 에 status 대소문자/공백만 다른 경우 보정 */
export function isVisibleInShippingHistory(o: ShippedOrder): boolean {
  if (o.history_moved === true) return true
  const st = String((o as { status?: unknown }).status ?? '').trim().toLowerCase()
  return st === 'delivered'
}

/** 출고확정(delivered) — 판매·발주추천 집계에 포함되는 건만 */
export function isShippedOrderDelivered(o: ShippedOrder): boolean {
  return String((o as { status?: unknown }).status ?? '').trim().toLowerCase() === 'delivered'
}

/** 집계용 로컬 일자 YYYY-MM-DD (shipped_at ISO → 로컬 캘린더, 없으면 order_date 앞 10자) */
export function shippedOrderLocalYmd(o: ShippedOrder): string {
  const raw = (o.shipped_at || '').trim()
  if (raw) {
    const d = new Date(raw)
    if (!Number.isNaN(d.getTime())) {
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const day = String(d.getDate()).padStart(2, '0')
      return `${y}-${m}-${day}`
    }
  }
  const od = (o.order_date || '').trim()
  if (od.length >= 10) return od.slice(0, 10)
  /* 출고확정인데 일자 필드가 비면 로컬 오늘 (당일 확정 집계 누락 방지) */
  if (isShippedOrderDelivered(o)) {
    const n = new Date()
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`
  }
  return ''
}

/** YYYY-M-D / YYYY-MM-DD 문자열을 비교·집계용 YYYY-MM-DD로 통일 */
export function ymdComparable(s: string): string {
  const t = (s || '').trim().slice(0, 10)
  if (!t) return ''
  const p = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (p) return `${p[1]}-${String(Number(p[2])).padStart(2, '0')}-${String(Number(p[3])).padStart(2, '0')}`
  return t
}

/** CJ 송장 받는분성명. 한 글자면 택배 양식용으로 뒤에 마침표를 붙인다. 예: 집 → 집. */
export function cjRecipientName(name: string | undefined | null): string {
  const n = String(name ?? '').trim()
  if (Array.from(n).length === 1) return `${n}.`
  return n
}

/* ─── 주문 타입 ─────────────────────────────────────────── */
export interface OrderItem {
  product_name: string
  sku?: string
  quantity: number
  unit_price?: number
  option?: string
}

/** 출고일 기준 실매출 배율 적용 시작일 (이 날짜 출고분부터 쇼핑몰별 정산 반영) */
export const DASHBOARD_NET_REVENUE_SHIP_DATE = '2026-04-01'

function listPriceSumFromItems(items: OrderItem[]): number {
  return items.reduce((s, it) => s + (Number(it.unit_price) || 0) * (Number(it.quantity) || 0), 0)
}

function normalizeMallForNetRev(channel: string): string {
  let s = canonicalMallDisplayName(String(channel ?? '').trim())
  if (s.includes('스마트스토어') || s === '네이버 스마트스토어') return '스마트스토어'
  // 자사몰 계열(네이버페이·모바일웹·위드라온)은 카페24와 동일 배율 버킷
  if (s === '네이버페이' || s === '네이버 페이' || s === '모바일웹' || s === '모바일 웹' || s === '위드라온') return '카페24'
  return s
}

/** 출고 확정 건(기준일 이후 출고)만 판매가(라인 합)×쇼핑몰 배율 / 올웨이즈 N열. 그 외는 total_amount */
export function dashboardOrderAmount(o: Order | ShippedOrder): number {
  if (o.status === 'cancelled') return 0
  const base = Number(o.total_amount) || 0
  const shippedAt = (o as ShippedOrder).shipped_at
  if (!shippedAt || typeof shippedAt !== 'string') return base
  const shipDay = shippedAt.slice(0, 10)
  if (!shipDay || shipDay < DASHBOARD_NET_REVENUE_SHIP_DATE) return base

  const list = listPriceSumFromItems(o.items ?? [])
  const importSrc = String((o.extra_data as Record<string, unknown> | undefined)?.['import_source'] ?? '')
  const isAlways = o.channel === '올웨이즈' || importSrc === '올웨이즈'
  if (isAlways) {
    const nRaw = (o.extra_data as Record<string, unknown> | undefined)?.['올웨이즈_N열정산']
    const n = typeof nRaw === 'number' ? nRaw : parseFloat(String(nRaw ?? '').replace(/,/g, ''))
    if (Number.isFinite(n)) return n
    return list
  }

  const ch = normalizeMallForNetRev(o.channel)
  if (ch === '에이블리' || ch === '스마트스토어' || ch === '토스쇼핑' || ch === '카페24') return list * 0.9
  if (ch === '옥션' || ch === 'G마켓' || ch === '쿠팡' || ch === '11번가' || ch === '롯데ON' || ch === '롯데온' || ch === '오늘의집') return list * 0.87
  if (ch === 'SSG종합몰' || ch === 'SSG' || ch === '지에스샵' || ch === '패션플러스' || ch === '하프클럽') return list * 0.75
  return base
}

/** 동일 id가 주문/큐와 출고에 모두 있을 때 출고 스냅샷으로 실매출 계산 */
export function dashboardAmountForMergedRow(
  o: Order | ShippedOrder,
  shippedById: Map<string, ShippedOrder>,
): number {
  const src = shippedById.get(o.id) ?? o
  return dashboardOrderAmount(src)
}

export interface Order {
  id: string
  order_date: string        // YYYY-MM-DD
  order_number: string
  channel: string
  customer_name: string
  customer_phone?: string
  shipping_address: string
  items: OrderItem[]
  total_amount: number
  status: 'pending' | 'confirmed' | 'shipped' | 'delivered' | 'cancelled'
  tracking_number?: string
  carrier?: string
  memo?: string
  uploaded_at: string
  extra_data?: Record<string, unknown>  // 쇼핑몰별 추가 원본 데이터
}

/* ─── 주문 스토리지 ──────────────────────────────────────── */
export const ORDERS_KEY = 'pm_orders_v1'
export const ORDERS_DELETED_KEY = 'pm_orders_deleted_v1'

/* 주문 전체 목록은 IndexedDB가 기준이고, localStorage에는 들어가는 만큼만 둔다.
   화면은 ordersMemory를 읽어 저장 한도와 상관없이 방금 올린 주문을 바로 보여 준다. */
let ordersMemory: Order[] | null = null
let ordersReady = false
let hydratePromise: Promise<void> | null = null
let ordersChain: Promise<void> = Promise.resolve()
let deletedMemory: Set<string> | null = null

function readLocalOrders(): Order[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(ORDERS_KEY)
    return raw ? (JSON.parse(raw) as Order[]) : []
  } catch { return [] }
}

export function loadOrders(): Order[] {
  try {
    const list = ordersMemory ?? readLocalOrders()
    const next = readWithLegacyRename(ORDERS_KEY, list).filter(o => !deletedSet().has(o.id))
    if (ordersMemory && next !== list) ordersMemory = next
    return next
  } catch { return [] }
}

function readLocalDeleted(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(ORDERS_DELETED_KEY)
    const parsed = raw ? JSON.parse(raw) as unknown : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && !!id) : []
  } catch { return [] }
}

function deletedSet(): Set<string> {
  if (!deletedMemory) deletedMemory = new Set(readLocalDeleted())
  return deletedMemory
}

function orderStamp(o: Order): string {
  return String(o.uploaded_at || o.order_date || '')
}

function stableOrdersJson(list: Order[]): string {
  return JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)))
}

/** 여러 저장소의 주문을 id 기준으로 합친다. 삭제된 id는 다시 살리지 않는다. */
export function mergeOrderRecords(lists: Array<Order[] | null | undefined>, deleted = deletedSet()): Order[] {
  const byId = new Map<string, Order>()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const o of list) {
      if (!o?.id || deleted.has(o.id)) continue
      const prev = byId.get(o.id)
      if (!prev || orderStamp(o) >= orderStamp(prev)) byId.set(o.id, o)
    }
  }
  return [...byId.values()]
}

async function persistDeleted(ids: Set<string>) {
  deletedMemory = ids
  const list = [...ids].sort()
  try { localStorage.setItem(ORDERS_DELETED_KEY, JSON.stringify(list)) } catch { /* 삭제 목록은 IndexedDB에 둔다 */ }
  try { await idbSet(ORDERS_DELETED_KEY, list) } catch { /* ignore */ }
  scheduleLivePush(ORDERS_DELETED_KEY, JSON.stringify(list))
}

async function hydrateOrdersFromIdb(): Promise<void> {
  if (typeof window === 'undefined') return
  evacuateOrderRegRawSync()
  let fromIdb: Order[] | undefined
  let deletedIdb: string[] | undefined
  try { fromIdb = await idbGet<Order[]>(ORDERS_KEY) } catch { fromIdb = undefined }
  try { deletedIdb = await idbGet<string[]>(ORDERS_DELETED_KEY) } catch { deletedIdb = undefined }
  const deleted = deletedSet()
  for (const id of deletedIdb ?? []) if (id) deleted.add(id)
  deletedMemory = deleted
  const local = readLocalOrders()
  // 이미 메모리에 목록이 있어도 IndexedDB·localStorage와 합친다. 짧은 목록이 전체 주문을 덮지 않게 한다.
  ordersMemory = mergeOrderRecords([fromIdb, local, ordersMemory], deleted)
  ordersReady = true
  if ((fromIdb?.length ?? 0) !== ordersMemory.length) {
    try { await idbSet(ORDERS_KEY, ordersMemory) } catch { /* 로컬만으로도 동작 */ }
  }
  if ((deletedIdb?.length ?? 0) !== deleted.size) {
    try { await idbSet(ORDERS_DELETED_KEY, [...deleted]) } catch { /* ignore */ }
  }
  // 이 브라우저에 남아 있는 전체 목록을 서버에 다시 올려, 짧은 원격본이 공유 목록을 비우지 않게 한다.
  if (deleted.size > 0) scheduleLivePush(ORDERS_DELETED_KEY, JSON.stringify([...deleted].sort()))
  if (ordersMemory.length > 0) scheduleLivePush(ORDERS_KEY, JSON.stringify(ordersMemory))
}

/** 업로드·조회 전에 호출. IndexedDB에 있는 전체 주문을 메모리로 올린다. */
export function ensureOrdersHydrated(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  if (!hydratePromise) hydratePromise = hydrateOrdersFromIdb()
  return hydratePromise
}

if (typeof window !== 'undefined') {
  void ensureOrdersHydrated()
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === ORDERS_DELETED_KEY && e.newValue) {
      void (async () => {
        await ensureOrdersHydrated()
        try {
          const ids = JSON.parse(e.newValue as string) as unknown
          if (Array.isArray(ids)) {
            const deleted = deletedSet()
            for (const id of ids) if (typeof id === 'string' && id) deleted.add(id)
            ordersMemory = (ordersMemory ?? readLocalOrders()).filter(o => !deleted.has(o.id))
            ordersReady = true
            try { window.dispatchEvent(new CustomEvent('pm_orders_updated')) } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      })()
      return
    }
    if (e.key !== ORDERS_KEY) return
    void (async () => {
      await ensureOrdersHydrated()
      let incoming: Order[] = []
      if (e.newValue) {
        try { incoming = JSON.parse(e.newValue) as Order[] } catch { incoming = [] }
      }
      if (!Array.isArray(incoming)) incoming = []
      let fromIdb: Order[] | undefined
      try { fromIdb = await idbGet<Order[]>(ORDERS_KEY) } catch { fromIdb = undefined }
      // 다른 탭의 localStorage가 일부만 담고 있어도, 이미 가진 주문을 버리지 않는다.
      ordersMemory = mergeOrderRecords([fromIdb, ordersMemory, readLocalOrders(), incoming])
      ordersReady = true
      void idbSet(ORDERS_KEY, ordersMemory)
      try { window.dispatchEvent(new CustomEvent('pm_orders_updated')) } catch { /* ignore */ }
    })()
  })
  window.addEventListener('pm_live_applied', (e: Event) => {
    const key = (e as CustomEvent<{ key?: string }>).detail?.key
    if (key === 'pm_invoice_queue_v1') {
      const payload = (e as CustomEvent<{ payload?: string }>).detail?.payload
      let list: Order[] | null = null
      if (payload) {
        try { list = JSON.parse(payload) as Order[] } catch { list = null }
      }
      if (!list) {
        const local = readInvoiceLocal()
        if (local.length > 0) list = local
      }
      if (list) {
        invoiceMemory = list
        invoiceReady = true
        void idbSet('pm_invoice_queue_v1', list).catch(() => undefined)
        try { window.dispatchEvent(new CustomEvent('pm_invoice_queue_updated')) } catch { /* ignore */ }
      }
      return
    }
    if (key === ORDERS_DELETED_KEY) {
      void (async () => {
        await ensureOrdersHydrated()
        const payload = (e as CustomEvent<{ payload?: string }>).detail?.payload
        let ids: string[] = []
        try { ids = payload ? JSON.parse(payload) as string[] : readLocalDeleted() } catch { ids = readLocalDeleted() }
        const deleted = deletedSet()
        for (const id of ids) if (typeof id === 'string' && id) deleted.add(id)
        void persistDeleted(deleted)
        ordersMemory = mergeOrderRecords([ordersMemory, readLocalOrders()]).filter(o => !deleted.has(o.id))
        ordersReady = true
        void idbSet(ORDERS_KEY, ordersMemory)
        try { window.dispatchEvent(new CustomEvent('pm_orders_updated')) } catch { /* ignore */ }
      })()
      return
    }
    if (key !== ORDERS_KEY) return
    void (async () => {
      // IndexedDB 전체 목록을 읽기 전에 서버의 짧은 목록을 적용하면 주문관리가 비워진다.
      await ensureOrdersHydrated()
      const payload = (e as CustomEvent<{ payload?: string }>).detail?.payload
      let incoming: Order[] = []
      try { incoming = payload ? JSON.parse(payload) as Order[] : readLocalOrders() } catch { incoming = readLocalOrders() }
      if (!Array.isArray(incoming)) incoming = []
      let fromIdb: Order[] | undefined
      try { fromIdb = await idbGet<Order[]>(ORDERS_KEY) } catch { fromIdb = undefined }
      // 서버에서 온 짧은 목록으로 이 브라우저의 전체 주문을 덮지 않는다.
      ordersMemory = mergeOrderRecords([fromIdb, ordersMemory, readLocalOrders(), incoming])
      ordersReady = true
      void idbSet(ORDERS_KEY, ordersMemory)
      writeLocalOrders(ORDERS_KEY, ordersMemory)
      const mergedJson = JSON.stringify(ordersMemory)
      // 배열 순서만 다른 같은 목록을 다시 올리면 동기화가 반복된다.
      if (!payload || stableOrdersJson(ordersMemory) !== stableOrdersJson(incoming)) {
        scheduleLivePush(ORDERS_KEY, mergedJson)
      }
      try { window.dispatchEvent(new CustomEvent('pm_orders_updated')) } catch { /* ignore */ }
    })()
  })
}

function mergeOrders(prev: Order[], updates: Order[]): Order[] {
  const upd = new Map(updates.map(o => [o.id, o]))
  const next: Order[] = prev.map(o => upd.get(o.id) ?? o)
  for (const o of updates) {
    if (!prev.some(p => p.id === o.id)) next.push(o)
  }
  return next
}

/** 메모리 + IndexedDB + (가능하면) localStorage 에 같은 목록을 남긴다.
 *  localStorage가 가득 차도 IndexedDB에 전체 목록이 있으면 성공으로 본다. */
function enqueueOrders(mut: (prev: Order[]) => Order[]): Promise<boolean> {
  const job = ordersChain.then(async () => {
    await ensureOrdersHydrated()
    const prev = ordersMemory ?? []
    const deleted = deletedSet()
    const mutated = mut(prev).filter(o => o?.id && !deleted.has(o.id))
    const nextIds = new Set(mutated.map(o => o.id))
    // 삭제 표시가 없는 주문이 빠지면 이전 목록에서 되살린다. 짧은 저장이 주문관리를 비우지 않게 한다.
    const next = [...mutated]
    for (const o of prev) {
      if (!nextIds.has(o.id) && !deleted.has(o.id)) next.push(o)
    }
    ordersMemory = next
    ordersReady = true
    let idbOk = false
    try { await idbSet(ORDERS_KEY, next); idbOk = true } catch { idbOk = false }
    const local = writeLocalOrders(ORDERS_KEY, next)
    scheduleLivePush(ORDERS_KEY, stableOrdersJson(next))
    broadcastDashboardRefresh()
    try { window.dispatchEvent(new CustomEvent('pm_orders_updated')) } catch { /* ignore */ }
    if (!idbOk && local === 'fail' && typeof window !== 'undefined') {
      console.error('[orders] 주문 저장 실패 (IndexedDB·localStorage 모두 실패)')
    }
    return idbOk || local !== 'fail'
  })
  ordersChain = job.then(() => undefined, () => undefined)
  return job
}

/** 주문서 업로드처럼 목록을 반영할 때. 빠진 주문은 삭제 표시가 있을 때만 제거된다. */
export function commitOrderList(next: Order[]): Promise<boolean> {
  return enqueueOrders(prev => mergeOrderRecords([prev, next]))
}

/** 주문 저장소: id 기준 병합만. 삭제·큐 이동 등은 removeOrdersByIds. */
export function upsertOrders(updates: Order[]): Promise<boolean> {
  if (updates.length === 0) return Promise.resolve(true)
  if (ordersMemory) ordersMemory = mergeOrders(ordersMemory, updates)
  return enqueueOrders(prev => mergeOrders(prev, updates))
}

/** 삭제 확인, 송장 큐 이동, 당일 재업로드 교체 등: 지정 id만 제거 */
export function removeOrdersByIds(ids: string[]): Promise<boolean> {
  if (ids.length === 0) return Promise.resolve(true)
  const idSet = new Set(ids)
  const deleted = deletedSet()
  for (const id of ids) if (id) deleted.add(id)
  if (ordersMemory) ordersMemory = ordersMemory.filter(o => !idSet.has(o.id))
  return persistDeleted(deleted).then(() => enqueueOrders(prev => prev.filter(o => !idSet.has(o.id))))
}

/** 주문관리에 해당 id가 모두 저장됐는지 확인한다. */
export async function ordersIncludeIds(ids: string[]): Promise<boolean> {
  await ensureOrdersHydrated()
  const have = new Set(loadOrders().map(o => o.id))
  return ids.every(id => have.has(id))
}

/** localStorage에 일부만 있어도 서버에는 메모리의 전체 주문 목록을 올린다. */
export function ordersLivePayload(): string | null {
  if (!ordersMemory) return null
  return JSON.stringify(ordersMemory)
}

/** @deprecated 호환용: upsertOrders 와 동일 */
export function saveOrders(orders: Order[]) {
  upsertOrders(orders)
}

/* ─── 송장출력/등록 대기 큐 (주문관리 → 송장출력/등록 이동용) ── */
export const INVOICE_QUEUE_KEY = 'pm_invoice_queue_v1'

/** 하루 100건이 넘으면 localStorage(약 5MB)에 큐가 안 들어간다. 메모리가 즉시 기준이고 IndexedDB가 새로고침 이후 기준이다. */
let invoiceMemory: Order[] | null = null
let invoiceReady = false

function readInvoiceLocal(): Order[] {
  try {
    const raw = localStorage.getItem(INVOICE_QUEUE_KEY)
    const list = raw ? (JSON.parse(raw) as Order[]) : []
    return readWithLegacyRename(INVOICE_QUEUE_KEY, list)
  } catch { return [] }
}

export function loadInvoiceQueue(): Order[] {
  if (invoiceReady && invoiceMemory) return invoiceMemory
  const local = readInvoiceLocal()
  if (!invoiceReady) invoiceMemory = local
  return invoiceMemory ?? local
}

function persistInvoiceQueue(next: Order[]) {
  invoiceMemory = next
  invoiceReady = true
  const json = JSON.stringify(next)
  void idbSet(INVOICE_QUEUE_KEY, next).catch(() => undefined)
  try {
    localStorage.setItem(INVOICE_QUEUE_KEY, json)
  } catch {
    evacuateOrderRegRawSync()
    dropRegenerableCaches()
    if (writeLocalOrders(INVOICE_QUEUE_KEY, next) === 'fail') {
      try { localStorage.removeItem(INVOICE_QUEUE_KEY) } catch { /* 전체 목록은 IndexedDB에 있다 */ }
    }
  }
  scheduleLivePush(INVOICE_QUEUE_KEY, json)
  try { window.dispatchEvent(new CustomEvent('pm_invoice_queue_updated')) } catch { /* ignore */ }
  broadcastDashboardRefresh()
}

/** 새로고침 뒤 송장 대기 목록. 같은 화면에서 방금 넣은 목록이 있으면 그것을 유지한다. */
export function hydrateInvoiceQueue(): Promise<Order[]> {
  if (invoiceReady && invoiceMemory) return Promise.resolve(invoiceMemory)
  return idbGet<Order[]>(INVOICE_QUEUE_KEY).then(fromIdb => {
    if (invoiceReady && invoiceMemory) return invoiceMemory
    if (fromIdb?.length) {
      invoiceMemory = readWithLegacyRename(INVOICE_QUEUE_KEY, fromIdb)
      invoiceReady = true
      return invoiceMemory
    }
    invoiceReady = true
    invoiceMemory = readInvoiceLocal()
    return invoiceMemory
  }).catch(() => {
    invoiceReady = true
    invoiceMemory = invoiceMemory ?? readInvoiceLocal()
    return invoiceMemory
  })
}

/** 송장 큐: id 기준 병합만. 큐에서 빼기는 removeInvoiceQueueByIds. */
export function upsertInvoiceQueue(updates: Order[]) {
  if (updates.length === 0) return
  const prev = loadInvoiceQueue()
  const upd  = new Map(updates.map(o => [o.id, o]))
  const next: Order[] = prev.map(o => upd.get(o.id) ?? o)
  for (const o of updates) {
    if (!prev.some(p => p.id === o.id)) next.push(o)
  }
  persistInvoiceQueue(next)
}

export function removeInvoiceQueueByIds(ids: string[]) {
  if (ids.length === 0) return
  const idSet = new Set(ids)
  const prev = loadInvoiceQueue()
  persistInvoiceQueue(prev.filter(o => !idSet.has(o.id)))
}

/** @deprecated 호환용: upsertInvoiceQueue 와 동일 */
export function saveInvoiceQueue(orders: Order[]) {
  upsertInvoiceQueue(orders)
}

/* ─── 선택 주문 임시 스토리지 (주문관리 → 송장등록 이동용) ── */
export const SELECTED_INVOICE_KEY = 'pm_selected_for_invoice'

export function saveSelectedForInvoice(ids: string[]) {
  try { localStorage.setItem(SELECTED_INVOICE_KEY, JSON.stringify(ids)) } catch {}
}

export function loadSelectedForInvoice(): string[] {
  try {
    const raw = localStorage.getItem(SELECTED_INVOICE_KEY)
    return raw ? (JSON.parse(raw) as string[]) : []
  } catch { return [] }
}

export function clearSelectedForInvoice() {
  try { localStorage.removeItem(SELECTED_INVOICE_KEY) } catch {}
}

/* ─── 매핑 타입 ──────────────────────────────────────────── */
export interface ProductMapping {
  abbreviation: string       // 상품약어 (내 상품의 abbr 또는 수동 입력)
  loca: string               // LOCA 위치코드 (내 상품의 loca 또는 수동 입력)
  barcode?: string           // 옵션 바코드 (내 상품 옵션 선택 시 자동 입력)
  product_id?: string        // 연결된 내 상품 ID
  product_code?: string      // 연결된 내 상품 코드
  my_product_name?: string   // 연결된 내 상품명
  my_option_name?: string    // 연결된 내 상품 옵션명
}

export type MappingStore = Record<string, ProductMapping>  // key: product_name

export const MAPPING_KEY = 'pm_product_mapping_v1'

export function loadMappings(): MappingStore {
  try {
    const raw = localStorage.getItem(MAPPING_KEY)
    return raw ? (JSON.parse(raw) as MappingStore) : {}
  } catch { return {} }
}

function mappingBarcode(m: ProductMapping | undefined): string {
  return String(m?.barcode ?? '').trim()
}

/** 같은 키는 바코드가 있는 매핑을 남긴다. 약어만 있는 저장이 기존 바코드를 지우지 않게 한다. */
export function mergeMappingStores(base: MappingStore, incoming: MappingStore): MappingStore {
  const out: MappingStore = { ...base }
  for (const [key, next] of Object.entries(incoming ?? {})) {
    if (!next || typeof next !== 'object') continue
    const prev = out[key]
    if (!prev) {
      out[key] = next
      continue
    }
    const prevBc = mappingBarcode(prev)
    const nextBc = mappingBarcode(next)
    if (nextBc) {
      out[key] = { ...prev, ...next, barcode: nextBc }
    } else if (prevBc) {
      out[key] = {
        ...next,
        ...prev,
        abbreviation: next.abbreviation || prev.abbreviation,
        loca: next.loca || prev.loca,
        barcode: prevBc,
      }
    } else {
      out[key] = { ...prev, ...next }
    }
  }
  return out
}

export function saveMappings(m: MappingStore) {
  try {
    const merged = mergeMappingStores(loadMappings(), m)
    localStorage.setItem(MAPPING_KEY, JSON.stringify(merged))
  } catch {}
}

/** 매핑 키: 상품명 + 옵션 복합키 (없으면 상품명만) */
export function makeMappingKey(product_name: string, option?: string): string {
  return option ? `${product_name}|||${option}` : product_name
}

function normMapText(s: string): string {
  return s.toLowerCase().replace(/[\s\-_,./()（）【】\[\]]/g, '')
}

/** 쇼핑몰 말머리와 몰 접미를 빼고 상품관리 이름과 맞춘다. 예: [당일발송]상품명, 상품명_F */
export function canonicalMallProductName(name: string): string {
  return String(name ?? '')
    .trim()
    .replace(/^(\[[^\]]+\]\s*)+/g, '')
    .replace(/_F$/i, '')
    .trim()
}

type MappingIdxEntry = { npo: string; mapping: ProductMapping }
const mappingLookupIndex = new WeakMap<object, Map<string, MappingIdxEntry[]>>()

function mappingCandidates(mappings: MappingStore, nn: string): MappingIdxEntry[] {
  let idx = mappingLookupIndex.get(mappings)
  if (!idx) {
    idx = new Map()
    for (const [k, v] of Object.entries(mappings)) {
      if (!v?.barcode) continue
      const [pn, po] = splitMappingKey(k)
      const entry = { npo: normMapText(po), mapping: v }
      const keys = new Set([normMapText(pn), normMapText(canonicalMallProductName(pn))].filter(Boolean))
      for (const key of keys) {
        const arr = idx.get(key)
        if (arr) arr.push(entry)
        else idx.set(key, [entry])
      }
    }
    mappingLookupIndex.set(mappings, idx)
  }
  return idx.get(nn) ?? []
}

/** 매핑 조회. 상품명·옵션 표기가 조금 달라도 바코드가 있는 매핑을 찾는다. */
export function lookupMapping(mappings: MappingStore, product_name: string, option?: string): ProductMapping {
  const name = product_name ?? ''
  const opt = option ?? ''
  const exact = opt ? mappings[makeMappingKey(name, opt)] : undefined
  if (exact?.barcode) return exact
  if (!opt && mappings[name]?.barcode) return mappings[name]

  const nn = normMapText(name)
  const nc = normMapText(canonicalMallProductName(name))
  const no = normMapText(opt)
  let best: ProductMapping | undefined
  let bestScore = 0
  const seen = new Set<ProductMapping>()
  for (const key of [nn, nc]) {
    if (!key) continue
    for (const c of mappingCandidates(mappings, key)) {
      if (seen.has(c.mapping)) continue
      seen.add(c.mapping)
      const npo = c.npo
      let score = 1
      if (!no && !npo) score = 4
      else if (no && npo && npo === no) score = 5
      else if (no && npo && (no.includes(npo) || npo.includes(no))) score = 3
      else if (!no) score = 2
      else continue
      if (score > bestScore) { best = c.mapping; bestScore = score }
    }
  }
  if (best) return best
  if (exact) return exact
  if (mappings[name]) return mappings[name]
  const canon = canonicalMallProductName(name)
  if (canon && canon !== name && mappings[canon]) return mappings[canon]
  return { abbreviation: '', loca: '' }
}

function barcodeFromProductOption(
  product: AutoMatchProduct | undefined,
  option: string,
  myOptionName?: string,
): string {
  if (!product) return ''
  const opts = product.options ?? []
  if (myOptionName) {
    const named = opts.find(o => o.name === myOptionName && String(o.barcode ?? '').trim())
    if (named?.barcode) return String(named.barcode).trim()
  }
  const matched = autoMatchBarcode(product.name ?? product.abbr ?? '', option, [product])
  if (matched?.barcode) return matched.barcode.trim()
  const pool = opts.filter(o => String(o.barcode ?? '').trim())
  if (pool.length === 1) return String(pool[0].barcode).trim()
  return ''
}

function findProductForOrderItem(
  products: AutoMatchProduct[],
  item: { product_name?: string; option?: string },
  mapping: ProductMapping,
  abbrHint?: string,
): AutoMatchProduct | undefined {
  if (mapping.product_id) {
    const byId = products.find(p => p.id === mapping.product_id)
    if (byId) return byId
  }
  const names = [
    mapping.abbreviation,
    abbrHint,
    mapping.my_product_name,
    item.product_name,
    canonicalMallProductName(item.product_name ?? ''),
  ].map(s => String(s ?? '').trim()).filter(Boolean)
  for (const name of names) {
    const hit = autoMatchBarcode(name, item.option ?? '', products)
    if (!hit) continue
    const found = products.find(p =>
      (p.options ?? []).some(o => String(o.barcode ?? '').trim() === hit.barcode),
    )
    if (found) return found
  }
  return undefined
}

/** 출고내역·리스트 표시용: 매핑 바코드 → 상품관리 옵션 바코드 → item.sku */
export function resolveMappedBarcode(
  mappings: MappingStore,
  item: { product_name?: string; sku?: string; option?: string },
  products?: AutoMatchProduct[],
  abbrHint?: string,
): string {
  const m = lookupMapping(mappings, item.product_name ?? '', item.option)
  const fromMap = String(m.barcode ?? '').trim()
  if (fromMap) return fromMap
  const pool = products && products.length > 0 ? products : loadCachedProductsForMatch()
  if (pool.length > 0) {
    const product = findProductForOrderItem(pool, item, m, abbrHint)
    const fromProduct = barcodeFromProductOption(product, item.option ?? '', m.my_option_name)
    if (fromProduct) return fromProduct
    const names = [
      abbrHint,
      m.abbreviation,
      item.product_name,
      canonicalMallProductName(item.product_name ?? ''),
    ].map(s => String(s ?? '').trim()).filter(Boolean)
    for (const name of names) {
      const hit = autoMatchBarcode(name, item.option ?? '', pool)
      if (hit?.barcode) return hit.barcode.trim()
    }
  }
  return String(item.sku ?? '').trim()
}

/** 주문 품목의 매핑이 비어 있으면 상품관리 기준으로 바코드·상품 연결을 채운다. */
export function fillMappingFromProducts(
  mappings: MappingStore,
  productName: string,
  option: string,
  products: AutoMatchProduct[],
  abbrHint?: string,
): ProductMapping {
  const key = makeMappingKey(productName, option)
  const current = mappings[key] ?? lookupMapping(mappings, productName, option)
  const barcode = String(current.barcode ?? '').trim()
    || resolveMappedBarcode(mappings, { product_name: productName, option }, products, abbrHint)
  if (!barcode) {
    if (current.abbreviation || current.loca || current.product_id) return current
    return { abbreviation: abbrHint ?? '', loca: '' }
  }
  const product = products.find(p => (p.options ?? []).some(o => String(o.barcode ?? '').trim() === barcode))
  const opt = product?.options?.find(o => String(o.barcode ?? '').trim() === barcode)
  return {
    abbreviation: current.abbreviation || abbrHint || product?.abbr || '',
    loca: current.loca || '',
    barcode,
    product_id: current.product_id || product?.id,
    product_code: current.product_code || product?.code,
    my_product_name: current.my_product_name || product?.name,
    my_option_name: current.my_option_name || opt?.name,
  }
}

/** 매핑 키에서 [상품명, 옵션] 분리 */
export function splitMappingKey(key: string): [string, string] {
  const idx = key.indexOf('|||')
  if (idx === -1) return [key, '']
  return [key.slice(0, idx), key.slice(idx + 3)]
}

/* ─── 바코드 자동매칭 (주문서 등록·출고내역 공용) ──────────
 * 상품명/옵션 텍스트만으로 상품 캐시에서 바코드를 추정한다.
 * 여러 화면(주문서 등록, 출고내역 등)에서 동일 로직을 쓰도록 공용화하여
 * "한쪽에서는 매칭되는데 다른쪽은 안 되는" 불일치를 방지한다. */
export interface AutoMatchProduct {
  id: string
  name?: string
  abbr?: string
  code?: string
  options?: Array<{ barcode?: string; name?: string; korean_name?: string }>
}
export interface AutoMatchBarcodeResult {
  barcode: string
  matchedProductName: string
  matchedOptionName: string
}

function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/[\s\-_,./()（）【】\[\]]/g, '')
}

export function autoMatchBarcode(
  productName: string,
  option: string,
  products: AutoMatchProduct[],
): AutoMatchBarcodeResult | null {
  const normProd = normalizeForMatch(productName)
  const normOpt  = normalizeForMatch(option)
  const color    = extractColor(option)

  /* 1단계: 상품 후보 추출 (코드 → 이름/약어 정확일치 → 부분일치 순) */
  let candidates = products.filter(p =>
    (p.code && normalizeForMatch(p.code) === normProd) ||
    normalizeForMatch(p.name ?? '') === normProd ||
    normalizeForMatch(p.abbr ?? '') === normProd
  )
  if (candidates.length === 0) {
    candidates = products.filter(p => {
      const pn = normalizeForMatch(p.name ?? '')
      const pa = normalizeForMatch(p.abbr ?? '')
      const pc = normalizeForMatch(p.code ?? '')
      return (pn.length > 0 && (normProd.includes(pn) || pn.includes(normProd))) ||
             (pa.length > 0 && (normProd.includes(pa) || pa.includes(normProd))) ||
             (pc.length > 0 && (normProd.includes(pc) || pc.includes(normProd)))
    })
  }
  if (candidates.length === 0) return null

  /* 2단계: 옵션 후보 매칭 */
  for (const p of candidates) {
    const opts = (p.options ?? []).filter(o => o.barcode)

    if (opts.length === 1) {
      return {
        barcode: opts[0].barcode!,
        matchedProductName: p.name ?? p.abbr ?? '',
        matchedOptionName: opts[0].korean_name ?? opts[0].name ?? '',
      }
    }

    if (color) {
      const byColor = opts.find(o => {
        const oc = extractColor(o.korean_name ?? o.name ?? '')
        const on = normalizeForMatch(o.korean_name ?? o.name ?? '')
        return oc === color || on.includes(normalizeForMatch(color)) || normalizeForMatch(color).includes(on)
      })
      if (byColor) {
        return {
          barcode: byColor.barcode!,
          matchedProductName: p.name ?? p.abbr ?? '',
          matchedOptionName: byColor.korean_name ?? byColor.name ?? '',
        }
      }
    }

    if (!normOpt) continue
    const byText = opts.find(o => {
      const on = normalizeForMatch(o.korean_name ?? o.name ?? '')
      return on.length > 0 && (normOpt.includes(on) || on.includes(normOpt))
    })
    if (byText) {
      return {
        barcode: byText.barcode!,
        matchedProductName: p.name ?? p.abbr ?? '',
        matchedOptionName: byText.korean_name ?? byText.name ?? '',
      }
    }
  }

  return null
}

/** localStorage 상품 캐시(pm_products_cache_v1)에서 AutoMatchProduct[] 로드
 *  주의: 이 캐시는 화면에 따라 { ts, data } 래핑 형태 또는 배열이 그대로 저장되는 두 형태가
 *  혼재되어 있다(cs-management 등 일부 저장 경로가 배열 그대로 저장). 두 형태 모두 안전하게
 *  처리해야 "다른 탭에서 캐시를 건드린 뒤 이 조회만 조용히 빈 배열을 반환"하는 문제를 막을 수 있다. */
export function loadCachedProductsForMatch(): AutoMatchProduct[] {
  try {
    const raw = localStorage.getItem('pm_products_cache_v1')
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
    const data = parsed?.data
    return Array.isArray(data) ? data : []
  } catch { return [] }
}

/** 매핑 저장 시 barcode 도 함께 반영 (상품명+옵션 키, 기존 필드는 보존) */
export function upsertMappingBarcode(
  productName: string,
  option: string,
  barcode: string,
  abbreviation?: string,
) {
  if (!productName || !barcode) return
  const key = makeMappingKey(productName, option)
  const cur = loadMappings()
  const existing: ProductMapping = cur[key] ?? { abbreviation: '', loca: '' }
  cur[key] = { ...existing, barcode, ...(abbreviation ? { abbreviation } : {}) }
  saveMappings(cur)
}

/* ─── 피킹리스트 공용 조회 (주문관리·송장출력 탭 공용) ──────
 * LOCA 표기 규칙: trim → 대문자 → 끝 숫자 단독 자리수 제로패딩
 * 예) " 1j-2 " → "1J-02" (LOCA 탭과 동일 규칙 — 반드시 이 함수로 통일해서 사용) */
export function normalizeLoca(raw: string): string {
  return raw.trim().toUpperCase().replace(/-(\d)$/, '-0$1')
}

export interface PickProductOption {
  barcode?: string
  name?: string
  korean_name?: string
  size?: string
  loca?: string
}
export interface PickProduct {
  id: string
  abbr?: string
  loca?: string
  options?: PickProductOption[]
}

/**
 * 피킹리스트 출력용 상품정보 조회.
 * ⚠️ 예전에는 매핑(mapping.abbreviation / mapping.loca)만 사용해서, 사용자가
 * 매핑 창에서 직접 입력해두지 않은 이상 약어·LOCA가 항상 비어 있었음(상품관리·LOCA탭에서
 * 관리하는 실제 상품 데이터와 별개의 값이었기 때문).
 * → 항상 "실제 상품 데이터(바코드 매칭 → product_id 매칭)"를 최우선으로 사용하고,
 *   상품을 찾지 못했을 때만 매핑값으로 보조한다.
 */
export function resolvePickInfo(
  mappings: MappingStore,
  item: { product_name?: string; sku?: string; option?: string },
  products: PickProduct[],
): { abbreviation: string; loca: string; color: string; size: string } {
  const m = lookupMapping(mappings, item.product_name ?? '', item.option)
  const barcode = resolveMappedBarcode(mappings, item).trim().toLowerCase()

  let product: PickProduct | undefined
  let option: PickProductOption | undefined

  if (barcode) {
    for (const p of products) {
      const o = (p.options ?? []).find(o => (o.barcode ?? '').trim().toLowerCase() === barcode)
      if (o) { product = p; option = o; break }
    }
  }
  if (!product && m.product_id) {
    product = products.find(p => p.id === m.product_id)
    option = product?.options?.find(o =>
      !!m.my_option_name && (o.korean_name === m.my_option_name || o.name === m.my_option_name)
    )
  }

  const color = option?.korean_name || extractColor(item.option ?? '')
  const size  = option?.size || extractSize(item.option ?? '')
  const abbreviation = product?.abbr || m.abbreviation || item.product_name || ''
  const rawLoca = (option?.loca || product?.loca || m.loca || '').trim()
  const loca = rawLoca ? normalizeLoca(rawLoca) : ''

  return { abbreviation, loca, color, size }
}

/** 상품 캐시. { ts, data } 와 배열이 둘 다 저장되므로 다운로드 직전에도 둘 다 읽는다. */
export function loadPickProducts(live?: PickProduct[]): PickProduct[] {
  if (live && live.length > 0) return live
  try {
    const raw = localStorage.getItem('pm_products_cache_v1')
    if (!raw) return []
    const parsed = JSON.parse(raw) as { data?: PickProduct[] } | PickProduct[]
    if (Array.isArray(parsed)) return parsed
    return Array.isArray(parsed?.data) ? parsed.data : []
  } catch { return [] }
}

function cjPart(raw: string): string {
  const t = String(raw ?? '').trim()
  if (!t || /^(오늘출발|오늘\s*출발|\d+\s*개)$/.test(t)) return ''
  return t
}

function isCjSize(raw: string): boolean {
  const t = raw.trim()
  return /^(xs|s|m|l|xl|xxl|2xl|3xl|4xl|xxxl|free|프리)$/i.test(t) || /^\d{2,3}$/.test(t)
}

function cjSize(raw: string): string {
  const t = cjPart(raw)
  if (!t) return ''
  if (t === '프리' || /^free$/i.test(t)) return 'FREE'
  if (isCjSize(t)) return t.toUpperCase()
  return t
}

/**
 * CJ 송장출력 품목명. 바코드로 찾은 상품의 약어와 색상·사이즈만 쓴다.
 * 약어가 비어 있을 때만 주문 상품명으로 내려간다.
 * 예) 170_빼꼼 토트 에코백[그린,FREE]
 */
export function cjItemLabel(
  mappings: MappingStore,
  item: { product_name?: string; sku?: string; option?: string } | undefined,
  products: PickProduct[],
): string {
  if (!item) return ''
  const info = resolvePickInfo(mappings, item, products)
  let color = cjPart(info.color)
  let size = cjSize(info.size)
  const option = item.option ?? ''
  if (!color) color = cjPart(extractColor(option))
  if (!size) size = cjSize(extractSize(option))
  if (color && /[,/]/.test(color)) {
    const bits = color.split(/[,/]/).map(cjPart).filter(Boolean)
    const sizeBit = bits.find(isCjSize)
    const colorBit = bits.find(b => !isCjSize(b))
    color = colorBit ?? ''
    if (!size && sizeBit) size = cjSize(sizeBit)
  }
  if (color && size && color.toLowerCase() === size.toLowerCase()) color = ''
  const parts = [color, size].filter(Boolean)
  const abbr = info.abbreviation.trim()
  if (!abbr) return parts.length ? `[${parts.join(',')}]` : ''
  return parts.length ? `${abbr}[${parts.join(',')}]` : abbr
}

/** 피킹리스트 행 정렬: LOCA 오름차순(자연정렬), LOCA 미배정 항목은 맨 뒤로 */
export function comparePickLoca(a: string, b: string): number {
  if (!a && !b) return 0
  if (!a) return 1
  if (!b) return -1
  return a.localeCompare(b, 'ko', { numeric: true })
}

/**
 * CS 반품등록 시 송장번호 기준으로 출고내역(pm_shipped_orders)에서 해당 주문을 찾아
 * 그 제품의 판매가(unit_price)를 0원으로 변경한다.
 * → 출고내역 탭에 즉시 반영되고, 대시보드는 출고내역 데이터를 그대로 재계산하므로
 *   당일 판매 금액합계에도 자동으로 반영된다.
 * barcode 를 함께 넘기면 다품목 주문에서도 반품된 품목만 정확히 0원 처리한다.
 */
export function zeroSalePriceByTracking(
  trackingNumber: string,
  barcode?: string,
): { matchedOrders: number; zeroedItems: number; ambiguousOrders: number } {
  const tn = (trackingNumber || '').trim()
  if (!tn) return { matchedOrders: 0, zeroedItems: 0, ambiguousOrders: 0 }

  const bc = (barcode || '').trim().toLowerCase()
  const mappings = loadMappings()
  const all = loadShippedOrders()
  const matched = all.filter(o => (o.tracking_number || '').trim() === tn)
  if (matched.length === 0) return { matchedOrders: 0, zeroedItems: 0, ambiguousOrders: 0 }

  let zeroedItems = 0
  let ambiguousOrders = 0
  const toUpdate: ShippedOrder[] = []

  for (const o of matched) {
    let touched = false
    let items = o.items

    if (bc) {
      const hasBarcodeHit = items.some(it => resolveMappedBarcode(mappings, it).trim().toLowerCase() === bc)
      if (hasBarcodeHit) {
        items = items.map(it => {
          if (resolveMappedBarcode(mappings, it).trim().toLowerCase() !== bc) return it
          if ((Number(it.unit_price) || 0) === 0) return it
          touched = true
          zeroedItems += 1
          return { ...it, unit_price: 0 }
        })
      } else if (items.length === 1) {
        // 매핑된 바코드로 특정할 수 없지만 품목이 하나뿐이면 해당 품목으로 간주
        if ((Number(items[0].unit_price) || 0) !== 0) {
          items = [{ ...items[0], unit_price: 0 }]
          touched = true
          zeroedItems += 1
        }
      } else {
        ambiguousOrders += 1
      }
    } else if (items.length === 1) {
      if ((Number(items[0].unit_price) || 0) !== 0) {
        items = [{ ...items[0], unit_price: 0 }]
        touched = true
        zeroedItems += 1
      }
    } else {
      ambiguousOrders += 1
    }

    if (touched) toUpdate.push({ ...o, items })
  }

  if (toUpdate.length > 0) upsertShippedOrders(toUpdate)

  return { matchedOrders: matched.length, zeroedItems, ambiguousOrders }
}

/* ─── 마켓플러스 채널 매핑 ─────────────────────────────── */
/** 자사몰(카페24 기반) 경로는 모두 '위드라온' 쇼핑몰명으로 통일 */
export const WITHLAON_CHANNEL = '위드라온'
export const MP_CHANNEL_MAP: Record<string, string> = {
  '네이버 페이': WITHLAON_CHANNEL,
  '네이버페이':  WITHLAON_CHANNEL,
  '카페24':      WITHLAON_CHANNEL,
  '모바일웹':    WITHLAON_CHANNEL,
  '모바일 웹':   WITHLAON_CHANNEL,
}

/** 마켓플러스 주문경로(매출경로) → 시스템 channel. 공백·대소문자 차이가 있어도 매핑되도록 정규화 비교 */
export function mpToChannel(매출경로: string): string {
  const raw = String(매출경로 ?? '').trim()
  if (!raw) return raw
  const compact = raw.replace(/\s+/g, '').toLowerCase()
  for (const [mp, ch] of Object.entries(MP_CHANNEL_MAP)) {
    if (mp.replace(/\s+/g, '').toLowerCase() === compact) return ch
  }
  return raw
}

/** 과거 데이터의 자사몰 채널명(카페24·모바일웹·네이버페이) → '위드라온' 으로 통일할 대상인지 */
export function isLegacyWithlaonChannel(channel: string): boolean {
  const c = String(channel ?? '').replace(/\s+/g, '').toLowerCase()
  return c === '카페24' || c === '모바일웹' || c === '네이버페이'
}

/** 출고내역 쇼핑몰명 보정: 2026-11-02 출고/주문 건 중 카페24·모바일웹(·네이버페이) → 위드라온.
 *  hydrate 시마다 수행되지만 멱등(이미 바뀐 건은 대상이 아님)이라 비용·부작용이 없다. */
export const WITHLAON_RENAME_DATE = '2026-11-02'
function ymdLocal(s: unknown): string {
  const str = String(s ?? '').trim()
  if (!str) return ''
  const d = new Date(str)
  if (isNaN(d.getTime())) return str.slice(0, 10)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** 주문/송장큐/출고 공용: 11/2 건의 카페24·모바일웹·네이버페이 채널명을 위드라온으로 */
export function renameLegacyWithlaonChannels<T extends { channel: string; order_date?: string; shipped_at?: string; extra_data?: Record<string, unknown> }>(
  list: T[],
): { next: T[]; changed: T[] } {
  const changed: T[] = []
  const next = list.map(o => {
    if (!isLegacyWithlaonChannel(o.channel)) return o
    const orderDay = String(o.order_date ?? '').slice(0, 10)
    const shipDay  = ymdLocal(o.shipped_at)
    if (orderDay !== WITHLAON_RENAME_DATE && shipDay !== WITHLAON_RENAME_DATE) return o
    const n = { ...o, channel: WITHLAON_CHANNEL }
    changed.push(n)
    return n
  })
  return { next, changed }
}
export function renameLegacyWithlaonShippedChannels(list: ShippedOrder[]): { next: ShippedOrder[]; changed: ShippedOrder[] } {
  return renameLegacyWithlaonChannels(list)
}

/* 읽기 시점 보정: 어떤 화면(출고내역·주문관리·대시보드)에서 읽든 즉시 위드라온으로 보이게 하고,
 * 바뀐 것이 있으면 localStorage에 1회 반영(멱등 → 이후 읽기에서는 변경 0건). */
let withlaonShippedServerSynced = false
function readWithLegacyRename<T extends { channel: string; order_date?: string; shipped_at?: string }>(
  key: string,
  list: T[],
  onChanged?: (changed: T[]) => void,
): T[] {
  const { next, changed } = renameLegacyWithlaonChannels(list)
  if (changed.length > 0) {
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* 용량 초과 등은 무시(표시는 보정된 값 사용) */ }
    onChanged?.(changed)
  }
  return next
}

/** 시스템 channel → 마켓플러스 매출경로 */
export function channelToMp(channel: string): string {
  for (const [mp, ch] of Object.entries(MP_CHANNEL_MAP)) {
    if (ch === channel) return mp
  }
  return channel
}

/* ─── Excel 다운로드 헬퍼 ────────────────────────────────── */
export function downloadExcel(rows: Record<string, unknown>[], filename: string) {
  if (typeof window === 'undefined') return
  // 동적 import로 사용 (호출 측에서 import * as XLSX 사용)
  import('xlsx').then(XLSX => {
    const ws  = XLSX.utils.json_to_sheet(rows)
    const wb  = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '송장')
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
    const blob = new Blob([out], { type: 'application/octet-stream' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href = url; a.download = filename; a.click()
    URL.revokeObjectURL(url)
  })
}

/* ─── 사이즈 추출 (옵션명에서 사이즈 추출) ──────────────── */
export function extractSize(option: string): string {
  if (!option) return ''
  // "사이즈:XL", "사이즈=XL", "SIZE:XL" 등 명시적 키워드
  const keywordMatch = option.match(/사이즈\s*[=:]\s*([^\s,/\]]+)/i)
    ?? option.match(/size\s*[=:]\s*([^\s,/\]]+)/i)
  if (keywordMatch) return keywordMatch[1].trim()

  // 슬래시 구분 옵션 "블랙/XL" → 색상이 아닌 쪽 추출
  if (option.includes('/')) {
    const parts = option.split('/').map(s => s.trim())
    for (const part of parts) {
      if (/^(XS|S|M|L|XL|XXL|2XL|3XL|4XL|XXXL|FREE|프리|Free|free)$/i.test(part)) return part
      if (/^\d{2,3}$/.test(part)) return part  // 95, 100, 105, 110 등
    }
  }

  // 단독 사이즈 문자열 검색
  const sizeMatch = option.match(/\b(XS|XL|XXL|2XL|3XL|4XL|XXXL|FREE|프리)\b/i)
    ?? option.match(/(?<![a-zA-Z가-힣])(S|M|L)(?![a-zA-Z가-힣])/)
    ?? option.match(/\b(9[05]|10[05]|11[05])\b/)
  if (sizeMatch) return sizeMatch[1]

  return ''
}

/* ─── 색상 추출 (옵션명에서 한글 색상 추출) ─────────────── */
export function extractColor(option: string): string {
  if (!option) return ''
  const colorMap: [string, string][] = [
    ['블랙', '블랙'], ['검정', '블랙'], ['검은', '블랙'],
    ['화이트', '화이트'], ['흰색', '화이트'], ['흰', '화이트'],
    ['레드', '레드'], ['빨강', '레드'], ['빨간', '레드'], ['적색', '레드'],
    ['블루', '블루'], ['파랑', '블루'], ['파란', '블루'], ['청색', '블루'],
    ['그린', '그린'], ['초록', '그린'], ['녹색', '그린'],
    ['옐로우', '옐로우'], ['노랑', '옐로우'], ['노란', '옐로우'], ['황색', '옐로우'],
    ['핑크', '핑크'], ['분홍', '핑크'],
    ['퍼플', '퍼플'], ['보라', '퍼플'],
    ['오렌지', '오렌지'], ['주황', '오렌지'],
    ['그레이', '그레이'], ['회색', '그레이'], ['그레이색', '그레이'],
    ['네이비', '네이비'], ['남색', '네이비'],
    ['베이지', '베이지'],
    ['아이보리', '아이보리'],
    ['브라운', '브라운'], ['갈색', '브라운'],
    ['카키', '카키'],
    ['민트', '민트'],
    ['라벤더', '라벤더'],
    ['골드', '골드'], ['금색', '골드'],
    ['실버', '실버'], ['은색', '실버'],
    ['샴페인', '샴페인'],
  ]
  for (const [keyword, color] of colorMap) {
    if (option.includes(keyword)) return color
  }
  return ''
}

/* ─── 상태 맵 ────────────────────────────────────────────── */
export const STATUS_MAP = {
  pending:   { label: '결제완료', color: '#2563eb', bg: '#eff6ff' },
  confirmed: { label: '처리중',   color: '#d97706', bg: '#fffbeb' },
  shipped:   { label: '배송중',   color: '#7c3aed', bg: '#f5f3ff' },
  delivered: { label: '배송완료', color: '#059669', bg: '#ecfdf5' },
  cancelled: { label: '취소',     color: '#dc2626', bg: '#fef2f2' },
} as const

/* ─── 날짜 유틸 ─────────────────────────────────────────── */
export function toOrderDate(val: unknown, fallback: string): string {
  if (!val) return fallback
  if (typeof val === 'number') {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000))
    return d.toISOString().slice(0, 10)
  }
  try {
    const d = new Date(String(val))
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10)
  } catch {}
  return fallback
}
