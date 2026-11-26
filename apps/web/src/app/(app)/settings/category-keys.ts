import {
  type BuiltInName,
  type CategoryDef,
  type ConditionList,
  type FieldDef,
  type Names,
  REGIONS,
  RESERVED_LIST_KEYS,
  type RetiredKey,
  STANDARD_FIELDS,
  type Taxonomy,
  keyName,
  reclaimedKey,
  retireKeys,
  retiredIn,
} from '@tora/core';

export { keyName };

/*
 * Keys of the admin's categories (`docs/categories.md`, "Keys"): made when something is first
 * saved and never changed, since stored data uses them. A key saved before this edit stays taken
 * even when its item is removed in the same edit, and a key removed in an earlier save stays
 * taken for good (`Taxonomy.retired`): a new item on a removed key would be read as the old one,
 * and its lots and stored prices would follow it (G46). The one exception: an item re-added with
 * the name the removed one had gets its key back, so old data and plug-ins mean it again. The
 * lists' reserved bucket prefixes (`raw`, `graded`, `cond`, the built-in lists) are never a new
 * list's key: the server drops such a list (G47).
 */

/** A key from a name ("Booster box" -> "booster_box"), unique among `taken`. */
export function keyFrom(name: string, taken: readonly string[], fallback: string): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, 'x$1')
      .slice(0, 30) || fallback;
  let key = base;
  for (let i = 2; taken.includes(key); i++) key = `${base}_${i}`;
  return key;
}

const keys = (items: readonly { key: string }[] | undefined) => (items ?? []).map((x) => x.key);

/** The draft key of a new list (until the save names it): never a saved, retired or reserved one. */
export const newListKey = (saved: Taxonomy, draft: Taxonomy) =>
  keyFrom(
    '',
    [
      ...RESERVED_LIST_KEYS,
      ...keys(saved.lists),
      ...keys(draft.lists),
      ...retiredIn(saved.retired, 'list'),
    ],
    `list${draft.lists.filter((l) => !l.builtIn).length + 1}`,
  );

/** The draft key of a new value in `list`: never one its saved list had or had retired. */
export const newValueKey = (saved: Taxonomy, list: ConditionList) =>
  keyFrom(
    '',
    [
      ...keys(saved.lists.find((l) => l.key === list.key)?.values),
      ...keys(list.values),
      ...retiredIn(saved.retired, `value:${list.key}`),
    ],
    `value${list.values.length + 1}`,
  );

/** The draft key of a new category: never a saved or retired one. */
export const newCategoryKey = (saved: Taxonomy, draft: Taxonomy) =>
  keyFrom(
    '',
    [...keys(saved.categories), ...keys(draft.categories), ...retiredIn(saved.retired, 'category')],
    `category${draft.categories.length + 1}`,
  );

/** The draft key of a new kind in `category`: never one its saved category had or had retired. */
export const newKindKey = (
  saved: CategoryDef | undefined,
  category: CategoryDef,
  retired?: readonly RetiredKey[],
) =>
  keyFrom(
    '',
    [...keys(saved?.kinds), ...keys(category.kinds), ...retiredIn(retired, `kind:${category.key}`)],
    `kind${category.kinds.length + 1}`,
  );

/** The draft key of a new field in `category`: never a saved, retired or standard one. */
export const newFieldKey = (
  saved: CategoryDef | undefined,
  category: CategoryDef,
  retired?: readonly RetiredKey[],
) =>
  keyFrom(
    '',
    [
      ...keys(saved?.fields),
      ...keys(category.fields),
      ...STANDARD_FIELDS.map((s) => s.toLowerCase()),
      ...retiredIn(retired, `field:${category.key}`),
    ],
    `field${category.fields.length + 1}`,
  );

/** The draft key of a new choice of `field` in `category`: never one it had or had retired. */
export const newChoiceKey = (
  saved: FieldDef | undefined,
  field: FieldDef,
  retired?: readonly RetiredKey[],
  category?: string,
) =>
  keyFrom(
    '',
    [
      ...keys(saved?.choices),
      ...keys(field.choices),
      ...(category ? retiredIn(retired, `choice:${category}/${field.key}`) : []),
    ],
    `choice${(field.choices?.length ?? 0) + 1}`,
  );

/** The draft key of a new region in `category`: never a saved, retired or built-in one. */
export const newRegionKey = (
  saved: CategoryDef | undefined,
  category: CategoryDef,
  retired?: readonly RetiredKey[],
) =>
  keyFrom(
    '',
    [
      ...(saved?.regions ?? []),
      ...(category.regions ?? []),
      ...REGIONS,
      ...retiredIn(retired, `region:${category.key}`),
    ],
    `region${(category.regions?.length ?? 0) + 1}`,
  );

/**
 * Gives what is new since the last save keys made from its names (they show in plug-ins' buckets,
 * e.g. `watch_condition:unworn`), and points kinds and fields at the new keys. A new item named
 * like one removed in its scope (in this edit or an earlier save) gets the removed key back;
 * otherwise its key is none of the saved, retired or built-in ones.
 */
export function withNamedKeys(
  draft: Taxonomy,
  saved: Taxonomy,
  /** Built-in categories' and kinds' English names (`retireKeys`). */
  builtInName?: BuiltInName,
): Taxonomy {
  // Removed in an earlier save, or by this edit.
  const retired = retireKeys(saved, draft, builtInName);
  /**
   * One scope's keys: `used` are the ones given out in this pass (kept keys included up front, so
   * a key given back is never one a kept item still has); `blocked` the saved and retired ones.
   */
  const scope = (name: string, kept: readonly string[], blocked: readonly string[]) => {
    const used = [...kept];
    const all = [...blocked, ...retiredIn(retired, name)];
    return (itemName: string, fallback: string) => {
      const key =
        reclaimedKey(retired, name, itemName, used) ??
        keyFrom(itemName, [...used, ...all], fallback);
      used.push(key);
      return key;
    };
  };

  const oldLists = new Map(saved.lists.map((l) => [l.key, l]));
  const listKeys = new Map<string, string>();
  const keptLists = draft.lists.filter((l) => l.builtIn || oldLists.has(l.key)).map((l) => l.key);
  const listKey = scope('list', keptLists, [
    ...RESERVED_LIST_KEYS,
    ...saved.lists.map((l) => l.key),
  ]);
  const lists = draft.lists.map((l) => {
    if (l.builtIn) return l;
    const before = oldLists.get(l.key);
    const key = before ? l.key : listKey(keyName(l.names), l.key);
    listKeys.set(l.key, key);
    const isOld = (v: { key: string }) => !!before?.values.some((x) => x.key === v.key);
    const valueKey = scope(
      `value:${key}`,
      l.values.filter(isOld).map((v) => v.key),
      keys(before?.values),
    );
    const values = l.values.map((v) =>
      isOld(v) ? v : { ...v, key: valueKey(keyName(v.names), v.key) },
    );
    return { ...l, key, values };
  });

  const keptCategories = draft.categories
    .filter((c) => saved.categories.some((x) => x.key === c.key))
    .map((c) => c.key);
  const categoryKey = scope('category', keptCategories, keys(saved.categories));
  const categories = draft.categories.map((c) => {
    const before = saved.categories.find((x) => x.key === c.key);
    const key = before ? c.key : categoryKey(keyName(c.names), c.key);
    const kindKeys = new Map<string, string>();
    const isOldKind = (k: { key: string }) => !!before?.kinds.some((x) => x.key === k.key);
    const kindKey = scope(
      `kind:${key}`,
      c.kinds.filter(isOldKind).map((k) => k.key),
      keys(before?.kinds),
    );
    const kinds = c.kinds.map((k) => {
      const kk = isOldKind(k) ? k.key : kindKey(keyName(k.names), k.key);
      kindKeys.set(k.key, kk);
      return { ...k, key: kk, conditions: listKeys.get(k.conditions) ?? k.conditions };
    });
    const isOldField = (f: FieldDef) =>
      !!f.standard || !!before?.fields.some((x) => x.key === f.key);
    const standard = STANDARD_FIELDS.map((f) => f.toLowerCase());
    const fieldKey = scope(
      `field:${key}`,
      [...c.fields.filter(isOldField).map((f) => f.key), ...standard],
      keys(before?.fields),
    );
    const fields = c.fields.map((f) => {
      const fk = isOldField(f) ? f.key : fieldKey(keyName(f.names), f.key);
      const beforeField = before?.fields.find((x) => x.key === f.key);
      const isOldChoice = (ch: { key: string }) =>
        !!beforeField?.choices?.some((x) => x.key === ch.key);
      const choiceKey = scope(
        `choice:${key}/${fk}`,
        (f.choices ?? []).filter(isOldChoice).map((ch) => ch.key),
        keys(beforeField?.choices),
      );
      const choices = f.choices?.map((ch) =>
        isOldChoice(ch) ? ch : { ...ch, key: choiceKey(keyName(ch.names), ch.key) },
      );
      return {
        ...f,
        key: fk,
        ...(choices ? { choices } : {}),
        ...(f.kinds ? { kinds: f.kinds.map((k) => kindKeys.get(k) ?? k) } : {}),
      };
    });
    // New regions: keys from their names too (S10), their names moved along.
    const isOldRegion = (r: string) =>
      !!before?.regions?.includes(r) || (REGIONS as readonly string[]).includes(r);
    const regionKey = scope(
      `region:${key}`,
      [...(c.regions ?? []).filter(isOldRegion), ...REGIONS],
      before?.regions ?? [],
    );
    const regionNames: Record<string, Names> = {};
    const regions = c.regions?.map((r) => {
      const rk = isOldRegion(r) ? r : regionKey(keyName(c.regionNames?.[r]), r);
      if (c.regionNames?.[r]) regionNames[rk] = c.regionNames[r];
      return rk;
    });
    return {
      ...c,
      key,
      kinds,
      fields,
      ...(regions ? { regions } : {}),
      ...(Object.keys(regionNames).length ? { regionNames } : { regionNames: undefined }),
    };
  });
  return { categories, lists };
}
