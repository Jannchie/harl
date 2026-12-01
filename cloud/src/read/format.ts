// 徽章和卡片上的数字写法。页面上的数字由浏览器按语言格式化，这里的是给嵌在别处的图用的，固定英文记法。

/** 1234 → 1.2K，1_200_000_000 → 1.2B。不到一千的原样 */
export function compact(n: number): string {
  const units = ['', 'K', 'M', 'B', 'T']
  let v = n
  let i = 0
  while (Math.abs(v) >= 1000 && i < units.length - 1) {
    v /= 1000
    i++
  }
  if (i === 0) return String(Math.round(n))
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)}${units[i]}`
}

/** 美元：$0.42、$12、$3.4K */
export function usd(n: number): string {
  if (n < 10) return `$${n.toFixed(2)}`
  if (n < 1000) return `$${Math.round(n)}`
  return `$${compact(n)}`
}

/** 时长：不到一小时用分钟，之后用小时 */
export function duration(ms: number): string {
  const minutes = ms / 60_000
  if (minutes < 60) return `${Math.round(minutes)}m`
  const hours = minutes / 60
  return `${hours >= 100 ? compact(hours) : hours.toFixed(hours < 10 ? 1 : 0)}h`
}

/** XML 1.0 不许出现的码位：控制字符（制表、换行除外）、U+FFFE、U+FFFF */
const ILLEGAL =new RegExp(`[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F${String.fromCharCode(0xFFFE, 0xFFFF)}]`, 'g')

/** 进 XML / SVG 的文字：模型名、用户名都是别人给的字符串。不合法的码位直接去掉，不然整张图不是合法的 XML */
export function esc(s: string): string {
  return s.replace(ILLEGAL, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\'', '&#39;')
}
