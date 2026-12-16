/** 엑셀 열기 암호가 걸린 xlsx는 OLE 묶음으로 시작한다. 일반 xlsx는 ZIP(PK)이다. */
export function isEncryptedOfficeFile(data: ArrayBuffer): boolean {
  if (data.byteLength < 8) return false
  const b = new Uint8Array(data, 0, 4)
  return b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0
}

/** 토스쇼핑 주문서가 암호 파일이면 서버에서 풀어 평문 xlsx를 돌려준다. */
export async function unlockTossOrderFile(data: ArrayBuffer): Promise<ArrayBuffer> {
  if (!isEncryptedOfficeFile(data)) return data
  const res = await fetch('/api/toss-xlsx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: data,
  })
  if (!res.ok) {
    throw new Error('토스쇼핑 주문서 암호를 풀지 못했습니다. 파일 암호를 확인한 뒤 다시 올려주세요.')
  }
  return res.arrayBuffer()
}
