import { normalizeAccountConfig as normalizeNewApiConfig } from './newapi.mjs';
import { normalizeSub2ApiConfig } from './sub2api.mjs';

export function normalizeAccountConfig(raw = {}) {
  return raw?.siteType === 'sub2api' ? normalizeSub2ApiConfig(raw) : normalizeNewApiConfig(raw);
}
