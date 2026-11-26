import { describe, expect, it } from 'vitest';
import {
  type Taxonomy,
  resolveTaxonomy,
  retireKeys,
  reusesRetiredKey,
  taxonomyVersion,
} from './categories';

const prev: Taxonomy = resolveTaxonomy({
  categories: [
    {
      key: 'watch',
      names: { en: 'Watches' },
      kinds: [
        { key: 'wrist', names: { en: 'Wristwatch' }, conditions: 'watch_condition' },
        { key: 'pocket', names: { en: 'Pocket watch' }, conditions: 'watch_condition' },
      ],
      fields: [
        { key: 'releaseDate', standard: true },
        {
          key: 'movement',
          names: { en: 'Movement' },
          type: 'choice',
          choices: [
            { key: 'auto', names: { en: 'Automatic' } },
            { key: 'quartz', names: { en: 'Quartz' } },
          ],
        },
      ],
      regions: ['jp', 'swiss'],
      regionNames: { swiss: { en: 'Swiss' } },
    },
  ],
  lists: [
    {
      key: 'watch_condition',
      names: { en: 'Watch condition' },
      values: [
        { key: 'unworn', names: { en: 'Unworn' } },
        { key: 'value2', names: { ja: '美品' } },
      ],
    },
  ],
});
const watch = prev.categories[0]!;

describe('retired keys', () => {
  it('old saved data without the list reads as none retired, and its version is unchanged', () => {
    const old = { categories: prev.categories, lists: prev.lists.filter((l) => !l.builtIn) };
    const read = resolveTaxonomy(old);
    expect(read.retired).toBeUndefined();
    expect(taxonomyVersion(read)).toBe(taxonomyVersion(prev));
    expect(resolveTaxonomy({ ...old, retired: [] }).retired).toBeUndefined();
  });

  it('malformed stored entries are left out', () => {
    const read = resolveTaxonomy({
      retired: [{ scope: 'list', key: 'x', name: '' }, null, { scope: 'list' }] as never,
    });
    expect(read.retired).toEqual([{ scope: 'list', key: 'x', name: '' }]);
    expect(resolveTaxonomy({ retired: 'x' as never }).retired).toBeUndefined();
  });

  it('lists every removed key with its name; built-in regions and standard fields aside', () => {
    const next: Taxonomy = {
      lists: prev.lists.map((l) => (l.builtIn ? l : { ...l, values: l.values.slice(0, 1) })),
      categories: [
        {
          ...watch,
          kinds: watch.kinds.slice(0, 1),
          fields: [{ ...watch.fields[1]!, choices: watch.fields[1]!.choices!.slice(0, 1) }],
          regions: [],
        },
      ],
    };
    expect(retireKeys(prev, next)).toEqual([
      { scope: 'value:watch_condition', key: 'value2', name: '美品' },
      { scope: 'kind:watch', key: 'pocket', name: 'Pocket watch' },
      { scope: 'choice:watch/movement', key: 'quartz', name: 'Quartz' },
      { scope: 'region:watch', key: 'swiss', name: 'Swiss' },
    ]);
    expect(retireKeys(prev, prev)).toEqual([]);
  });

  it('a removed list or category retires everything in it', () => {
    const next = resolveTaxonomy({ categories: [], lists: [] });
    const scopes = retireKeys(prev, next).map((r) => `${r.scope} ${r.key}`);
    expect(scopes).toEqual([
      'list watch_condition',
      'value:watch_condition unworn',
      'value:watch_condition value2',
      'category watch',
      'kind:watch wrist',
      'kind:watch pocket',
      'field:watch movement',
      'choice:watch/movement auto',
      'choice:watch/movement quartz',
      'region:watch swiss',
    ]);
  });

  it('is add-only: kept entries stay, even when their key is given back', () => {
    const old = { scope: 'kind:watch', key: 'pocket', name: 'Pocket watch' };
    const withOld = { ...prev, retired: [old] };
    expect(retireKeys(withOld, prev)).toEqual([old]);
    // Removed again under the same name: nothing new; under a new name: a second entry.
    const next = { ...prev, categories: [{ ...watch, kinds: watch.kinds.slice(0, 1) }] };
    expect(retireKeys(withOld, next)).toEqual([old]);
    const renamed = {
      ...withOld,
      categories: [
        { ...watch, kinds: [watch.kinds[0]!, { ...watch.kinds[1]!, names: { en: 'Pocket' } }] },
      ],
    };
    expect(retireKeys(renamed, next)).toEqual([old, { ...old, name: 'Pocket' }]);
  });

  it('refuses a retired key given to something new, unless it has the name it had', () => {
    const later = {
      ...prev,
      categories: [{ ...watch, kinds: watch.kinds.slice(0, 1) }],
      retired: [{ scope: 'kind:watch', key: 'pocket', name: 'Pocket watch' }],
    };
    const readd = (name: string) => ({
      ...later,
      categories: [
        {
          ...watch,
          kinds: [
            ...later.categories[0]!.kinds,
            { key: 'pocket', names: { en: name }, conditions: 'item_condition' },
          ],
        },
      ],
    });
    expect(reusesRetiredKey(later, readd('Clock'))).toBe(true);
    expect(reusesRetiredKey(later, readd('pocket WATCH'))).toBe(false);
    expect(reusesRetiredKey(later, later)).toBe(false);
    // A key that was never retired is fine.
    expect(reusesRetiredKey(prev, readd('Clock'))).toBe(false);
  });

  it('a built-in category or kind, named only in the app texts, is matched by its key as a name', () => {
    const base = resolveTaxonomy(null);
    const tcg = base.categories.find((c) => c.key === 'tcg')!;
    const next = {
      ...base,
      categories: [{ ...tcg, kinds: tcg.kinds.filter((k) => k.key !== 'booster_box') }],
    };
    const retired = retireKeys(base, next);
    expect(retired).toContainEqual({ scope: 'kind:tcg', key: 'booster_box', name: 'booster box' });
    expect(retired).toContainEqual({ scope: 'category', key: 'game', name: 'game' });
    const later = { ...next, retired };
    const readd = (en: string) => ({
      ...later,
      categories: [
        {
          ...next.categories[0]!,
          kinds: [
            ...next.categories[0]!.kinds,
            { key: 'booster_box', names: { en }, conditions: 'sealed' },
          ],
        },
      ],
    });
    expect(reusesRetiredKey(later, readd('Booster box'))).toBe(false);
    expect(reusesRetiredKey(later, readd('Box'))).toBe(true);
  });
});
