// Published SubQ prices, USD per 1M tokens, as of 2026-12-05. See SPEC §4.2.
// MUST NOT import "openai".

export interface ModelPrice {
  input: number;
  imageInput: number;
  cachedInput: number | null;
  output: number;
}

export interface PriceTable {
  asOf: string;
  savant: ModelPrice;
  snap: ModelPrice;
}

export const PRICES: Readonly<PriceTable> = Object.freeze({
  asOf: "2026-12-05",
  savant: Object.freeze({ input: 0.1, imageInput: 0.2, cachedInput: 0.01, output: 0.5 }),
  snap: Object.freeze({ input: 0.04, imageInput: 0.08, cachedInput: null, output: 0 }),
});

export function mergePrices(override?: Partial<PriceTable>): PriceTable {
  if (!override) return PRICES as PriceTable;
  return {
    asOf: override.asOf ?? PRICES.asOf,
    savant: { ...PRICES.savant, ...(override.savant ?? {}) },
    snap: { ...PRICES.snap, ...(override.snap ?? {}) },
  };
}
