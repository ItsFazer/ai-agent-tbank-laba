const trim = (value) => typeof value === 'string' ? value.trim() : '';

function normalize(raw) {
  const source = trim(raw?.source);
  const title = trim(raw?.title).replace(/\s+/gu, ' ');
  const currency = trim(raw?.currency).toUpperCase();
  const url = typeof raw?.url === 'string' && URL.parse(raw.url);
  if (!source || !title || !/^[A-Z]{3}$/u.test(currency ?? '') ||
      !url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      typeof raw.price !== 'number' || !Number.isFinite(raw.price) || raw.price < 0 ||
      (raw.available !== undefined && typeof raw.available !== 'boolean')) return null;
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith('utm_')) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const offerId = typeof raw.offerId === 'string' && raw.offerId.trim();
  return { source, title, currency, price: raw.price, url: url.href,
    available: raw.available ?? true, ...(offerId && { offerId }) };
}

export function normalizeMarketplaceOffers(rawOffers, { currency, maxPrice = Infinity, availableOnly = true } = {}) {
  const seen = new Set();
  return rawOffers.flatMap((raw) => {
    const offer = normalize(raw);
    if (!offer || (currency && offer.currency !== currency.toUpperCase()) ||
        offer.price > maxPrice || (availableOnly && !offer.available)) return [];
    const key = JSON.stringify([offer.source.toLowerCase(), offer.offerId ? ['id', offer.offerId] : ['url', offer.url]]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [offer];
  });
}
