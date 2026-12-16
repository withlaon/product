/** 상품관리 카테고리 이름 변경. 탭 목록과 상품의 category 값을 같은 규칙으로 맞춘다. */
export const PRODUCT_CATEGORIES_KEY = 'pm_categories_v1'

export const CATEGORY_RENAMES: readonly [string, string][] = [
  ['상의-긴팔', '5-상의'],
  ['3-하의', '3-바지'],
  ['상의-반팔', '3-상의'],
]

export function renameProductCategory(name: string): string {
  for (const [from, to] of CATEGORY_RENAMES) {
    if (name === from) return to
  }
  return name
}

/** 저장된 카테고리 탭 목록에 옛 이름을 새 이름으로 바꿔 넣는다. */
export function migrateCategoryList(cats: string[]): string[] {
  const result: string[] = []
  for (const c of cats) {
    if (c === '의류') result.push('의류-상의', '의류-하의')
    else result.push(renameProductCategory(c))
  }
  return [...new Set(result)]
}

export function loadProductCategories(fallback: string[]): string[] {
  if (typeof localStorage === 'undefined') return fallback
  try {
    const raw = localStorage.getItem(PRODUCT_CATEGORIES_KEY)
    if (!raw) return fallback
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr) || arr.length === 0) return fallback
    const names = arr.filter((c): c is string => typeof c === 'string')
    const migrated = migrateCategoryList(names)
    if (migrated.length === 0) return fallback
    if (JSON.stringify(migrated) !== JSON.stringify(names)) {
      localStorage.setItem(PRODUCT_CATEGORIES_KEY, JSON.stringify(migrated))
    }
    return migrated
  } catch {
    return fallback
  }
}
