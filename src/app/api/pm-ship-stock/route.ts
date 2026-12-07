/**
 * POST /api/pm-ship-stock
 * 출고확정 재고 차감. 클라이언트가 계산한 절대 재고를 덮어쓰지 않고,
 * DB에 있는 현재고에서 출고 수량(delta, 차감은 음수)만큼만 뺀다.
 */
import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 55

const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim()
const SERVICE_KEY  = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim()
const TABLE = 'pm_products'

const BASE_HEADERS = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json',
}

interface ShipLine {
  productId: string
  barcode: string
  delta: number
}

interface PmOption {
  barcode?: string
  current_stock?: number
  received?: number
  sold?: number
  [key: string]: unknown
}

function readStock(opt: PmOption): number {
  const current = Number(opt.current_stock)
  if (Number.isFinite(current)) return current
  const received = Number(opt.received)
  const sold = Number(opt.sold)
  return Math.max(0, (Number.isFinite(received) ? received : 0) - (Number.isFinite(sold) ? sold : 0))
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json() as { lines?: ShipLine[] }
    const lines = Array.isArray(body.lines) ? body.lines : []
    const grouped = new Map<string, Map<string, number>>()
    for (const line of lines) {
      const productId = String(line?.productId ?? '').trim()
      const barcode = String(line?.barcode ?? '').trim()
      const delta = Number(line?.delta)
      if (!productId || !barcode || !Number.isFinite(delta) || delta === 0) continue
      const byBc = grouped.get(productId) ?? new Map<string, number>()
      byBc.set(barcode, (byBc.get(barcode) ?? 0) + delta)
      grouped.set(productId, byBc)
    }
    if (grouped.size === 0) {
      return NextResponse.json({ ok: true, applied: [], errors: [] })
    }

    const ids = [...grouped.keys()]
    const listRes = await fetch(
      `${SUPABASE_URL}/rest/v1/${TABLE}?select=id,options&id=in.(${ids.map(id => encodeURIComponent(id)).join(',')})`,
      { headers: BASE_HEADERS, signal: AbortSignal.timeout(50000), cache: 'no-store' },
    )
    if (!listRes.ok) {
      const txt = await listRes.text().catch(() => '')
      return NextResponse.json({ ok: false, applied: [], errors: [`상품 조회 ${listRes.status}: ${txt.slice(0, 120)}`] }, { status: 502 })
    }
    const rows = await listRes.json() as { id: string; options?: PmOption[] }[]
    const byId = new Map((Array.isArray(rows) ? rows : []).map(r => [r.id, r]))

    const applied: { productId: string; barcode: string; newStock: number }[] = []
    const errors: string[] = []

    for (const [productId, byBc] of grouped) {
      const row = byId.get(productId)
      const opts = Array.isArray(row?.options) ? row.options.map(o => ({ ...o })) : null
      if (!opts) {
        for (const bc of byBc.keys()) errors.push(`${bc}: 상품 없음`)
        continue
      }
      const indexByBarcode = new Map<string, number>()
      opts.forEach((opt, i) => {
        const bc = String(opt.barcode ?? '').trim()
        if (bc && !indexByBarcode.has(bc)) indexByBarcode.set(bc, i)
      })
      let changed = false
      for (const [barcode, delta] of byBc) {
        let idx = indexByBarcode.get(barcode)
        if (idx === undefined) {
          const lower = barcode.toLowerCase()
          for (const [key, i] of indexByBarcode) {
            if (key.toLowerCase() === lower) { idx = i; break }
          }
        }
        if (idx === undefined) {
          errors.push(`${barcode}: 바코드 없음`)
          continue
        }
        const next = Math.max(0, readStock(opts[idx]) + delta)
        opts[idx] = { ...opts[idx], current_stock: next }
        applied.push({ productId, barcode, newStock: next })
        changed = true
      }
      if (!changed) continue
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/${TABLE}?id=eq.${encodeURIComponent(productId)}`,
        {
          method: 'PATCH',
          headers: { ...BASE_HEADERS, Prefer: 'return=minimal' },
          body: JSON.stringify({ options: opts }),
          signal: AbortSignal.timeout(30000),
        },
      )
      if (!patchRes.ok) {
        const txt = await patchRes.text().catch(() => '')
        errors.push(`${productId}: 저장 ${patchRes.status} ${txt.slice(0, 80)}`)
        for (let i = applied.length - 1; i >= 0; i--) {
          if (applied[i].productId === productId) applied.splice(i, 1)
        }
      }
    }

    return NextResponse.json({ ok: errors.length === 0, applied, errors })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ ok: false, applied: [], errors: [msg] }, { status: 500 })
  }
}
