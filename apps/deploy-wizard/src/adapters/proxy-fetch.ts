import { EnvHttpProxyAgent } from "undici";

type RequestInitWithDispatcher = RequestInit & { dispatcher: EnvHttpProxyAgent };

export interface RuntimeFetchOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
}

function readProxyEnv(env: NodeJS.ProcessEnv): {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly noProxy?: string;
} {
  const read = (...names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = env[name];
      if (value !== undefined && value.trim().length > 0) {
        return value;
      }
    }
    return undefined;
  };
  const httpProxy = read("http_proxy", "HTTP_PROXY");
  const httpsProxy = read("https_proxy", "HTTPS_PROXY");
  const noProxy = read("no_proxy", "NO_PROXY");
  return {
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(noProxy !== undefined ? { noProxy } : {}),
  };
}

/**
 * Node's built-in fetch ignores standard proxy environment variables unless it
 * is started with --use-env-proxy. Honor the same variables Wrangler uses so
 * Cloudflare API and workers.dev verification work in proxied environments.
 */
export function createRuntimeFetch(options: RuntimeFetchOptions = {}): typeof fetch {
  const env = options.env ?? process.env;
  const baseFetch = options.fetch ?? globalThis.fetch;
  const proxyEnv = readProxyEnv(env);
  if (proxyEnv.httpProxy === undefined && proxyEnv.httpsProxy === undefined) {
    return baseFetch;
  }
  const dispatcher = new EnvHttpProxyAgent(proxyEnv);
  return (input, init) => baseFetch(input, { ...init, dispatcher } as RequestInitWithDispatcher);
}
