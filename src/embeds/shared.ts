import type { AssetRef } from '../services/buildService.js';
import { escapeMarkdown } from '../utils/text.js';

export function assetLink(asset: AssetRef, includeCount = false): string {
  const escapedName = escapeMarkdown(asset.name);
  const count = includeCount && (asset.count ?? 1) > 1 ? ` ×${asset.count}` : '';
  const label = `${escapedName}${count}`;
  return asset.iconUrl ? `[${label}](${asset.iconUrl})` : label;
}
