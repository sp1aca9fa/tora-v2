import {
  type CategoryDef,
  type ConditionList,
  type Taxonomy,
  resolveTaxonomy,
  retireKeys,
} from '@tora/core';
import en from '../../../../messages/en.json';
import { describe, expect, it } from 'vitest';
import {
  newCategoryKey,
  newChoiceKey,
  newFieldKey,
  newKindKey,
  newListKey,
  newRegionKey,
  newValueKey,
  withNamedKeys,
} from './category-keys';

const watch: ConditionList = {
  key: 'watch_condition',
  names: { en: 'Watch condition' },
  values: [
    { key: 'unworn', names: { en: 'Unworn' } },
    { key: 'value2', names: { ja: '美品' } },
  ],
};
const watches: CategoryDef = {
  key: 'watches',
  names: { en: 'Watches' },
  kinds: [
    { key: 'watch', names: { en: 'Watch' }, conditions: 'watch_condition' },
    { key: 'kind2', names: { ja: '部品' }, conditions: 'item_condition' },
  ],
  fields: [
    {
      key: 'field1',
      names: { ja: '素材' },
      type: 'choice',
      choices: [{ key: 'choice1', names: { ja: '金' } }],
    },
  ],
  regions: ['jp', 'region2'],
  regionNames: { region2: { ja: '欧州' } },
};
const category2: CategoryDef = { key: 'category2', names: { ja: '時計' }, kinds: [], fields: [] };
const saved: Taxonomy = resolveTaxonomy({ categories: [watches, category2], lists: [watch] });

const listOf = (t: Taxonomy, key: string) => t.lists.find((l) => l.key === key)!;
const categoryOf = (t: Taxonomy, key: string) => t.categories.find((c) => c.key === key)!;

describe('new keys never take a key saved before this edit (G46)', () => {
  it('a value: removing the last one and adding one with a non-Latin name gives a new key', () => {
    const removed = { ...watch, values: watch.values.slice(0, 1) };
    const key = newValueKey(saved, removed);
    expect(key).not.toBe('value2');
    const added = { ...removed, values: [...removed.values, { key, names: { ja: '並品' } }] };
    const draft = { ...saved, lists: saved.lists.map((l) => (l.key === watch.key ? added : l)) };
    const out = listOf(withNamedKeys(draft, saved), watch.key).values.map((v) => v.key);
    expect(out).toEqual(['unworn', key]);
  });

  it('a value in an empty saved list starts at value1', () => {
    const empty = { key: 'list9', values: [] };
    const withEmpty = { ...saved, lists: [...saved.lists, empty] };
    expect(newValueKey(withEmpty, empty)).toBe('value1');
  });

  it('a kind, a field, a choice and a region of a saved category', () => {
    const draft: CategoryDef = {
      ...watches,
      kinds: watches.kinds.slice(0, 1),
      fields: [{ ...watches.fields[0]!, choices: [] }],
      regions: ['jp'],
    };
    expect(newKindKey(watches, draft)).toBe('kind2_2');
    expect(newFieldKey(watches, { ...draft, fields: [] })).toBe('field1_2');
    expect(newChoiceKey(watches.fields[0], draft.fields[0]!)).toBe('choice1_2');
    expect(newRegionKey(watches, draft)).toBe('region2_2');
  });

  it('a removed region re-added through the button keeps no stored meaning', () => {
    const draftCat: CategoryDef = { ...watches, regions: ['jp'], regionNames: undefined };
    const rk = newRegionKey(watches, draftCat);
    const draft: Taxonomy = {
      ...saved,
      categories: [
        { ...draftCat, regions: ['jp', rk], regionNames: { [rk]: { ja: '北米' } } },
        category2,
      ],
    };
    const out = categoryOf(withNamedKeys(draft, saved), 'watches');
    expect(out.regions).toEqual(['jp', rk]);
    expect(out.regions).not.toContain('region2');
    expect(out.regionNames).toEqual({ [rk]: { ja: '北米' } });
  });

  it('a category: removing one and adding one with a non-Latin name gives a new key', () => {
    const draft: Taxonomy = { ...saved, categories: [watches] };
    const key = newCategoryKey(saved, draft);
    expect(key).not.toBe('category2');
    const next = { ...draft, categories: [watches, { ...category2, key, names: { ja: '鞄' } }] };
    expect(withNamedKeys(next, saved).categories.map((c) => c.key)).toEqual(['watches', key]);
  });

  it('a new category has no saved keys to avoid but its own draft', () => {
    const c: CategoryDef = { key: 'category3', kinds: [], fields: [] };
    expect(newKindKey(undefined, c)).toBe('kind1');
    expect(newRegionKey(undefined, c)).toBe('region1');
  });

  it('saved keys never change, whatever their names become', () => {
    const renamed: Taxonomy = {
      lists: saved.lists.map((l) =>
        l.key === watch.key
          ? {
              ...l,
              names: { en: 'Other' },
              values: l.values.map((v) => ({ ...v, names: { en: 'X' } })),
            }
          : l,
      ),
      categories: [
        {
          ...watches,
          names: { en: 'Clocks' },
          kinds: watches.kinds.map((k) => ({ ...k, names: { en: 'Y' } })),
          regionNames: { region2: { en: 'Europe' } },
        },
        { ...category2, names: { en: 'Bags' } },
      ],
    };
    expect(withNamedKeys(renamed, saved)).toEqual(renamed);
  });
});

describe('reserved list keys are taken (G47)', () => {
  it.each([
    ['Raw', 'raw_2'],
    ['Graded', 'graded_2'],
    ['Cond', 'cond_2'],
    ['Sealed', 'sealed_2'],
    ['Card grades', 'card_grades_2'],
  ])('a list named %s gets %s', (name, key) => {
    const list = { key: newListKey(saved, saved), names: { en: name }, values: [] };
    const out = withNamedKeys({ ...saved, lists: [...saved.lists, list] }, saved);
    expect(out.lists.at(-1)!.key).toBe(key);
  });

  it('a list with no Latin name gets a made-up key, never a reserved one', () => {
    const key = newListKey(saved, saved);
    expect(key).toBe('list2');
    const list = { key, names: { ja: '状態' }, values: [] };
    const out = withNamedKeys({ ...saved, lists: [...saved.lists, list] }, saved);
    expect(out.lists.at(-1)!.key).toBe('list2');
  });

  it('a removed list key goes back only to a list of the same name', () => {
    const draft = { ...saved, lists: saved.lists.filter((l) => l.key !== watch.key) };
    const list = { key: newListKey(saved, draft), names: { en: ' watch CONDITION' }, values: [] };
    const out = withNamedKeys({ ...draft, lists: [...draft.lists, list] }, saved);
    expect(out.lists.at(-1)!.key).toBe('watch_condition');
    const other = { ...list, names: { en: 'Watch condition!' } };
    const out2 = withNamedKeys({ ...draft, lists: [...draft.lists, other] }, saved);
    expect(out2.lists.at(-1)!.key).toBe('watch_condition_2');
  });
});

/** `saved` after a save that removed value2, kind2, field1's choice1, region2 and category2. */
const afterRemoval = (): Taxonomy => {
  const next: Taxonomy = {
    lists: saved.lists.map((l) =>
      l.key === watch.key ? { ...l, values: l.values.slice(0, 1) } : l,
    ),
    categories: [
      {
        ...watches,
        kinds: watches.kinds.slice(0, 1),
        fields: [{ ...watches.fields[0]!, choices: [{ key: 'choice2', names: { ja: '銀' } }] }],
        regions: ['jp'],
        regionNames: undefined,
      },
    ],
  };
  return { ...next, retired: retireKeys(saved, next) };
};

describe('keys removed in an earlier save stay retired', () => {
  it('a made-up key is not given again in a later save', () => {
    const later = afterRemoval();
    const list = listOf(later, watch.key);
    const key = newValueKey(later, list);
    expect(key).toBe('value2_2');
    const added = { ...list, values: [...list.values, { key, names: { ja: '並品' } }] };
    const draft = { ...later, lists: later.lists.map((l) => (l.key === watch.key ? added : l)) };
    const out = listOf(withNamedKeys(draft, later), watch.key).values.map((v) => v.key);
    expect(out).toEqual(['unworn', 'value2_2']);
  });

  it('even when the draft key sent is the retired one', () => {
    const later = afterRemoval();
    const list = listOf(later, watch.key);
    const added = { ...list, values: [...list.values, { key: 'value2', names: { ja: '並品' } }] };
    const draft = { ...later, lists: later.lists.map((l) => (l.key === watch.key ? added : l)) };
    const out = listOf(withNamedKeys(draft, later), watch.key).values.map((v) => v.key);
    expect(out).toEqual(['unworn', 'value2_2']);
  });

  it('the draft keys of kinds, fields, choices, regions and categories skip retired ones', () => {
    const later = afterRemoval();
    const w = categoryOf(later, 'watches');
    expect(newKindKey(w, w, later.retired)).toBe('kind2_2');
    expect(newRegionKey(w, w, later.retired)).toBe('region2_2');
    expect(newChoiceKey(w.fields[0], w.fields[0]!, later.retired, 'watches')).toBe('choice2_2');
    expect(newFieldKey(w, { ...w, fields: [] }, later.retired)).toBe('field1_2');
    expect(newCategoryKey(later, later)).toBe('category2_2');
  });

  it('an item re-added with the name it had gets its key back', () => {
    const later = afterRemoval();
    const w = categoryOf(later, 'watches');
    const draft: Taxonomy = {
      ...later,
      lists: later.lists.map((l) =>
        l.key === watch.key
          ? { ...l, values: [...l.values, { key: 'value2_2', names: { ja: '美品' } }] }
          : l,
      ),
      categories: [
        {
          ...w,
          kinds: [
            ...w.kinds,
            { key: 'kind2_2', names: { ja: '部品' }, conditions: 'item_condition' },
          ],
          fields: [
            {
              ...w.fields[0]!,
              choices: [...w.fields[0]!.choices!, { key: 'choice3', names: { ja: '金' } }],
            },
          ],
          regions: ['jp', 'region2_2'],
          regionNames: { region2_2: { ja: '欧州' } },
        },
        { key: 'category2_2', names: { ja: '時計' }, kinds: [], fields: [] },
      ],
    };
    const out = withNamedKeys(draft, later);
    expect(listOf(out, watch.key).values.map((v) => v.key)).toEqual(['unworn', 'value2']);
    const ow = categoryOf(out, 'watches');
    expect(ow.kinds.map((k) => k.key)).toEqual(['watch', 'kind2']);
    expect(ow.fields[0]!.choices!.map((c) => c.key)).toEqual(['choice2', 'choice1']);
    expect(ow.regions).toEqual(['jp', 'region2']);
    expect(ow.regionNames).toEqual({ region2: { ja: '欧州' } });
    expect(out.categories.map((c) => c.key)).toEqual(['watches', 'category2']);
  });

  it('a key given back once is not given to a second item of the same name', () => {
    const later = afterRemoval();
    const list = listOf(later, watch.key);
    const twice = [
      { key: 'value2_2', names: { ja: '美品' } },
      { key: 'value3', names: { ja: '美品' } },
    ];
    const draft = {
      ...later,
      lists: later.lists.map((l) =>
        l.key === watch.key ? { ...l, values: [...list.values, ...twice] } : l,
      ),
    };
    const out = listOf(withNamedKeys(draft, later), watch.key).values.map((v) => v.key);
    expect(out).toEqual(['unworn', 'value2', 'value3']);
  });

  it('a value removed and re-added by name in the same edit keeps its key', () => {
    const list = { ...watch, values: [watch.values[0]!, { key: 'value3', names: { ja: '美品' } }] };
    const draft = { ...saved, lists: saved.lists.map((l) => (l.key === watch.key ? list : l)) };
    const out = listOf(withNamedKeys(draft, saved), watch.key).values.map((v) => v.key);
    expect(out).toEqual(['unworn', 'value2']);
  });

  it('a built-in kind removed earlier and re-added under its English name gets its key back', () => {
    const base = resolveTaxonomy(null);
    const game = base.categories.find((c) => c.key === 'game')!;
    const without = {
      ...base,
      categories: base.categories.map((c) =>
        c.key === 'game' ? { ...c, kinds: c.kinds.filter((k) => k.key !== 'amiibo') } : c,
      ),
    };
    const later = { ...without, retired: retireKeys(base, without) };
    const g = categoryOf(later, 'game');
    const draft = {
      ...later,
      categories: later.categories.map((c) =>
        c.key === 'game'
          ? {
              ...c,
              kinds: [
                ...c.kinds,
                {
                  key: newKindKey(g, g, later.retired),
                  names: { en: 'Amiibo' },
                  conditions: 'item_condition',
                },
              ],
            }
          : c,
      ),
    };
    const out = categoryOf(withNamedKeys(draft, later), 'game').kinds.map((k) => k.key);
    expect(out).toEqual(
      game.kinds
        .filter((k) => k.key !== 'amiibo')
        .map((k) => k.key)
        .concat('amiibo'),
    );
  });

  it('built-ins removed earlier come back under their English display name', () => {
    const english = (scope: 'category' | 'kind', key: string) =>
      (en[scope] as Record<string, string>)[key];
    const base = resolveTaxonomy(null);
    const tcg = base.categories.find((c) => c.key === 'tcg')!;
    const game = base.categories.find((c) => c.key === 'game')!;
    const without = {
      ...base,
      categories: [{ ...tcg, kinds: tcg.kinds.filter((k) => k.key !== 'supply') }],
    };
    const later = { ...without, retired: retireKeys(base, without, english) };
    const g = categoryOf(later, 'tcg');
    const draft: Taxonomy = {
      ...later,
      categories: [
        {
          ...g,
          kinds: [
            ...g.kinds,
            { key: 'kind9', names: { en: 'Supplies' }, conditions: 'item_condition' },
          ],
        },
        { ...game, key: 'category9', names: { en: 'Games & merch' } },
      ],
    };
    const out = withNamedKeys(draft, later);
    expect(categoryOf(out, 'tcg').kinds.at(-1)!.key).toBe('supply');
    expect(out.categories.map((c) => c.key)).toEqual(['tcg', 'game']);
    // Only the English name: a Japanese one gets a new key.
    const ja = {
      ...draft,
      categories: [
        {
          ...draft.categories[0]!,
          kinds: [
            ...g.kinds,
            { key: 'kind9', names: { ja: '周辺機器' }, conditions: 'item_condition' },
          ],
        },
      ],
    };
    expect(categoryOf(withNamedKeys(ja, later), 'tcg').kinds.at(-1)!.key).toBe('kind9');
  });

  it('a built-in category removed earlier comes back as "Trading cards"', () => {
    const english = (scope: 'category' | 'kind', key: string) =>
      (en[scope] as Record<string, string>)[key];
    const base = resolveTaxonomy(null);
    const without = { ...base, categories: base.categories.filter((c) => c.key !== 'tcg') };
    const later = { ...without, retired: retireKeys(base, without, english) };
    const draft = {
      ...later,
      categories: [
        ...later.categories,
        { key: 'category2_2', names: { en: 'Trading cards' }, kinds: [], fields: [] },
      ],
    };
    expect(withNamedKeys(draft, later).categories.map((c) => c.key)).toEqual(['game', 'tcg']);
  });
});
