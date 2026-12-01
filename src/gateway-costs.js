export function gatewayCosts({ GATEWAY_COSTS_URL: address, GATEWAY_COSTS_TOKEN: token } = process.env) {
  const endpoint = URL.parse(address || '');

  return async (taskId) => {
    if (!address) return { cost_status: 'not_configured' };
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username || endpoint.password) {
      return { cost_status: 'unavailable' };
    }

    const url = new URL(endpoint);
    url.searchParams.set('task_id', taskId);
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { cost_status: response.status === 404 ? 'missing' : 'unavailable' };
      }
      const data = await response.json();
      if (data?.task_id !== taskId || !Array.isArray(data.costs)) return { cost_status: 'unavailable' };
      const costs = [];
      const currencies = new Set();
      for (const entry of data.costs) {
        const { currency, amount } = entry ?? {};
        if (typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency) ||
            typeof amount !== 'string' || !/^\d+(?:\.\d+)?$/u.test(amount) ||
            currencies.has(currency)) {
          return { cost_status: 'unavailable' };
        }
        costs.push({ currency, amount });
        currencies.add(currency);
      }
      return costs.length ? { cost_status: 'reported', costs } : { cost_status: 'missing' };
    } catch {
      return { cost_status: 'unavailable' };
    }
  };
}
