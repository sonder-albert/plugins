import { randomBytes } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"

export const colors = { RED: [230, 0, 0], GREEN: [0, 205, 0], BLUE: [0, 0, 245], YELLOW: [255, 240, 0] }
const u32 = n => { const out = Buffer.alloc(4); out.writeUInt32BE(n); return out }
function chunk(id, data) {
  const body = Buffer.concat([Buffer.from(id), data])
  return Buffer.concat([u32(data.length), body, u32(crc32(body))])
}
export function png(rgb, side) {
  const stride = 1 + 3 * side
  const bytes = Buffer.alloc(stride * side)
  const pixel = Buffer.from(rgb)
  for (let y = 0; y < side; y++) bytes.fill(pixel, y * stride + 1, (y + 1) * stride)
  // Vary a few pixels so the gateway cannot meet a budget by reference equality.
  randomBytes(12).copy(bytes, 1)
  const file = Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk("IHDR", Buffer.concat([u32(side), u32(side), Buffer.from([8,2,0,0,0])])),
    chunk("IDAT", deflateSync(bytes, { level: 0 })), chunk("IEND", Buffer.alloc(0))
  ])
  return "data:image/png;base64," + file.toString("base64")
}
