import { createContext, useContext } from "react";
import { categoryLabel, setCategoryFilter, UNCATEGORIZED, useCategoryFilter } from "./categories";
import { HostMenu, type MenuEntry } from "./menu";

/**
 * True on a screen whose picker Paseo draws in its header (`HeaderActions`), so the pickers in the body stay out.
 * COMPAT(pluginHeaderActions): FSH hosts from fullstackhouse/paseo#413 with `addScreen({ HeaderActions })` pass the screen `headerActions: true`;
 * the npm SDK pin doesn't type it. Older hosts and workspace tabs leave it undefined and keep the picker in the body.
 * Remove the fallback after 2027-06-01.
 */
export const PickerInHeader = createContext(false);

/** The picker in the screen's header. */
export function HeaderCategoryPicker() {
  return <CategoryPicker inHeader />;
}

/**
 * Picks which sidebar project category the Asks screen shows, with the sidebar switcher's choices. Absent while there
 * are no categories, and on hosts without the host menu or the category hooks.
 */
export function CategoryPicker(props: { onChange?: () => void; inHeader?: boolean }) {
  const { categories, filter } = useCategoryFilter();
  const pickerInHeader = useContext(PickerInHeader);
  if (!HostMenu || categories.length === 0 || (pickerInHeader && !props.inHeader)) return null;
  const choose = (next: typeof filter) => () => {
    if (next === filter) return;
    setCategoryFilter(next);
    props.onChange?.();
  };
  const item = (id: string, value: typeof filter, label: string): MenuEntry => ({
    id,
    label,
    selected: value === filter,
    onSelect: choose(value),
  });
  const items: MenuEntry[] = [
    item("all", null, "All projects"),
    { id: "categories", separator: true },
    ...categories.map((category) => item(`category-${category.id}`, category.id, category.name)),
    item("uncategorized", UNCATEGORIZED, "Uncategorized"),
  ];
  const label = categoryLabel(filter, categories);
  return (
    <HostMenu
      items={items}
      compactMode="sheet"
      trigger={{ icon: "Folder", label, accessibilityLabel: `Project category: ${label}` }}
      testID="asks-category-filter"
    />
  );
}
