import { app, safeStorage } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkModel, normalizeEndpointUrl, sameServer } from '../../shared/aiEndpoint';
import type { AiEndpointInput, AiProvider, Background, Settings, Theme } from '../../shared/types';

type StoredSettings = Omit<Settings, 'hasClaudeKey' | 'hasOpenAiKey' | 'aiEndpoints' | 'brokenEndpoints'>;
type StoredKeys = Partial<Record<AiProvider, string>>;
/** The key sits next to the address it belongs to and is written with it, so it can never end up at another server. Null = one was saved but cannot be read. */
type StoredEndpoints = Partial<Record<AiProvider, { url: string; model: string; key?: string } | null>>;

/** Main-process only: a validated endpoint with its key in plain text. */
export interface Endpoint {
  url: string;
  model: string;
  key: string | null;
}

const DEFAULTS: StoredSettings = {
  aiProvider: 'claude',
  background: 'mist',
  theme: 'system',
  largeFileMinMb: 500,
  confirmBeforeClean: true,
};

const PROVIDERS: readonly AiProvider[] = ['claude', 'chatgpt'];
const BACKGROUNDS: readonly Background[] = ['mist', 'grid', 'dots', 'grain'];
const THEMES: readonly Theme[] = ['light', 'dark', 'system'];
const MIN_LARGE_MB = 10;
const MAX_LARGE_MB = 100_000;

let cachedSettings: StoredSettings | null = null;
let cachedKeys: StoredKeys | null = null;
let cachedEndpoints: StoredEndpoints | null = null;
let writeChain: Promise<unknown> = Promise.resolve();
let endpointChain: Promise<unknown> = Promise.resolve();

const dataDir = () => app.getPath('userData');
const settingsFile = () => path.join(dataDir(), 'settings.json');
const keysFile = () => path.join(dataDir(), 'keys.json');
const endpointsFile = () => path.join(dataDir(), 'endpoints.json');

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write to a temp file and rename, so a crash never leaves a half-written file behind. Writes are serialized. */
function writeJson(file: string, value: unknown): Promise<void> {
  const run = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
  };
  const next = writeChain.then(run, run);
  writeChain = next.catch(() => undefined);
  return next;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns only the valid fields of an untrusted patch. Throws on a field that is present but invalid. */
function validatePatch(patch: unknown): Partial<StoredSettings> {
  if (!isRecord(patch)) throw new Error('Settings update must be an object.');
  const out: Partial<StoredSettings> = {};
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'aiProvider':
        if (!PROVIDERS.includes(value as AiProvider)) throw new Error('Unknown assistant provider.');
        out.aiProvider = value as AiProvider;
        break;
      case 'background':
        if (!BACKGROUNDS.includes(value as Background)) throw new Error('Unknown background style.');
        out.background = value as Background;
        break;
      case 'theme':
        if (!THEMES.includes(value as Theme)) throw new Error('Unknown appearance.');
        out.theme = value as Theme;
        break;
      case 'largeFileMinMb':
        if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_LARGE_MB || value > MAX_LARGE_MB) {
          throw new Error(`Large file size must be between ${MIN_LARGE_MB} MB and ${MAX_LARGE_MB} MB.`);
        }
        out.largeFileMinMb = Math.round(value);
        break;
      case 'confirmBeforeClean':
        if (typeof value !== 'boolean') throw new Error('Confirm before clean must be on or off.');
        out.confirmBeforeClean = value;
        break;
      default:
        // hasClaudeKey / hasOpenAiKey and anything else are not writable here.
        break;
    }
  }
  return out;
}

/** Lenient version for data read from disk: bad fields fall back to defaults instead of throwing. */
function sanitizeStored(raw: unknown): StoredSettings {
  const result: StoredSettings = { ...DEFAULTS };
  if (!isRecord(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    try {
      Object.assign(result, validatePatch({ [key]: value }));
    } catch {
      // keep the default
    }
  }
  return result;
}

async function loadSettings(): Promise<StoredSettings> {
  if (!cachedSettings) cachedSettings = sanitizeStored(await readJson(settingsFile()));
  return cachedSettings;
}

async function loadKeys(): Promise<StoredKeys> {
  if (cachedKeys) return cachedKeys;
  const raw = await readJson(keysFile());
  const keys: StoredKeys = {};
  if (isRecord(raw)) {
    for (const p of PROVIDERS) {
      const v = raw[p];
      if (typeof v === 'string' && v.length > 0) keys[p] = v;
    }
  }
  cachedKeys = keys;
  return keys;
}

/** `text` is the file's content, or null when there is a file that cannot be read. */
export function parseEndpoints(text: string | null): StoredEndpoints {
  let raw: unknown = null;
  try {
    if (text !== null) raw = JSON.parse(text);
  } catch {
    // damaged: handled like a file that cannot be read
  }
  const endpoints: StoredEndpoints = {};
  for (const p of PROVIDERS) {
    if (isRecord(raw) && raw[p] === undefined) continue;
    // there was a choice here, so never fall back to the official service without telling the user
    endpoints[p] = null;
    const e = isRecord(raw) ? raw[p] : null;
    if (!isRecord(e) || typeof e.url !== 'string' || typeof e.model !== 'string') continue;
    try {
      endpoints[p] = {
        url: normalizeEndpointUrl(p, e.url),
        model: checkModel(e.model),
        ...(typeof e.key === 'string' && e.key ? { key: e.key } : {}),
      };
    } catch {
      // an address that is not allowed stays unusable
    }
  }
  return endpoints;
}

async function loadEndpoints(): Promise<StoredEndpoints> {
  if (cachedEndpoints) return cachedEndpoints;
  let text: string | null;
  try {
    text = await fs.readFile(endpointsFile(), 'utf8');
  } catch (err) {
    // not cached when the file exists but is locked or unreadable, so the next call tries again
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return parseEndpoints(null);
    text = '{}';
  }
  // a save may have finished while the file was being read
  return (cachedEndpoints ??= parseEndpoints(text));
}

function encryptionReady(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  // On Linux without a keyring Electron falls back to a hardcoded password, which is not real protection.
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
  return true;
}

async function toPublic(): Promise<Settings> {
  const [s, keys, endpoints] = await Promise.all([loadSettings(), loadKeys(), loadEndpoints()]);
  const aiEndpoints: Settings['aiEndpoints'] = {};
  for (const p of PROVIDERS) {
    const e = endpoints[p];
    if (e) aiEndpoints[p] = { url: e.url, model: e.model, hasKey: Boolean(e.key) };
  }
  const brokenEndpoints = PROVIDERS.filter((p) => endpoints[p] === null);
  return { ...s, aiEndpoints, brokenEndpoints, hasClaudeKey: Boolean(keys.claude), hasOpenAiKey: Boolean(keys.chatgpt) };
}

export async function getSettings(): Promise<Settings> {
  return toPublic();
}

export async function setSettings(patch: Partial<StoredSettings>): Promise<Settings> {
  const valid = validatePatch(patch);
  const next = { ...(await loadSettings()), ...valid };
  await writeJson(settingsFile(), next);
  cachedSettings = next;
  return toPublic();
}

function encrypt(key: string): string {
  if (!encryptionReady()) {
    throw new Error('Secure storage is not available on this system, so the key was not saved.');
  }
  return safeStorage.encryptString(key).toString('base64');
}

function decrypt(stored: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure storage is not available right now, so the saved API key cannot be read.');
  }
  try {
    return safeStorage.decryptString(Buffer.from(stored, 'base64'));
  } catch {
    throw new Error('The saved API key could not be unlocked. Please add it again in Settings.');
  }
}

function checkKey(provider: AiProvider, key: string): string {
  const trimmed = key.trim();
  if (trimmed.length < 20 || trimmed.length > 512 || /\s/.test(trimmed)) {
    throw new Error(`That does not look like a valid ${provider === 'claude' ? 'Claude' : 'OpenAI'} API key.`);
  }
  return trimmed;
}

export async function setApiKey(provider: AiProvider, key: string | null): Promise<Settings> {
  if (!PROVIDERS.includes(provider)) throw new Error('Unknown assistant provider.');
  if (key !== null && typeof key !== 'string') throw new Error('API key must be text.');
  const keys = { ...(await loadKeys()) };

  if (key === null || key.trim() === '') {
    delete keys[provider];
  } else {
    const clean = checkKey(provider, key);
    keys[provider] = encrypt(clean);
  }

  await writeJson(keysFile(), keys);
  cachedKeys = keys;
  return toPublic();
}

/** Main-process only. Never send the result to the renderer or write it to a log. */
export async function getApiKey(provider: AiProvider): Promise<string | null> {
  const stored = (await loadKeys())[provider];
  return stored ? decrypt(stored) : null;
}

/** Main-process only. The custom endpoint in use for this provider, or null for the official service. */
export async function getEndpoint(provider: AiProvider): Promise<Endpoint | null> {
  const stored = (await loadEndpoints())[provider];
  if (stored === null) {
    throw new Error('Your custom endpoint could not be read, so nothing was sent. Set it up again in Settings, or choose Use official there.');
  }
  return stored ? { url: stored.url, model: stored.model, key: stored.key ? decrypt(stored.key) : null } : null;
}

/** Validates untrusted input. The saved key is reused only when the server (scheme, host and port) is the same. */
export async function prepareEndpoint(provider: AiProvider, input: AiEndpointInput): Promise<Endpoint> {
  if (!PROVIDERS.includes(provider)) throw new Error('Unknown assistant provider.');
  if (!isRecord(input) || typeof input.url !== 'string' || typeof input.model !== 'string') {
    throw new Error('Enter an address and a model name.');
  }
  if (input.key !== undefined && typeof input.key !== 'string') throw new Error('API key must be text.');
  const url = normalizeEndpointUrl(provider, input.url);
  const model = checkModel(input.model);
  const typed = input.key?.trim() ?? '';
  if (typed.length > 8192 || /[^\x21-\x7e]/.test(typed)) throw new Error('That does not look like a valid API key.');
  if (typed && !encryptionReady()) {
    throw new Error('Secure storage is not available on this system, so the key cannot be saved.');
  }
  if (typed) return { url, model, key: typed };
  const stored = (await loadEndpoints())[provider];
  return { url, model, key: stored?.key && sameServer(stored.url, url) ? decrypt(stored.key) : null };
}

/** Resolves once every endpoint change made so far is saved (or has failed). */
export const endpointsWritten = (): Promise<unknown> => endpointChain;

export async function saveEndpoint(provider: AiProvider, endpoint: Endpoint | null): Promise<Settings> {
  if (!PROVIDERS.includes(provider)) throw new Error('Unknown assistant provider.');
  // one at a time: overlapping saves would each start from the same copy, and the last one would drop the other
  const run = async () => {
    const next = { ...(await loadEndpoints()) };
    if (endpoint) {
      next[provider] = {
        url: endpoint.url,
        model: endpoint.model,
        ...(endpoint.key ? { key: encrypt(endpoint.key) } : {}),
      };
    } else {
      delete next[provider];
    }
    await writeJson(endpointsFile(), next);
    cachedEndpoints = next;
  };
  const done = endpointChain.then(run);
  endpointChain = done.catch(() => undefined);
  await done;
  return toPublic();
}
