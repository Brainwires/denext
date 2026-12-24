// Decide whether a page route needs a client hydration bundle — so a fully
// static route can ship ZERO JavaScript (no entry, no runtime, no hydration
// script). A route is "static" when nothing in its client tree is interactive:
// no state/effect/ref/context hooks, no DOM event handlers, and no ssr:false
// `dynamic()` island. Plain `<Link>`/anchor navigation does NOT count — it works
// without JS (and a soft client navigation INTO a static page, from an
// interactive one, still works because the source page's runtime drives the DOM).
//
// The check is deliberately CONSERVATIVE. It scans the route's whole transitive
// LOCAL import graph (so interactivity inside an imported component is caught),
// and errs toward hydrating on ANY signal — or ANY uncertainty (an unreadable
// module, a failed crawl). A false "interactive" only ships a tiny unnecessary
// bundle; a false "static" would ship a broken, non-interactive page.

import type { PageRoute, RouteManifest } from "../router/manifest.ts";
import { crawlLocalModules, denoInfoGraph, isFrameworkSource } from "./module-graph.ts";
import { routeSourceFiles } from "./bundle.ts";
import { sourceMayContainJsx, stripLiteralsAndComments } from "./server-only-scan.ts";

/**
 * Source tokens that require the client runtime. Note `useMemo`/`useCallback`/
 * `useId` are intentionally absent — they are pure and run only during render, so
 * a page using just those still needs no hydration. `<Link>` is absent too (it is
 * a plain anchor without JS).
 */
const INTERACTIVITY = new RegExp(
  [
    // State / effect / ref / context / concurrent hooks.
    "\\buse(State|Reducer|Effect|LayoutEffect|Ref|Context|Transition|DeferredValue|" +
    "SyncExternalStore|Optimistic|ActionState|FormStatus|ImperativeHandle|ErrorBoundary)\\b",
    // A JSX event-handler prop: onClick=, onInput=, onSubmit=, … — not a variable or a member
    // of that name (`const onError = …`, `this.onError = …`, `x.onLoad === y`: a database
    // driver's own code, which a server-only route reaches through its npm imports).
    "(?<!\\b(?:const|let|var)\\s+|\\.\\s*)\\bon[A-Z][A-Za-z]*\\s*=(?!=)",
    // Imperative navigation and ssr:false lazy islands.
    "\\b(useRouter|navigate|prefetch|dynamic)\\s*\\(",
    // Interactive Remix (denext/remix) hooks — action submission, navigation
    // state, fetchers, revalidation, deferred values — each backed by client
    // state/subscription, so a route using one must hydrate. The framework
    // modules that DEFINE them are excluded from the crawl (they would flag every
    // route), so these names are matched only where an app module uses them. The
    // read-only hooks (useLoaderData/useParams/useMatches/useLocation) are pure
    // server-renderable reads and intentionally absent.
    "\\buse(ActionData|Navigation|Navigate|Fetchers?|Submit|Revalidator|AsyncValue|AsyncError|Blocker)\\b",
    // Interactive Remix components: <Form> (submits / soft search-nav) and
    // <Await> (client-resolved deferred data).
    "<(Form|Await)\\b",
  ].join("|"),
);

/** Options for {@linkcode routeNeedsHydration}. */
export interface HydrationCheckOptions {
  /**
   * Read a module's source (defaults to `Deno.readTextFile`). Injectable for tests.
   */
  readFile?: (path: string) => Promise<string>;
  /**
   * Crawl the transitive local import graph of the given roots (defaults to
   * {@linkcode crawlLocalModules}). Injectable for tests.
   */
  crawl?: (roots: string[]) => Promise<string[]>;
}

/** Bounded concurrency for file reads during batch hydration classification. */
const HYDRATION_READ_CONCURRENCY = 32;

/** Simple FIFO concurrency gate for bounding parallel file reads. */
function createConcurrencyGate(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((r) => waiters.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

/** Check whether a single module file shows any interactivity signal (fail-safe on read error). */
async function checkFileInteractive(
  file: string,
  readFile: (path: string) => Promise<string>,
): Promise<boolean> {
  let src: string;
  try {
    src = await readFile(file);
  } catch {
    return true; // couldn't read a module → hydrate to be safe
  }
  // Scan code only — a token inside a string/comment (e.g. a `<Code>` sample on
  // a docs page), or in JSX prose, is not real interactivity and must not force hydration.
  const code = stripLiteralsAndComments(src, { jsx: sourceMayContainJsx(file) });
  return INTERACTIVITY.test(code);
}

/** Resolve the local module set of `roots`, or `null` when the crawl fails (fail-safe → hydrate). */
async function crawlRouteFiles(
  roots: string[],
  crawl?: (roots: string[]) => Promise<string[]>,
): Promise<string[] | null> {
  try {
    const graph = crawl
      ? await crawl(roots)
      // Exclude framework internals (`src/`, `packages/`, the root barrels): they DEFINE
      // the hooks, so scanning them would flag every route. Only the framework SOURCE is
      // excluded, not everything under the repo root — an app that lives inside the
      // framework checkout (site, examples/*) still has its own modules scanned.
      : await crawlLocalModules(roots, { exclude: isFrameworkSource });
    return [...new Set([...roots, ...graph])];
  } catch {
    return null;
  }
}

/**
 * Does `route` need a client hydration bundle, or can it ship as pure server-
 * rendered HTML with no JavaScript? Returns `true` (needs hydration) if any
 * module in its client tree shows an interactivity signal, or if the graph cannot
 * be crawled/read (fail safe).
 *
 * @param route The page route to classify.
 * @param opts Injectable file reader / crawler (for tests).
 * @returns `true` if the route must hydrate; `false` if it is provably static.
 */
export async function routeNeedsHydration(
  route: PageRoute,
  opts: HydrationCheckOptions = {},
): Promise<boolean> {
  const readFile = opts.readFile ?? Deno.readTextFile;
  const roots = routeSourceFiles(route);
  if (roots.length === 0) return false; // nothing in the tree → nothing to hydrate
  const files = await crawlRouteFiles(roots, opts.crawl);
  if (!files) return true; // couldn't determine the graph → hydrate to be safe
  for (const file of files) {
    if (await checkFileInteractive(file, readFile)) return true;
  }
  return false; // provably static
}

/**
 * Batch-classify a list of routes in a single memoized pass: primes the union `deno info`
 * graph once (unless a custom `crawl` is provided), memoizes per-file interactivity checks
 * (`Map<string, Promise<boolean>>`) with bounded concurrency so shared layouts and components
 * are read and stripped at most once across all routes, and returns the set of routes that
 * need client hydration.
 *
 * @param routes The page routes to classify.
 * @param opts Injectable file reader / crawler (for tests).
 * @returns The subset of `routes` that need client hydration.
 */
export async function classifyHydrationRoutes(
  routes: readonly PageRoute[],
  opts: HydrationCheckOptions = {},
): Promise<Set<PageRoute>> {
  const hydrated = new Set<PageRoute>();
  if (routes.length === 0) return hydrated;
  const readFile = opts.readFile ?? Deno.readTextFile;
  const routeRoots = routes.map((route) => ({ route, roots: routeSourceFiles(route) }));
  if (!opts.crawl) {
    const union = [...new Set(routeRoots.flatMap((r) => r.roots))];
    if (union.length > 0) await denoInfoGraph(union).catch(() => null);
  }
  const gate = createConcurrencyGate(HYDRATION_READ_CONCURRENCY);
  const fileCache = new Map<string, Promise<boolean>>();
  const fileInteractive = (file: string): Promise<boolean> => {
    let pending = fileCache.get(file);
    if (!pending) {
      pending = gate(() => checkFileInteractive(file, readFile));
      fileCache.set(file, pending);
    }
    return pending;
  };
  await Promise.all(
    routeRoots.map(async ({ route, roots }) => {
      if (roots.length === 0) return;
      const files = await crawlRouteFiles(roots, opts.crawl);
      if (!files) {
        hydrated.add(route);
        return;
      }
      for (const file of files) {
        if (await fileInteractive(file)) {
          hydrated.add(route);
          return;
        }
      }
    }),
  );
  return hydrated;
}

/** Per-manifest cache so `clientTransforms` and `partitionRoutes` classify routes only once. */
const manifestHydrationCache = new WeakMap<
  RouteManifest,
  { flightRoutes: ReadonlySet<string>; result: Promise<Set<PageRoute>> }
>();

/**
 * Classify every non-Flight page route in `manifest` once and memoize the result on the
 * manifest object so build stages (`clientTransforms` and `partitionRoutes`) share a single
 * pass without re-crawling or re-scanning files.
 *
 * @param manifest The scanned route manifest for the build.
 * @param flightRoutes Route paths handled by the Flight pipeline (excluded from whole-route hydration).
 * @returns The non-Flight routes that need a hydration bundle.
 */
export function hydratedRoutesForManifest(
  manifest: RouteManifest,
  flightRoutes: ReadonlySet<string>,
): Promise<Set<PageRoute>> {
  const cached = manifestHydrationCache.get(manifest);
  if (cached && cached.flightRoutes === flightRoutes) return cached.result;
  const candidates = manifest.pages.filter((r) => !flightRoutes.has(r.routePath));
  const result = classifyHydrationRoutes(candidates);
  manifestHydrationCache.set(manifest, { flightRoutes, result });
  return result;
}
