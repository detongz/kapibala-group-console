// Only infer shares from an explicit, complete list of prices and sales volumes.
// All arithmetic uses cents and exact half-up rounding. No customer text enters the system instruction.
export function salesBreakdown(text: string) {
  if (!/销售额|营收|营业额/.test(text) || !/占比|份额/.test(text) || /销量占比|销量份额/.test(text)) return
  const pattern =
    /(?:^|[^\d.,，+\-])(\d{1,9}(?:\.\d{1,2})?)\s*元[，,、\s]*(月销(?:量)?|销量)\s*[:：]?\s*(\d{1,9})(?![\d.万千亿%％]|[,，]\d{3})/gu
  const pairs = [...text.matchAll(pattern)]
  if (pairs.length < 2 || pairs.length > 20 || pairs.length !== text.match(/月销(?:量)?|销量/g)?.length)
    return
  const rows = pairs.map(([, price, , units]) => {
    const [yuan, cents = ''] = price.split('.')
    return { price, units, amount: (BigInt(yuan) * 100n + BigInt(cents.padEnd(2, '0'))) * BigInt(units) }
  })
  const total = rows.reduce((n, r) => n + r.amount, 0n)
  if (!total) return
  const money = (c: bigint) => c / 100n + '.' + String(c % 100n).padStart(2, '0')
  function share(amount: bigint, digits: number) {
    return (amount * 200n * 10n ** BigInt(digits) + total) / (2n * total)
  }
  return {
    facts: {
      totalYuan: money(total),
      rows: rows.map(({ price, units, amount }) => ({
        price,
        units,
        revenueYuan: money(amount),
        sharePercent: Number(share(amount, 2)) / 100,
      })),
    },
    matches(reply: string) {
      if (reply.length > 1600) return false
      const values = [...reply.matchAll(/([+\-]?\d+(?:\.\d+)?)\s*[%％]/gu)]
      return (
        values.length === rows.length &&
        values.every(([, v], i) => {
          const digits = v.split('.')[1]?.length ?? 0
          return v.length <= 12 && digits <= 6 && BigInt(v.replace('.', '')) === share(rows[i].amount, digits)
        })
      )
    },
  }
}
