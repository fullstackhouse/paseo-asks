/**
 * Data shared by every copy of this plugin in one app. Paseo evaluates the plugin once per host, and again whenever a
 * host's connection is replaced or the plugin updates, so module state is neither shared nor lasting.
 *
 * Only plain data goes here (never clients or class instances): each copy brings its own code. Copies of different
 * versions may run side by side, so give `name` a new version whenever the data's shape or meaning changes; those
 * copies then keep apart.
 */
export function appShared<T extends object>(name: string, create: () => T): T {
  const root = globalThis as unknown as Record<symbol, T | undefined>;
  return (root[Symbol.for(`paseo-asks.${name}`)] ??= create());
}
