import { dropRegenerableCaches, evacuateOrderRegRawSync, idbSet } from './local-quota'
import {
  CS_KEY,
  CS_TOMBSTONE_KEY,
  csListSignature,
  mergeCsPayload,
  mergeTombstonePayload,
  parseCsList,
  parseTombstones,
  tombstoneSignature,
} from './cs-store'

/** 브라우저에만 있던 주문·출고·매핑 등을 Supabase에 올리고, 다른 컴퓨터 변경을 받아 온다. */

export const LIVE_KEYS = [
  'pm_orders_v1',
  'pm_orders_deleted_v1',
  'pm_shipped_orders_v1',
  'pm_invoice_queue_v1',
  'pm_product_mapping_v1',
  'pm_channel_mappings_v2',
  'pm_cs_tombstones_v1',
  'pm_cs_v1',
  'pm_mall_channels_v5',
] as const

const WATCH = new Set<string>(LIVE_KEYS)
const appliedAt: Record<string, string> = {}
let applying = false
let timer: ReturnType<typeof setTimeout> | null = null
const pending = new Map<string, string>()
let installed = false

export function scheduleLivePush(key: string, payload: string) {
  if (typeof window === 'undefined' || applying || !WATCH.has(key)) return
  pending.set(key, payload)
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => { void flush() }, 500)
}

async function flush() {
  const batch = [...pending.entries()]
  pending.clear()
  for (const [key, payload] of batch) {
    try {
      const res = await fetch('/api/pm-live', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, payload }),
      })
      if (!res.ok) continue
      const json = await res.json() as { updated_at?: string; payload?: string }
      if (json.updated_at) appliedAt[key] = json.updated_at
      // 서버가 주문 목록을 합친 뒤, 이 브라우저에 없던 주문도 바로 반영한다.
      if (typeof json.payload === 'string' && json.payload !== payload) {
        applyRemote(key, json.payload, json.updated_at ?? new Date().toISOString())
      }
    } catch { /* 네트워크가 잠깐 끊겨도 로컬 저장은 유지 */ }
  }
}

function readLocal(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

function writeLocal(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch { /* 용량 초과 */ }
  evacuateOrderRegRawSync()
  dropRegenerableCaches()
  try {
    localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/** CS 접수는 원격 목록으로 통째로 바꾸지 않고, 아직 삭제하지 않은 접수를 유지한 뒤 저장한다. */
function mergeIncoming(key: string, payload: string): { stored: string; republish: boolean } {
  if (key === CS_TOMBSTONE_KEY) {
    const stored = mergeTombstonePayload(readLocal(key), payload)
    return { stored, republish: tombstoneSignature(stored) !== tombstoneSignature(payload) }
  }
  if (key === CS_KEY) {
    const stored = mergeCsPayload(readLocal(key), payload, readLocal(CS_TOMBSTONE_KEY))
    const republish = csListSignature(stored) !== csListSignature(payload)
    void idbSet(CS_KEY, { items: parseCsList(stored), tombstones: parseTombstones(readLocal(CS_TOMBSTONE_KEY)) }).catch(() => {})
    return { stored, republish }
  }
  if (key === 'pm_product_mapping_v1') {
    const stored = mergeMappingPayload(readLocal(key), payload)
    return { stored, republish: stored !== payload }
  }
  return { stored: payload, republish: false }
}

function parseMappingStore(raw: string | null): Record<string, { barcode?: string; abbreviation?: string; loca?: string; product_id?: string }> {
  try {
    const parsed = raw ? JSON.parse(raw) as unknown : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, { barcode?: string; abbreviation?: string; loca?: string; product_id?: string }>
      : {}
  } catch { return {} }
}

/** 매핑은 키별로 합치고, 바코드가 있는 쪽을 남긴다. */
function mergeMappingPayload(localRaw: string | null, remoteRaw: string): string {
  const local = parseMappingStore(localRaw)
  const remote = parseMappingStore(remoteRaw)
  const out: Record<string, { barcode?: string; abbreviation?: string; loca?: string; product_id?: string }> = { ...local }
  for (const [key, next] of Object.entries(remote)) {
    if (!next || typeof next !== 'object') continue
    const prev = out[key]
    if (!prev) {
      out[key] = next
      continue
    }
    const prevBc = String(prev.barcode ?? '').trim()
    const nextBc = String(next.barcode ?? '').trim()
    if (nextBc) out[key] = { ...prev, ...next, barcode: nextBc }
    else if (prevBc) out[key] = { ...next, ...prev, abbreviation: next.abbreviation || prev.abbreviation, loca: next.loca || prev.loca, barcode: prevBc }
    else out[key] = { ...prev, ...next }
  }
  return JSON.stringify(out)
}

function applyRemote(key: string, payload: string, updatedAt: string) {
  const merged = mergeIncoming(key, payload)
  applying = true
  // 주문 목록은 여기서 localStorage를 짧은 원격본으로 바꾸지 않는다. 합친 전체 목록은 orders 저장소가 다시 쓴다.
  const wrote = key === 'pm_orders_v1' ? true : writeLocal(key, merged.stored)
  if (wrote) appliedAt[key] = updatedAt
  applying = false
  if (merged.republish) scheduleLivePush(key, merged.stored)
  try {
    window.dispatchEvent(new CustomEvent('pm_live_applied', { detail: { key, payload: merged.stored } }))
    if (key.includes('mapping') || key.includes('mall_channels')) {
      window.dispatchEvent(new CustomEvent('pm_mapping_updated'))
    }
  } catch { /* ignore */ }
}

async function pull() {
  if (document.hidden || pending.size > 0) return
  try {
    const res = await fetch('/api/pm-live', { cache: 'no-store' })
    if (!res.ok) return
    const json = await res.json() as { docs?: Record<string, { payload?: string; updated_at?: string }> }
    const docs = json.docs ?? {}
    for (const key of LIVE_KEYS) {
      const doc = docs[key]
      if (!doc?.payload || !doc.updated_at) continue
      if (appliedAt[key] && doc.updated_at <= appliedAt[key]) continue
      const current = localStorage.getItem(key)
      if (current === doc.payload) {
        appliedAt[key] = doc.updated_at
        continue
      }
      applyRemote(key, doc.payload, doc.updated_at)
    }
  } catch { /* ignore */ }
}

export function installLiveSync() {
  if (typeof window === 'undefined' || installed) return
  installed = true
  const orig = localStorage.setItem.bind(localStorage)
  localStorage.setItem = (key: string, value: string) => {
    orig(key, value)
    if (!applying && WATCH.has(key)) {
      // 주문 전체 목록은 orders 저장소가 직접 올린다. localStorage 일부본을 서버에 올리면 다른 주문이 사라진다.
      if (key === 'pm_orders_v1') return
      scheduleLivePush(key, value)
    }
  }
  void pull()
  window.setInterval(() => { void pull() }, 4000)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void pull()
  })
}
