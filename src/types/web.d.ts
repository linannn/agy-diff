export {};

export interface SidecarUiApi {
  toggleAuxPane?: (opts: { tabType: string; uri: string }) => void;
  addArtifactComment?: (opts: {
    uri: string;
    comment: string;
    selection?: string;
    pageTitle?: string;
  }) => void;
}

export interface SidecarAgentApi {
  sendMessage?: (message: string) => void | Promise<unknown>;
}

export interface SidecarBridge {
  fetch?: typeof fetch;
  conversationId?: string;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (callback: (uris: string[]) => void) => void;
  ui?: SidecarUiApi;
  agent?: SidecarAgentApi;
}

declare global {
  const __AGY_DIFF_VERSION__: string | undefined;
  interface Window {
    sidecar?: SidecarBridge;
  }
}
