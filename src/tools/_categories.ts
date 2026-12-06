// Splitwise's category catalog: fetched once per client per hour and shared
// by sw_get_categories and sw_create_expense's name lookup. Categories are
// authored by Splitwise, not by users, so nothing here is untrusted text.

import { asArray, asRecord, type JsonRecord } from '@chrischall/mcp-utils';
import type { SplitwiseClient } from '../client.js';
import { perClientCache } from './_cache.js';

interface Category {
  id: number;
  name: string;
  parent: string;
}

/** One fetch of `GET /get_categories`, kept raw (for view:"full") and indexed (for lookups). */
export interface CategoryCatalog {
  raw: unknown;
  subs: Category[];
  parents: Map<string, Category[]>;
}

function indexCatalog(raw: unknown): CategoryCatalog {
  const subs: Category[] = [];
  const parents = new Map<string, Category[]>();
  for (const entry of asArray(asRecord(raw)?.categories)) {
    const parent = asRecord(entry);
    if (!parent || typeof parent.name !== 'string') continue;
    const children = asArray(parent.subcategories)
      .map(asRecord)
      .filter((c): c is JsonRecord => typeof c?.id === 'number' && typeof c.name === 'string')
      .map((c) => ({ id: c.id as number, name: c.name as string, parent: parent.name as string }));
    subs.push(...children);
    parents.set(parent.name.toLowerCase(), children);
  }
  return { raw, subs, parents };
}

/** Categories barely change: one fetch per client per hour. */
const categoryCache = perClientCache(60 * 60 * 1000, (client) =>
  client.request<unknown>('GET', '/get_categories').then(indexCatalog),
);

export function loadCategories(client: SplitwiseClient): Promise<CategoryCatalog> {
  return categoryCache.get(client);
}

/** Forget every cached catalog (tests). */
export function clearCategoryCache(): void {
  categoryCache.clear();
}

/**
 * The compact catalog: each parent with its subcategories' ids and names.
 * Splitwise's own records add icon URLs per category, which cost the model
 * tokens and carry nothing it can use.
 */
export function compactCategories(catalog: CategoryCatalog): { categories: JsonRecord[] } {
  const categories = asArray(asRecord(catalog.raw)?.categories)
    .map(asRecord)
    .filter((parent): parent is JsonRecord => typeof parent?.name === 'string')
    .map((parent) => ({
      id: parent.id,
      name: parent.name,
      subcategories:
        catalog.parents.get((parent.name as string).toLowerCase())?.map(({ id, name }) => ({ id, name })) ?? [],
    }));
  return { categories };
}

/**
 * A category name → its id. Matches subcategory names case-insensitively
 * (an expense always takes a subcategory id; "General" is the one under
 * "Uncategorized"). A parent name is refused with its subcategories listed,
 * and an unknown name with the closest names.
 */
export async function resolveCategory(client: SplitwiseClient, name: string): Promise<Category> {
  const { subs, parents } = await loadCategories(client);
  const want = name.trim().toLowerCase();
  const exact = subs.filter((c) => c.name.toLowerCase() === want);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    throw new Error(
      `category "${name}" is ambiguous: ${exact.map((c) => `${c.parent} › ${c.name} (${c.id})`).join(', ')}. Pass category_id.`,
    );
  }
  const children = parents.get(want);
  if (children) {
    throw new Error(
      `category "${name}" is a parent category; pick one of its subcategories: ${children.map((c) => c.name).join(', ')}`,
    );
  }
  const words = want.split(/\W+/).filter(Boolean);
  const close = subs
    .filter((c) => {
      const n = c.name.toLowerCase();
      return n.includes(want) || want.includes(n) || words.some((w) => w.length > 2 && n.includes(w));
    })
    .slice(0, 8)
    .map((c) => c.name);
  throw new Error(
    `No Splitwise category named "${name}".${close.length ? ` Did you mean: ${close.join(', ')}?` : ''} sw_get_categories lists them all.`,
  );
}
