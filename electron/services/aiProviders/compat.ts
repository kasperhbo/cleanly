// Shared by both providers when they talk to a custom endpoint, where the server and model are not known in advance.
import { endpointHost } from '../../../shared/aiEndpoint';

/** Local models can take minutes to load before the first answer. */
export const CUSTOM_TIMEOUT_MS = 180_000;

export const ADVICE_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          verdict: { type: 'string', enum: ['safe', 'review', 'keep'] },
          reason: { type: 'string' },
        },
        required: ['path', 'verdict', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['answer', 'suggestions'],
  additionalProperties: false,
} as const;

/** A server or model without structured output usually rejects the request with one of these. */
export const rejectsSchema = (status: number | undefined) => status === 400 || status === 422;

export class EndpointChangedError extends Error {
  constructor() {
    super('The assistant settings changed while your question was being answered, so it was not sent again. Please ask again.');
  }
}

/** Call before sending a request a second time: the user may have removed or changed the endpoint since the first. */
export function assertCurrent(isCurrent: (() => boolean) | undefined): void {
  if (isCurrent && !isCurrent()) throw new EndpointChangedError();
}

export function statusError(url: string, model: string, status: number | undefined): Error {
  const host = endpointHost(url);
  if (status === undefined) return new Error(`${host} sent an answer Cleanly could not read.`);
  if (status >= 300 && status < 400) return new Error(`${host} redirects to another address. Enter the final address in Settings.`);
  if (status === 401) return new Error(`${host} did not accept the key. Check it in Settings.`);
  if (status === 403) return new Error(`${host} does not allow this key to use “${model}”.`);
  if (status === 404) return new Error(`${host} did not find the address or the model “${model}”. Check both in Settings.`);
  if (status === 429) return new Error(`${host} is getting too many requests, or your quota is used up. Try again later.`);
  if (status >= 500) return new Error(`${host} is having trouble right now (${status}). Please try again shortly.`);
  return new Error(`${host} could not process this request (${status}).`);
}

export function connectionError(url: string, timedOut: boolean): Error {
  const host = endpointHost(url);
  return new Error(timedOut ? `${host} took too long to answer. Please try again.` : `Could not reach ${host}. Check that the address is right and the server is running.`);
}

/** From the first { to the last }, to drop a code fence or a sentence around the object. */
const braces = (s: string) => s.slice(Math.max(0, s.indexOf('{')), s.lastIndexOf('}') + 1);

const THINK_END = '</think>';
/** Keeps a reply made of nothing but tags from tying up the app. */
const MAX_THINK_BLOCKS = 50;

/** Reads the JSON object out of a reply that may be wrapped in thinking tags, a code fence or a sentence. */
export function extractJson(reply: string): unknown {
  const text = reply.trim();
  // untouched first: tags inside a valid answer are part of the answer
  const candidates = [text];
  // Then what follows each closing tag, first to last, so a tag quoted in the answer comes after the answer itself.
  // Some servers drop the opening tag, so only the closing one counts.
  let end = text.indexOf(THINK_END);
  for (let i = 0; end >= 0 && i < MAX_THINK_BLOCKS; i++) {
    candidates.push(braces(text.slice(end + THINK_END.length)));
    end = text.indexOf(THINK_END, end + THINK_END.length);
  }
  candidates.push(braces(text));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  throw new Error('The model did not answer in the format Cleanly needs. Try again, or use a larger model.');
}
