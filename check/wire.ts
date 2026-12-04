/** A JSON-RPC request, written out by hand: the checker speaks the raw protocol and never the site SDK. */
export const request = (id: string, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
