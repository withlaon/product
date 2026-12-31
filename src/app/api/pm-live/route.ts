import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim()
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim()
const TABLE = 'pm_purchases'
const LIVE_ID = '00000000-0000-4000-8000-000000000001'

const HEADERS: Record<string, string> = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json',
  Prefer: 'return=representation',
}

type LiveDoc = { payload: string; updated_at: string }
type LiveMap = Record<string, LiveDoc>
type OrderLike = { id?: unknown }

const ORDERS_KEY = 'pm_orders_v1'
const ORDERS_DELETED_KEY = 'pm_orders_deleted_v1'
const MAPPING_KEY = 'pm_product_mapping_v1'

type MappingLike = {
  barcode?: unknown
  abbreviation?: unknown
  loca?: unknown
  product_id?: unknown
}

function parseMappingStore(payload: string | undefined): Record<string, MappingLike> {
  const parsed = parseJson(payload)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Record<string, MappingLike>
}

function mappingBarcode(m: MappingLike | undefined): string {
  return String(m?.barcode ?? '').trim()
}

/** 매핑은 키별로 합치고, 바코드가 있는 항목을 남긴다. 짧은 저장이 전체 매핑을 지우지 않게 한다. */
function mergeMappingPayload(existing: string | undefined, incoming: string): string {
  const base = parseMappingStore(existing)
  const next = parseMappingStore(incoming)
  const out: Record<string, MappingLike> = { ...base }
  for (const [key, value] of Object.entries(next)) {
    if (!value || typeof value !== 'object') continue
    const prev = out[key]
    if (!prev) {
      out[key] = value
      continue
    }
    const prevBc = mappingBarcode(prev)
    const nextBc = mappingBarcode(value)
    if (nextBc) out[key] = { ...prev, ...value, barcode: nextBc }
    else if (prevBc) {
      out[key] = {
        ...value,
        ...prev,
        abbreviation: value.abbreviation || prev.abbreviation,
        loca: value.loca || prev.loca,
        barcode: prevBc,
      }
    } else {
      out[key] = { ...prev, ...value }
    }
  }
  return JSON.stringify(out)
}

function parseJson(payload: string | undefined): unknown {
  if (!payload) return null
  try { return JSON.parse(payload) } catch { return null }
}

function parseOrderList(payload: string | undefined): OrderLike[] {
  const parsed = parseJson(payload)
  if (!Array.isArray(parsed)) return []
  return parsed.filter((o): o is OrderLike => !!o && typeof o === 'object' && typeof (o as OrderLike).id === 'string' && !!(o as OrderLike).id)
}

function parseDeletedIds(payload: string | undefined): string[] {
  const parsed = parseJson(payload)
  if (!Array.isArray(parsed)) return []
  return parsed.filter((id): id is string => typeof id === 'string' && !!id)
}

function mergeOrdersPayload(existing: string | undefined, incoming: string, deletedIds: Set<string>): string {
  const byId = new Map<string, OrderLike>()
  for (const o of parseOrderList(existing)) {
    const id = String(o.id)
    if (!deletedIds.has(id)) byId.set(id, o)
  }
  for (const o of parseOrderList(incoming)) {
    const id = String(o.id)
    if (!deletedIds.has(id)) byId.set(id, o)
  }
  return JSON.stringify([...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id))))
}

function mergeDeletedPayload(existing: string | undefined, incoming: string): string {
  const ids = new Set<string>([...parseDeletedIds(existing), ...parseDeletedIds(incoming)])
  return JSON.stringify([...ids].sort())
}

function dropDeletedOrders(payload: string | undefined, deletedIds: Set<string>): string {
  return JSON.stringify(
    parseOrderList(payload)
      .filter(o => !deletedIds.has(String(o.id)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
  )
}

async function sb(path: string, init: RequestInit = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { ...HEADERS, ...(init.headers as Record<string, string> ?? {}) },
    signal: AbortSignal.timeout(25000),
  })
}

async function readMap(): Promise<LiveMap> {
  const res = await sb(`${TABLE}?id=eq.${LIVE_ID}&select=items`, {
    headers: { Accept: 'application/vnd.pgrst.object+json' },
  })
  if (res.status === 406 || res.status === 404) return {}
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    if (txt.includes('PGRST116')) return {}
    throw new Error(txt || `HTTP ${res.status}`)
  }
  const row = await res.json() as { items?: LiveMap }
  const items = row?.items
  if (!items || typeof items !== 'object' || Array.isArray(items)) return {}
  return items
}

async function writeMap(items: LiveMap) {
  const body = {
    id: LIVE_ID,
    order_date: '1970-01-01',
    supplier: '__pm_live__',
    status: 'live',
    items,
  }
  const res = await sb(`${TABLE}?on_conflict=id`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(txt || `HTTP ${res.status}`)
  }
}

/** 다른 컴퓨터와 공유하는 문서 전체 */
export async function GET() {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return NextResponse.json({ docs: {} })
    }
    const docs = await readMap()
    return NextResponse.json({ docs }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

/** 키 하나 저장. 같은 키는 마지막 저장이 남는다. */
export async function PUT(req: NextRequest) {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 })
    }
    const body = await req.json() as { key?: string; payload?: string }
    const key = String(body.key ?? '').trim()
    if (!key || typeof body.payload !== 'string') {
      return NextResponse.json({ error: 'key and payload required' }, { status: 400 })
    }
    const updated_at = new Date().toISOString()
    let storedPayload = body.payload
    // 저장 직전에 다시 읽어, 다른 키의 최신 매핑·주문을 이전 스냅샷으로 되돌리지 않는다.
    for (let attempt = 0; attempt < 6; attempt++) {
      const items = await readMap()
      if (key === ORDERS_DELETED_KEY) {
        const mergedDeleted = mergeDeletedPayload(items[ORDERS_DELETED_KEY]?.payload, body.payload)
        items[ORDERS_DELETED_KEY] = { payload: mergedDeleted, updated_at }
        const deletedIds = new Set(parseDeletedIds(mergedDeleted))
        if (items[ORDERS_KEY]?.payload) {
          items[ORDERS_KEY] = {
            payload: dropDeletedOrders(items[ORDERS_KEY].payload, deletedIds),
            updated_at,
          }
        }
        storedPayload = mergedDeleted
      } else if (key === ORDERS_KEY) {
        const deletedIds = new Set(parseDeletedIds(items[ORDERS_DELETED_KEY]?.payload))
        storedPayload = mergeOrdersPayload(items[ORDERS_KEY]?.payload, body.payload, deletedIds)
        items[ORDERS_KEY] = { payload: storedPayload, updated_at }
      } else if (key === MAPPING_KEY) {
        storedPayload = mergeMappingPayload(items[MAPPING_KEY]?.payload, body.payload)
        items[MAPPING_KEY] = { payload: storedPayload, updated_at }
      } else {
        items[key] = { payload: body.payload, updated_at }
        storedPayload = body.payload
      }
      await writeMap(items)
      const check = await readMap()
      if (check[key]?.updated_at === updated_at && check[key]?.payload === storedPayload) {
        return NextResponse.json({ ok: true, key, updated_at, payload: storedPayload })
      }
    }
    return NextResponse.json({ error: 'live_write_conflict' }, { status: 409 })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
