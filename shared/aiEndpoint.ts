// Rules for custom AI endpoints, shared so the form and the main process agree on what is valid.
import type { AiProvider } from './types';

const MAX_URL = 2048;
const MAX_MODEL = 200;

/** This computer only. Anything else must use https, because the key and the file list travel in the request. */
function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/**
 * Turns what people paste into the base URL the provider client expects, or throws a readable error.
 * Claude: without /v1, the SDK adds /v1/messages. ChatGPT: with /v1 (or the server's own path), we add /chat/completions.
 */
export function normalizeEndpointUrl(provider: AiProvider, raw: string): string {
  const text = raw.trim();
  if (text.length > MAX_URL) throw new Error('That endpoint address is too long.');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Enter a full address, such as https://ai.example.com/v1');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The address must start with https://, or http:// for this computer.');
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new Error('Use https:// for this address. Plain http:// only works for a server on this computer (localhost).');
  }
  if (url.username || url.password) throw new Error('Put the key in the key field, not in the address.');
  if (url.search || url.hash) throw new Error('Remove everything after ? or # from the address.');

  let path = url.pathname.replace(/\/+$/, '');
  if (provider === 'claude') path = path.replace(/(\/+v1(\/+messages)?)+$/, '');
  else path = path.replace(/(\/+chat\/+completions)+$/, '') || '/v1';
  const base = url.origin + path;
  // encoding can make it longer, and a saved address has to pass this check again
  if (base.length > MAX_URL) throw new Error('That endpoint address is too long.');
  return base;
}

export function checkModel(raw: string): string {
  const model = raw.trim();
  if (!model) throw new Error('Enter the model name the server uses.');
  if (model.length > MAX_MODEL || /[\s\p{Cc}]/u.test(model)) throw new Error('That does not look like a valid model name.');
  return model;
}

/** True when both addresses are on one server, so a key saved for `a` may also be used for `b`. */
export function sameServer(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b.trim()).origin;
  } catch {
    return false;
  }
}

/** "localhost:11434": how an endpoint is named in the interface and in error messages. */
export function endpointHost(url: string): string {
  return new URL(url).host;
}
