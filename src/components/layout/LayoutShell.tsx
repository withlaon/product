'use client'

import { useState, useEffect } from 'react'
import { Sidebar } from './Sidebar'
import { Header } from './Header'
import { usePathname } from 'next/navigation'
import { hydrateShippedOrdersFromServer } from '@/lib/orders'
import { runMallDisplayNameMigration } from '@/lib/mall-display-names'
import { installLiveSync } from '@/lib/live-sync'

const NO_LAYOUT_PATHS = ['/login', '/signup', '/oauth']

export function LayoutShell({ children }: { children: React.ReactNode }) {
  const [collapsed, setCollapsed]   = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [isDesktop, setIsDesktop]   = useState(false)
  const pathname = usePathname()

  const noLayout = NO_LAYOUT_PATHS.includes(pathname)

  // 반응형
  useEffect(() => {
    const check = () => setIsDesktop(window.innerWidth >= 1024)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  // 경로 변경 시 모바일 메뉴 닫기
  useEffect(() => { setMobileOpen(false) }, [pathname])

  // 쇼핑몰 표시명 1회 마이그레이션 → 출고 Supabase 동기화 (로그인·회원가입 제외)
  useEffect(() => {
    if (NO_LAYOUT_PATHS.includes(pathname)) return
    installLiveSync()
    const fit = () => {
      const main = document.querySelector('main') as HTMLElement | null
      if (!main) return
      main.style.zoom = '1'
      let contentW = main.scrollWidth
      main.querySelectorAll('table').forEach(t => {
        contentW = Math.max(contentW, (t as HTMLElement).scrollWidth)
      })
      const avail = main.clientWidth
      if (contentW - avail > 8) {
        const z = Math.max(0.55, avail / contentW)
        main.style.zoom = String(Math.round(z * 1000) / 1000)
      }
    }
    let productStamp = ''
    const pullProducts = () => {
      if (document.hidden) return
      void fetch('/api/pm-products', { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (!Array.isArray(data) || data.length === 0) return
          const stamp = data.map((p: { id?: string; updated_at?: string; status?: string }) =>
            `${p.id ?? ''}:${p.updated_at ?? ''}:${p.status ?? ''}`).join('|')
          if (stamp === productStamp) return
          productStamp = stamp
          try {
            localStorage.setItem('pm_products_cache_v1', JSON.stringify({ ts: Date.now(), data }))
          } catch { /* ignore */ }
          try { window.dispatchEvent(new CustomEvent('pm_products_cache_sync')) } catch { /* ignore */ }
        })
        .catch(() => {})
    }
    const tFit = window.setTimeout(fit, 50)
    const tFit2 = window.setTimeout(fit, 400)
    window.addEventListener('resize', fit)
    window.addEventListener('pm_layout_fit', fit)
    const tProd = window.setInterval(pullProducts, 12000)
    void (async () => {
      await runMallDisplayNameMigration()
      await hydrateShippedOrdersFromServer()
    })()
    return () => {
      window.clearTimeout(tFit)
      window.clearTimeout(tFit2)
      window.removeEventListener('resize', fit)
      window.removeEventListener('pm_layout_fit', fit)
      window.clearInterval(tProd)
    }
  }, [pathname, collapsed])

  // 로그인/회원가입 페이지: 사이드바 없이 렌더링
  if (noLayout) return <>{children}</>

  const sidebarW = isDesktop ? (collapsed ? 64 : 220) : 0

  return (
    <>
      {/* 모바일 딤 */}
      <div
        onClick={() => setMobileOpen(false)}
        className="fixed inset-0 z-30 lg:hidden transition-opacity duration-300"
        style={{
          background: 'rgba(2,6,23,0.55)',
          backdropFilter: 'blur(4px)',
          WebkitBackdropFilter: 'blur(4px)',
          opacity: mobileOpen ? 1 : 0,
          pointerEvents: mobileOpen ? 'auto' : 'none',
        }}
      />

      <Sidebar
        collapsed={collapsed}
        onCollapse={setCollapsed}
        mobileOpen={mobileOpen}
        onMobileClose={() => setMobileOpen(false)}
      />

      <div
        className="flex flex-col"
        style={{
          marginLeft: sidebarW,
          transition: 'margin-left 300ms cubic-bezier(0.4,0,0.2,1)',
          height: '100vh',
          overflow: 'hidden',
        }}
      >
        <Header onMenuClick={() => setMobileOpen(true)} />
        <main
          className="flex-1 p-4 md:p-5"
          style={{
            background: 'var(--color-bg)', width: '100%', minWidth: 0, maxWidth: '100vw',
            overflowY: 'auto', overflowX: 'hidden', height: 0,
          }}
        >
          {children}
        </main>
      </div>
    </>
  )
}
