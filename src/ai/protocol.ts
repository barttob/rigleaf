/** What the editor page and the local assistant server say to each other. Types and names only: both sides import it. */
export const PROVIDERS = ['claude', 'chatgpt'] as const;
export type Provider = typeof PROVIDERS[number];
export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { claude: 'Claude', chatgpt: 'ChatGPT' };
export const ASSISTANT_PATH = '/api/assistant/';
export const MODEL_NAME = /^[A-Za-z0-9][\w.:[\]-]{0,79}$/;

export interface ProviderStatus {
  readonly installed: boolean;
  readonly signedIn: boolean;
  /** How to install the missing program, or how the user is signed in. */
  readonly detail: string;
}
export type AssistantStatus = Readonly<Record<Provider, ProviderStatus>>;
export interface RunRequest {
  readonly provider: Provider;
  /** Null uses the account's default model. */
  readonly model: string | null;
  readonly prompt: string;
  /** PNG pictures, base64 without a data URL prefix. */
  readonly images: readonly string[];
}
/** One line of a streamed response. Every stream ends with `done` or `error`. */
export type AssistantEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'link'; readonly url: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'done' };
