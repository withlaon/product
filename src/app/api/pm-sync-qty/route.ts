/**
 * POST /api/pm-sync-qty
 * 발주확정/입고확정 시 pm_products.options의 ordered/received/current_stock 수량을 서버사이드에서 직접 업데이트
 * SERVICE_ROLE_KEY 사용 → RLS 완전 우회
 */
import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 55

const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim()
const SERVICE_KEY  = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim()
const TABLE = 'pm_products'

const BASE_HEADERS = {
  apikey:        SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json',
}

interface SyncRow {
  prodId:        string
  optName:       string
  barcode?:      string
  orderedDelta:  number
  receivedDelta: number
}

interface PmOption {
  name?: string
  barcode?: string
  korean_name?: string
  ordered?: number
  received?: number
  current_stock?: number
  sold?: number
  [key: string]: unknown
}

const normKey = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ').toUpperCase()

/** 바코드가 이 상품의 옵션 하나와 맞으면 그 옵션. 아니면 옵션명·한글명이 하나일 때만 그 옵션. */
function resolveOptionIndex(opts: PmOption[], row: SyncRow): number {
  const rb = normKey(row.barcode)
  if (rb) {
    const hits: number[] = []
    opts.forEach((opt, i) => { if (normKey(opt.barcode) === rb) hits.push(i) })
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) return -1
  }
  const on = normKey(row.optName)
  if (!on) return -1
  const hits: number[] = []
  opts.forEach((opt, i) => {
    if (normKey(opt.name) === on || normKey(opt.korean_name) === on) hits.push(i)
  })
  return hits.length === 1 ? hits[0] : -1
}

export async function POST(req: NextRequest) {
  try {
    const { updates }: { updates: SyncRow[] } = await req.json()
    if (!Array.isArray(updates) || updates.length === 0) {
      return NextResponse.json({ error: 'updates 배열이 비어있습니다' }, { status: 400 })
    }

    // prodId가 없는 행은 조용히 버리지 않는다. 버리면 입고확정만 되고 미입고가 남는다.
    if (updates.some(r => !r?.prodId)) {
      return NextResponse.json({ error: '상품이 지정되지 않은 수량 변경이 있습니다' }, { status: 400 })
    }

    // prodId 별로 그룹핑
    const grouped: Record<string, SyncRow[]> = {}
    for (const r of updates) {
      if (!grouped[r.prodId]) grouped[r.prodId] = []
      grouped[r.prodId].push(r)
    }

    const results: { prodId: string; ok: boolean; error?: string }[] = []

    for (const [prodId, rows] of Object.entries(grouped)) {
      try {
        // ① Supabase에서 최신 status + options 조회
        const getRes = await fetch(
          `${SUPABASE_URL}/rest/v1/${TABLE}?select=id,status,options&id=eq.${encodeURIComponent(prodId)}`,
          {
            headers: {
              ...BASE_HEADERS,
              Accept: 'application/vnd.pgrst.object+json',
            },
            signal: AbortSignal.timeout(30000),
          }
        )

        if (!getRes.ok) {
          const txt = await getRes.text().catch(() => '')
          results.push({ prodId, ok: false, error: `options 조회 실패 HTTP ${getRes.status}: ${txt}` })
          continue
        }

        const product = await getRes.json() as { id: string; status?: string; options: PmOption[] }
        const baseOpts: PmOption[] = Array.isArray(product?.options) ? product.options : []

        if (baseOpts.length === 0) {
          results.push({ prodId, ok: false, error: 'options 배열이 비어있음' })
          continue
        }

        // ② 수량 업데이트. 같은 옵션에 여러 행이 오면 합산하고, 한 행이라도 옵션을 못 찾으면 이 상품은 저장하지 않는다.
        const orderedAdd = baseOpts.map(() => 0)
        const receivedAdd = baseOpts.map(() => 0)
        const missed: string[] = []
        for (const row of rows) {
          const idx = resolveOptionIndex(baseOpts, row)
          if (idx < 0) {
            missed.push(`${row.optName || '-'} / ${String(row.barcode ?? '').trim() || '-'}`)
            continue
          }
          orderedAdd[idx] += Number(row.orderedDelta) || 0
          receivedAdd[idx] += Number(row.receivedDelta) || 0
        }
        if (missed.length > 0) {
          results.push({ prodId, ok: false, error: `옵션을 찾지 못함: ${missed.join(', ')}` })
          continue
        }

        const updatedOpts = baseOpts.map((opt: PmOption, idx: number) => {
          const orderedDelta = orderedAdd[idx]
          const receivedDelta = receivedAdd[idx]
          if (orderedDelta === 0 && receivedDelta === 0) return opt

          const newOrdered  = Math.max(0, (opt.ordered  || 0) + orderedDelta)
          const newReceived = Math.max(0, (opt.received || 0) + receivedDelta)
          const prevStock   = opt.current_stock !== undefined
            ? opt.current_stock
            : Math.max(0, (opt.received || 0) - (opt.sold || 0))
          const newStock    = Math.max(0, prevStock + receivedDelta)

          return { ...opt, ordered: newOrdered, received: newReceived, current_stock: newStock }
        })

        // ③ 품절 상태이고 입고 후 전체 재고 합산 > 0 이면 자동으로 판매중 복구
        const totalStock = updatedOpts.reduce((sum, opt) => {
          const st = opt.current_stock !== undefined
            ? (opt.current_stock as number)
            : Math.max(0, ((opt.received as number) || 0) - ((opt.sold as number) || 0))
          return sum + st
        }, 0)
        const patchPayload: Record<string, unknown> = { options: updatedOpts }
        if (product.status === 'soldout' && totalStock > 0) {
          patchPayload.status = 'active'
        }

        // ④ Supabase에 PATCH (SERVICE_ROLE_KEY → RLS 우회)
        const patchRes = await fetch(
          `${SUPABASE_URL}/rest/v1/${TABLE}?id=eq.${encodeURIComponent(prodId)}`,
          {
            method: 'PATCH',
            headers: { ...BASE_HEADERS, Prefer: 'return=minimal' },
            body: JSON.stringify(patchPayload),
            signal: AbortSignal.timeout(30000),
          }
        )

        if (!patchRes.ok) {
          const txt = await patchRes.text().catch(() => '')
          results.push({ prodId, ok: false, error: `PATCH 실패 HTTP ${patchRes.status}: ${txt}` })
        } else {
          results.push({ prodId, ok: true })
        }
      } catch (e) {
        results.push({ prodId, ok: false, error: String(e) })
      }
    }

    const failed = results.filter(r => !r.ok)
    if (failed.length > 0) {
      return NextResponse.json(
        { ok: false, results, error: failed.map(f => `${f.prodId}: ${f.error}`).join(' | ') },
        { status: 207 }
      )
    }

    return NextResponse.json({ ok: true, results })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
