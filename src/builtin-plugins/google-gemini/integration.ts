import { resolveApiKey } from 'agent-sh/auth';
import type { IntegrationModule } from '../../integrations.js';
import { geminiBaseURL, geminiToolCallCodec } from './tool-call-codec.js';

export const toolCallCodec = geminiToolCallCodec;

export const createProvider: NonNullable<IntegrationModule['createProvider']> = provider => ({
  id: provider.id,
  baseURL: geminiBaseURL,
  get apiKey() { return resolveApiKey(provider.id).key ?? undefined; },
  defaultModel: provider.models[0]?.id,
  models: provider.models,
});
