/**
 * 토스쇼핑 주문서(열기 암호가 걸린 xlsx)를 풀어 평문 xlsx로 돌려준다.
 * 암호가 없는 파일이면 그대로 반환한다.
 */
import { NextResponse } from 'next/server'
import officeCrypto from 'officecrypto-tool'

export const runtime = 'nodejs'

/** 토스쇼핑 주문서 열기 암호. 업로드할 때마다 이 값으로 푼다. */
const TOSS_ORDER_XLSX_PASSWORD = 'hjlje@1771'

export async function POST(req: Request) {
  const input = Buffer.from(await req.arrayBuffer())
  if (!input.length) {
    return NextResponse.json({ error: '파일이 비어 있습니다.' }, { status: 400 })
  }
  if (!officeCrypto.isEncrypted(input)) {
    return new NextResponse(new Uint8Array(input), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    })
  }
  try {
    const output = await officeCrypto.decrypt(input, { password: TOSS_ORDER_XLSX_PASSWORD })
    return new NextResponse(new Uint8Array(output), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    })
  } catch {
    return NextResponse.json({ error: '토스쇼핑 주문서 암호를 풀지 못했습니다.' }, { status: 400 })
  }
}
