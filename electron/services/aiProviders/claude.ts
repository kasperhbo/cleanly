import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';
import { CLAUDE_MODEL } from '../../config';
import type { ProviderRequest } from '../ai';
import type { Endpoint } from '../settings';
import { ADVICE_SCHEMA, assertCurrent, connectionError, CUSTOM_TIMEOUT_MS, EndpointError, extractJson, limitedFetch, rejectsSchema, statusError } from './compat';

const OFFICIAL_URL = 'https://api.anthropic.com';

/**
 * The SDK takes settings the caller leaves out from ANTHROPIC_* environment variables, which other tools may have set.
 * The address and tokens are always passed in. Extra headers have no option to turn them off, and could carry another
 * service's credentials or replace the user's key, so that variable is removed from this process.
 */
function createClient(options: ClientOptions & { apiKey: string; authToken: null; baseURL: string }): Anthropic {
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  return new Anthropic(options);
}

function friendlyError(err: unknown): Error {
  if (err instanceof Anthropic.AuthenticationError) return new Error('Your Claude API key was rejected. Check it in Settings.');
  if (err instanceof Anthropic.PermissionDeniedError) return new Error('Your Claude API key does not have access to this model.');
  if (err instanceof Anthropic.RateLimitError) return new Error('Claude is getting too many requests right now. Wait a minute and try again.');
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new Error('Claude took too long to answer. Please try again.');
  if (err instanceof Anthropic.APIConnectionError) return new Error('Could not reach Claude. Check your internet connection.');
  if (err instanceof Anthropic.BadRequestError) return new Error('Claude could not process this request. Try a shorter question.');
  if (err instanceof Anthropic.InternalServerError) return new Error('Claude is having trouble right now. Please try again shortly.');
  if (err instanceof Anthropic.APIError) return new Error(`Claude returned an error${err.status ? ` (${err.status})` : ''}. Please try again.`);
  if (err instanceof Anthropic.AnthropicError) return new Error('Claude sent an answer Cleanly could not read. Please try again.');
  return err instanceof Error ? err : new Error('Something went wrong talking to Claude.');
}

async function askCompatible(endpoint: Endpoint, req: ProviderRequest): Promise<unknown> {
  const client = createClient({
    // never empty: without a key the SDK would look for Anthropic credentials on this computer
    apiKey: endpoint.key ?? 'not-needed',
    authToken: null,
    baseURL: endpoint.url,
    // the SDK sends a Bearer token; servers modelled on Anthropic's own API may read x-api-key instead
    defaultHeaders: endpoint.key ? { 'x-api-key': endpoint.key } : undefined,
    // a redirect would hand the file list to a server the user did not choose
    fetchOptions: { redirect: 'manual' },
    fetch: limitedFetch,
    timeout: CUSTOM_TIMEOUT_MS,
    maxRetries: 0,
  });
  const params = {
    model: endpoint.model,
    max_tokens: 16000,
    system: req.system,
    messages: [{ role: 'user' as const, content: req.user }],
  };

  // the SDK's own timeout stops counting once the headers arrive; this one also covers the body
  const signal = AbortSignal.timeout(CUSTOM_TIMEOUT_MS);
  let response;
  try {
    try {
      response = await client.messages.create({ ...params, output_config: { format: { type: 'json_schema', schema: ADVICE_SCHEMA } } }, { signal });
    } catch (err) {
      if (!(err instanceof Anthropic.APIError) || !rejectsSchema(err.status)) throw err;
      assertCurrent(req.isCurrent);
      response = await client.messages.create(params, { signal });
    }
  } catch (err) {
    if (err instanceof EndpointError) throw err;
    if (signal.aborted) throw connectionError(endpoint.url, true);
    if (err instanceof Anthropic.APIConnectionError) {
      throw connectionError(endpoint.url, err instanceof Anthropic.APIConnectionTimeoutError);
    }
    throw statusError(endpoint.url, endpoint.model, err instanceof Anthropic.APIError ? err.status : undefined);
  }

  if (response.stop_reason === 'refusal') throw new Error('The model could not help with that request. Try asking in a different way.');
  if (response.stop_reason === 'max_tokens') throw new Error('The answer got cut off. Try a narrower question.');
  // a server that is not Claude-compatible can answer 200 with any shape
  if (!Array.isArray(response.content)) throw statusError(endpoint.url, endpoint.model, undefined);
  return extractJson(response.content.map((block) => (block?.type === 'text' ? block.text : '')).join(''));
}

export async function askClaude(req: ProviderRequest): Promise<unknown> {
  if (req.endpoint) return askCompatible(req.endpoint, req);

  const client = createClient({ apiKey: req.apiKey, authToken: null, baseURL: OFFICIAL_URL, timeout: 60_000, maxRetries: 1 });

  let response;
  try {
    // Claude Opus 5.5 always thinks; no thinking parameter is sent.
    response = await client.messages.parse({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      system: req.system,
      messages: [{ role: 'user', content: req.user }],
      output_config: { format: jsonSchemaOutputFormat(ADVICE_SCHEMA) },
    });
  } catch (err) {
    throw friendlyError(err);
  }

  if (response.stop_reason === 'refusal') {
    throw new Error('Claude could not help with that request. Try asking in a different way.');
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('The answer got cut off. Try a narrower question.');
  }
  if (!response.parsed_output) {
    throw new Error('Claude sent an answer Cleanly could not read. Please try again.');
  }
  return response.parsed_output;
}
