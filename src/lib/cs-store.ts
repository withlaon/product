import { broadcastDashboardRefresh } from './dashboard-sync'
import { dropRegenerableCaches, evacuateOrderRegRawSync, idbGet, idbSet } from './local-quota'

/** CS접수 목록. 처리완료·삭제 전에는 다른 컴퓨터의 예전 목록으로 덮어쓰지 않는다. */
export const CS_KEY = 'pm_cs_v1'
export const CS_TOMBSTONE_KEY = 'pm_cs_tombstones_v1'
const IDB_KEY = 'pm_cs_v1'
const TOMBSTONE_CAP = 4000

export type CsRecord = {
  id: string
  status?: string
  registered_at?: string
  processed_at?: string
  updated_at?: string
  exchange_in_processed_at?: string
  exchange_out_processed_at?: string
  option_image?: string
  option_image_out?: string
  [key: string]: unknown
}

type IdbShape = { items?: CsRecord[]; tombstones?: string[] }

let memory: CsRecord[] | null = null
let ready = false
const tombstones = new Set<string>()

function asRecord(v: unknown): CsRecord | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const id = String((v as { id?: unknown }).id ?? '').trim()
  if (!id) return null
  return { ...(v as CsRecord), id }
}

export function parseCsList(raw: string | null | undefined): CsRecord[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    const arr = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [])
    const out: CsRecord[] = []
    for (const row of arr) {
      const rec = asRecord(row)
      if (rec) out.push(slimCsRecord(rec))
    }
    return out
  } catch {
    return []
  }
}

export function parseTombstones(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map(v => String(v ?? '').trim()).filter(Boolean)
  } catch {
    return []
  }
}

function slimCsRecord<T extends CsRecord>(item: T): T {
  const next = { ...item }
  if (typeof next.option_image === 'string' && next.option_image.startsWith('data:')) next.option_image = ''
  if (typeof next.option_image_out === 'string' && next.option_image_out.startsWith('data:')) next.option_image_out = ''
  return next
}

function doneScore(it: CsRecord): number {
  let n = 0
  if (it.status === 'processed' || it.processed_at) n += 2
  if (it.exchange_in_processed_at) n += 1
  if (it.exchange_out_processed_at) n += 1
  if (it.stock_synced_at || it.stock_synced_in_at || it.stock_synced_out_at) n += 1
  return n
}

function revision(it: CsRecord): string {
  return String(it.updated_at || it.processed_at || it.exchange_out_processed_at || it.exchange_in_processed_at || it.registered_at || '')
}

/** 같은 접수면 처리완료·더 최신 수정을 남긴다. 시각이 같으면 incoming(나중 인자)을 남긴다. */
function preferCs(kept: CsRecord, incoming: CsRecord): CsRecord {
  const score = doneScore(incoming) - doneScore(kept)
  if (score !== 0) return score > 0 ? incoming : kept
  const rev = revision(incoming).localeCompare(revision(kept))
  if (rev !== 0) return rev > 0 ? incoming : kept
  return incoming
}

export function mergeCsRecords(local: CsRecord[], remote: CsRecord[], removed: Iterable<string>): CsRecord[] {
  const gone = removed instanceof Set ? removed : new Set(removed)
  const map = new Map<string, CsRecord>()
  for (const row of remote) {
    if (!row?.id || gone.has(row.id)) continue
    map.set(row.id, slimCsRecord(row))
  }
  for (const row of local) {
    if (!row?.id || gone.has(row.id)) continue
    const prev = map.get(row.id)
    map.set(row.id, prev ? preferCs(prev, slimCsRecord(row)) : slimCsRecord(row))
  }
  return [...map.values()]
}

function capIds(ids: string[]): string[] {
  const uniq: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    uniq.push(id)
  }
  return uniq.length > TOMBSTONE_CAP ? uniq.slice(uniq.length - TOMBSTONE_CAP) : uniq
}

export function unionTombstones(a: string[], b: string[]): string[] {
  return capIds([...a, ...b])
}

function canon(list: CsRecord[]): string {
  return JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)))
}

export function csListSignature(raw: string | null | undefined): string {
  return canon(parseCsList(raw))
}

export function tombstoneSignature(raw: string | null | undefined): string {
  return JSON.stringify(parseTombstones(raw).slice().sort())
}

function readLocalList(): CsRecord[] {
  if (typeof localStorage === 'undefined') return []
  try { return parseCsList(localStorage.getItem(CS_KEY)) } catch { return [] }
}

function readLocalTombstones(): string[] {
  if (typeof localStorage === 'undefined') return []
  try { return parseTombstones(localStorage.getItem(CS_TOMBSTONE_KEY)) } catch { return [] }
}

function rememberTombstones(ids: string[]) {
  for (const id of capIds(ids)) tombstones.add(id)
}

function tryWrite(key: string, json: string): boolean {
  try {
    localStorage.setItem(key, json)
    return true
  } catch {
    return false
  }
}

function pushLive(key: string, json: string) {
  void import('./live-sync').then(m => m.scheduleLivePush(key, json)).catch(() => {})
}

function writeKey(key: string, json: string) {
  if (tryWrite(key, json)) return
  evacuateOrderRegRawSync()
  dropRegenerableCaches()
  if (tryWrite(key, json)) return
  pushLive(key, json)
}

function writeThrough(list: CsRecord[]) {
  const itemsJson = JSON.stringify(list)
  const tombJson = JSON.stringify(capIds([...tombstones]))
  void idbSet(IDB_KEY, { items: list, tombstones: capIds([...tombstones]) } satisfies IdbShape).catch(() => {})
  writeKey(CS_TOMBSTONE_KEY, tombJson)
  writeKey(CS_KEY, itemsJson)
  broadcastDashboardRefresh()
}

function listsDiffer(a: CsRecord[], b: CsRecord[]): boolean {
  return canon(a) !== canon(b)
}

/** 지금 메모리의 접수 목록. 아직 복원 전이면 브라우저 저장분을 읽는다. */
export function loadCsSync(): CsRecord[] {
  if (ready && memory) return memory.filter(i => !tombstones.has(i.id))
  rememberTombstones(readLocalTombstones())
  return readLocalList().filter(i => !tombstones.has(i.id))
}

/** IndexedDB와 브라우저 저장을 합친다. 한쪽에만 있는 미삭제 접수는 유지한다. */
export async function hydrateCs(): Promise<CsRecord[]> {
  const idb = await idbGet<IdbShape>(IDB_KEY).catch(() => undefined)
  const idbItems = Array.isArray(idb?.items) ? idb.items.map(slimCsRecord) : []
  const localItems = readLocalList()
  const memItems = memory ?? []
  rememberTombstones(idb?.tombstones ?? [])
  rememberTombstones(readLocalTombstones())
  const merged = mergeCsRecords(mergeCsRecords(idbItems, localItems, tombstones), memItems, tombstones)
    .filter(i => !tombstones.has(i.id))
  const prevLocal = localItems.filter(i => !tombstones.has(i.id))
  memory = merged
  ready = true
  void idbSet(IDB_KEY, { items: merged, tombstones: capIds([...tombstones]) } satisfies IdbShape).catch(() => {})
  if (listsDiffer(merged, prevLocal)) writeThrough(merged)
  return merged
}

/** 다른 컴퓨터에서 온 목록과 이 브라우저 목록을 합친다. */
export function adoptLiveCs(payload: string): CsRecord[] {
  rememberTombstones(readLocalTombstones())
  const remote = parseCsList(payload)
  const local = mergeCsRecords(memory ?? [], readLocalList(), tombstones)
  const merged = mergeCsRecords(local, remote, tombstones).filter(i => !tombstones.has(i.id))
  memory = merged
  ready = true
  if (listsDiffer(merged, remote.filter(i => !tombstones.has(i.id)))) writeThrough(merged)
  else void idbSet(IDB_KEY, { items: merged, tombstones: capIds([...tombstones]) } satisfies IdbShape).catch(() => {})
  return merged
}

export function noteLiveTombstones(payload: string): CsRecord[] {
  rememberTombstones(parseTombstones(payload))
  const cur = (memory ?? readLocalList()).filter(i => !tombstones.has(i.id))
  memory = cur
  ready = true
  return cur
}

function stampChanged(prev: CsRecord[], next: CsRecord[]): CsRecord[] {
  const before = new Map(prev.map(i => [i.id, JSON.stringify(i)]))
  const now = new Date().toISOString()
  return next.map(row => {
    const slim = slimCsRecord(row)
    if (before.get(slim.id) === JSON.stringify(slim)) return slim
    return { ...slim, updated_at: now }
  })
}

function toRecords(items: readonly { id?: string }[]): CsRecord[] {
  const out: CsRecord[] = []
  for (const row of items) {
    const rec = asRecord(row)
    if (rec) out.push(slimCsRecord(rec))
  }
  return out
}

/** 접수 목록 저장. 호출 목록에 없는 미삭제 접수도 유지한다. 삭제는 removeCs만 지운다. */
export function persistCs(items: readonly { id: string }[]): CsRecord[] {
  rememberTombstones(readLocalTombstones())
  const base = mergeCsRecords(memory ?? [], readLocalList(), tombstones)
  const incoming = toRecords(items).filter(i => !tombstones.has(i.id))
  const stamped = stampChanged(base, incoming)
  const merged = mergeCsRecords(base, stamped, tombstones)
  memory = merged
  ready = true
  writeThrough(merged)
  return merged
}

/** 삭제하기. 다른 컴퓨터의 예전 목록이 같은 접수를 되살리지 않는다. */
export function removeCs(items: readonly { id: string }[], id: string): CsRecord[] {
  if (id) tombstones.add(id)
  return persistCs(items.filter(i => i.id !== id))
}

/** 실시간 동기화가 로컬 목록을 덮어쓰기 전에 호출한다. */
export function mergeCsPayload(localRaw: string | null, remoteRaw: string, tombRaw: string | null): string {
  const removed = unionTombstones(parseTombstones(tombRaw), [...tombstones])
  const merged = mergeCsRecords(parseCsList(localRaw), parseCsList(remoteRaw), removed)
  return JSON.stringify(merged)
}

export function mergeTombstonePayload(localRaw: string | null, remoteRaw: string): string {
  return JSON.stringify(unionTombstones(parseTombstones(localRaw), parseTombstones(remoteRaw)))
}
