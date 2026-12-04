declare module 'sidecar_sdk' {
  export interface SidecarResponseOptions {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  }

  export class Response {
    constructor(body: string | Uint8Array | Buffer, options?: SidecarResponseOptions);
  }

  export interface SidecarAppConfig {
    conversationId?: string;
    [key: string]: unknown;
  }

  export type SidecarApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

  export class SidecarApp {
    config?: SidecarAppConfig;
    constructor();
    page(
      path: string,
      handler: (data?: Record<string, unknown>) => string | Response | Promise<string | Response>,
    ): void;
    api(
      path: string,
      handler: (data: Record<string, unknown>) => unknown | Promise<unknown>,
      method?: SidecarApiMethod,
    ): void;
    run(): void;
  }
}
