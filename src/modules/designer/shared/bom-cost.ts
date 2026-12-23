import type { BomLine } from "../../../sdks/designer/types";

export interface BomCost {
  amount: number;
  /** `null` when no part names one. */
  currency: string | null;
}

/**
 * What a BOM line costs. Each part counts at its own price; a part without one
 * counts at the price the line shows, because the BOM editor sets the price of
 * one part of a line. `null` when the line shows no price either, or when its
 * parts are priced in different currencies.
 */
export function bomLineCost(row: BomLine): BomCost | null {
  let amount = 0;
  const currencies = new Set<string>();
  for (const { differs } of row.refs) {
    const own = { ...row, ...differs };
    const { unitPrice, currency } = own.unitPrice === null ? row : own;
    if (unitPrice === null) return null;
    amount += unitPrice;
    if (currency) currencies.add(currency);
  }
  if (currencies.size > 1) return null;
  const [currency = null] = currencies;
  return { amount, currency };
}
