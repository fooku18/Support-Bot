interface AdminTarget {
  adminUrl: string;
  adminToken: string;
  fetch?: typeof fetch;
}

export function adminRequest(
  target: AdminTarget,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  return (target.fetch ?? fetch)(`${target.adminUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${target.adminToken}` },
    redirect: 'manual',
  });
}
