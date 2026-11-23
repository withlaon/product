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
    const items = await readMap()
    const updated_at = new Date().toISOString()
    items[key] = { payload: body.payload, updated_at }
    await writeMap(items)
    return NextResponse.json({ ok: true, key, updated_at })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
