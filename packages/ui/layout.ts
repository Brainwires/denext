// The document shell every `denext ui` page is served in — the first view flipped to a component.
//
// It lives in its own module, not in `html.ts`, so the import graph stays one-way: `html.ts`
// (whose `panelResponder` renders full pages) imports this module, and this module imports only
// the view substrate (`view.ts`) — never `html.ts`. That is why the two asset paths the shell
// links to are declared here: `routes.ts` imports them from here to serve them.

import { Fragment, h } from "@denext/denext/jsx-runtime";
import type { VNode } from "@denext/denext/ui-host";
import type { RawHtml } from "@denext/denext/ui-kit";
import { Raw } from "@denext/denext/ui-host";

/** The same-origin stylesheet path (also the route that serves it). */
export const UI_CSS_PATH = "/_ui/ui.css";

/** The same-origin client-module path (also the route that serves it). */
export const UI_JS_PATH = "/_ui/ui.js";

/**
 * The id of the narrow-layout navigation toggle.
 *
 * Exported because `ui.js` unchecks it after a panel swap, and a second spelling of an id is a
 * drawer that silently stops closing.
 */
export const NAV_TOGGLE_ID = "nav-toggle";

/**
 * The suffix every UI document title carries. Exported because `ui.js` swaps panels without a
 * navigation and has to set `document.title` itself — one spelling, used by the shell and by the
 * header the fragment response carries, so the two can never drift apart.
 */
export const UI_TITLE_SUFFIX = " · denext ui";

/** One item of the UI's navigation. */
export interface NavItem {
  /** The path it links to. */
  readonly href: string;
  /** The label. */
  readonly label: string;
}

/**
 * One run of navigation items, optionally under a heading.
 *
 * The heading is a plain `<span>`, never a link or a button: the UI ships no inline script, so
 * there is nothing to collapse and nothing for a heading to do. It names a group of destinations
 * and that is all.
 */
export interface NavSection {
  /** The heading, or absent for an unlabelled run of items. */
  readonly label?: string;
  /** The items, in order. */
  readonly items: readonly NavItem[];
}

/** Inputs to {@linkcode layout}. */
export interface LayoutOptions {
  /** The document title (also the page heading). */
  readonly title: string;
  /** The navigation to render, in sections. */
  readonly nav: readonly NavSection[];
  /** The page body (already-safe markup). */
  readonly body: RawHtml;
  /** The session CSRF token, published to `ui.js` as a `<meta>`. */
  readonly csrf: string;
  /** The nav href to mark current. */
  readonly active?: string;
  /** `--read-only`: every write is refused. Shown in the sidebar, not just on Overview. */
  readonly readOnly?: boolean;
  /** `--offline`: nothing the UI starts reaches the network. */
  readonly offline?: boolean;
  /** Served as the stack's dashboard: its own name, and a sign-out button. */
  readonly dashboard?: boolean;
  /**
   * Reload the page every this many seconds with scripting off (a `<noscript>` meta refresh, so
   * `ui.js`, which swaps the panel in place instead, is never interrupted by it).
   */
  readonly refresh?: number;
}

/** Where the dashboard's sign-out posts (its server answers it; see `dashboard.ts`). */
const DASHBOARD_LOGOUT_PATH = "/logout";

/**
 * The full HTML document every UI page is served as: one same-origin stylesheet, one
 * same-origin module, no inline script — clean under `script-src 'self'; style-src 'self'`.
 * Render it through `renderPage` (or `renderView`), which strips {@linkcode Raw}'s wrapper.
 *
 * @param options Title, navigation, body, CSRF token and the active nav entry.
 * @returns The document's element tree (the doctype included).
 */
export function layout(options: LayoutOptions): VNode {
  return h(
    Fragment,
    null,
    h(Raw, { html: "<!doctype html>" }),
    h(
      "html",
      { lang: "en" },
      h(
        "head",
        null,
        h("meta", { charset: "utf-8" }),
        h("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
        h("meta", { name: "denext-csrf", content: options.csrf }),
        // The dashboard routes no `/_ui/events` stream: ui.js must not open one.
        options.dashboard ? h("meta", { name: "denext-events", content: "off" }) : null,
        h("title", null, options.title, UI_TITLE_SUFFIX),
        options.refresh && options.refresh > 0
          ? h(
            "noscript",
            null,
            h("meta", { "http-equiv": "refresh", content: String(Math.trunc(options.refresh)) }),
          )
          : null,
        h("link", { rel: "stylesheet", href: UI_CSS_PATH }),
      ),
      h(
        "body",
        null,
        // The narrow-layout navigation toggle. A real checkbox, not a scripted button: this UI
        // ships no inline script and guarantees the JavaScript-off path, and a hamburger that
        // needed JavaScript to open would be a navigation you could not reach without it. It
        // sits BEFORE the sidebar so the stylesheet can reach the drawer as its sibling, and it
        // is hidden from view but not from the keyboard.
        h("input", {
          type: "checkbox",
          id: NAV_TOGGLE_ID,
          class: "nav-toggle",
          "aria-label": "Navigation",
        }),
        h(
          "aside",
          { class: "sidebar" },
          h("span", { class: "brand" }, options.dashboard ? "denext dashboard" : "denext ui"),
          // The visible affordance. Decorative to a screen reader, which is handed the checkbox
          // above instead — one control, announced once, carrying its own open/closed state.
          h(
            "label",
            { for: NAV_TOGGLE_ID, class: "nav-burger", "aria-hidden": "true" },
            "\u2630",
          ),
          h(
            "nav",
            null,
            options.nav.map((section, index) => navSection(section, index, options.active)),
          ),
          modeFooter(options),
          options.dashboard ? signOut(options.csrf) : null,
        ),
        h("main", { id: "main" }, h(Raw, { html: options.body })),
        h("script", { type: "module", src: UI_JS_PATH }),
      ),
    ),
  );
}

/**
 * The modes that change what every panel will do, pinned to the bottom of the sidebar.
 *
 * `--read-only` was only ever announced on the Overview, so on any other panel a refused
 * write looked like a bug rather than the mode it is. A mode belongs in the shell. Nothing
 * renders when neither is on: the UI does not invent status it does not have.
 *
 * The badge spans are spelled out rather than imported from `components.ts`, because this
 * module deliberately imports only the view substrate (see the header) — two spans are a
 * smaller price than a new edge in that graph.
 *
 * @param options The layout inputs.
 * @returns The footer, or `null` when no mode is active.
 */
function modeFooter(options: LayoutOptions): VNode | null {
  const modes: VNode[] = [];
  if (options.readOnly) modes.push(h("span", { key: "ro", class: "badge warn" }, "read-only"));
  if (options.offline) modes.push(h("span", { key: "off", class: "badge info" }, "offline"));
  return modes.length === 0 ? null : h("p", { class: "mode" }, modes);
}

/**
 * The dashboard's sign-out: a POST carrying the session's CSRF token (a GET could be triggered by
 * any page that links here).
 *
 * @param csrf The session's CSRF token.
 * @returns The form.
 */
function signOut(csrf: string): VNode {
  return h(
    "form",
    { method: "post", action: DASHBOARD_LOGOUT_PATH, class: "sign-out" },
    h("input", { type: "hidden", name: "_csrf", value: csrf }),
    h("button", { type: "submit" }, "Sign out"),
  );
}

/**
 * One section of the navigation: its heading, when it has one, then its links.
 *
 * The links stay bare anchors in one flat `<nav>` rather than gaining a wrapper per section — a
 * heading is a label for the run that follows it, not a container, and the flat shape is what
 * keeps every link addressable the same way.
 *
 * @param section The section.
 * @param index Its position, used only as the render key.
 * @param active The href to mark current.
 * @returns The heading and links.
 */
function navSection(section: NavSection, index: number, active: string | undefined): VNode {
  return h(
    Fragment,
    { key: index },
    section.label === undefined ? null : h("span", { class: "nav-section" }, section.label),
    section.items.map((item) => navLink(item, active, section.label !== undefined)),
  );
}

/**
 * One navigation link, marked `aria-current="page"` when it is the active entry.
 *
 * An item under a heading is indented by a class rather than by a wrapper element: the nav is one
 * flat run, so `.nav-section ~ a` would also catch the unlabelled items further down. The anchor
 * stays bare either way.
 */
function navLink(item: NavItem, active: string | undefined, nested: boolean): VNode {
  const current = item.href === active ? "page" : undefined;
  return h("a", {
    key: item.href,
    href: item.href,
    class: nested ? "nested" : undefined,
    "aria-current": current,
  }, item.label);
}
