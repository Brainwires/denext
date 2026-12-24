// Real-browser E2E for SPA mode's `client:*` deferred mounts (fixtures/spa-islands): the
// production build splits each deferred component into its own chunk, and in the browser each
// one's module loads, and the component mounts, only when its trigger fires — `client:idle`
// once the page is idle, `client:media` when its query matches, `client:visible` when its
// placeholder scrolls near the viewport, `client:interaction` on the first click on its
// `client:placeholder` — while the rest of the app is interactive from the start. A member tag
// (`<Widgets.Gauge client:visible />`) and a component whose module exports a `hydrate` default
// (`<Stamp />`, no directive) are deferred the same way.
//
// Opt-in: run with `deno task test:e2e`.

import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { buildAndServe, collectConsoleErrors, launchBrowser, pollFor } from "./harness.ts";

const FIXTURE = fromFileUrl(new URL("./fixtures/spa-islands", import.meta.url));

const exists = (id: string) => `!!document.querySelector('[data-testid="${id}"]')`;
const loaded = (name: string) => `!!(window.__loaded && window.__loaded.${name})`;

Deno.test({
  name: "e2e: SPA client:* directives defer each component's chunk and mount to its trigger",
}, async (t) => {
  const server = await buildAndServe(FIXTURE);
  const browser = await launchBrowser();
  try {
    await t.step("the build splits every deferred component off the entry", async () => {
      const client = join(FIXTURE, ".denext", "client");
      const entry = await Deno.readTextFile(join(client, "index.js")).catch(() => "");
      const files: string[] = [];
      for await (const e of Deno.readDir(client)) if (e.name.endsWith(".js")) files.push(e.name);
      for (const name of ["chart", "panel", "wide", "later", "widgets", "stamp"]) {
        const marker = `__loaded.${name}`;
        assert(!entry.includes(marker), `${name} is not in index.js`);
        let found = false;
        for (const f of files) {
          if ((await Deno.readTextFile(join(client, f))).includes(marker)) found = true;
        }
        assert(found, `${name} has a chunk of its own`);
      }
    });

    const page = await browser.newPage();
    const errors = collectConsoleErrors(page);
    await page.goto(server.origin + "/");

    await t.step("the app is interactive before any deferred component mounts", async () => {
      await pollFor(page, exists("counter"));
      await page.evaluate(`document.querySelector('[data-testid="counter"]').click()`);
      await pollFor(
        page,
        `document.querySelector('[data-testid="counter"]').textContent === 'count 1'`,
      );
      assertEquals(await page.evaluate(loaded("chart")), false, "the chart's chunk waits");
      assertEquals(await page.evaluate(exists("chart")), false);
      assertEquals(await page.evaluate(loaded("panel")), false, "the panel's chunk waits");
      assertEquals(await page.evaluate(exists("panel")), false);
      assertEquals(await page.evaluate(loaded("widgets")), false, "the member tag's chunk waits");
      assertEquals(await page.evaluate(loaded("stamp")), false, "the module default's chunk waits");
    });

    await t.step("client:idle and client:media (matching) mount on their own", async () => {
      await pollFor(page, exists("later"));
      await pollFor(page, exists("wide"));
      assertEquals(await page.evaluate(exists("chart")), false, "the far chart still waits");
    });

    await t.step("client:visible mounts when its placeholder nears the viewport", async () => {
      await page.evaluate(`window.scrollTo(0, document.body.scrollHeight)`);
      await pollFor(page, exists("chart"));
      assert(await page.evaluate(loaded("chart")));
      const text = await page.evaluate(
        `document.querySelector('[data-testid="chart"]').textContent`,
      ) as string;
      assert(text.includes("sales") && text.includes("1"), `props pass through: ${text}`);
      // The member tag and the module-level default, below it, mount on the same scroll.
      await pollFor(page, exists("gauge"));
      await pollFor(page, exists("stamp"));
      assert(await page.evaluate(loaded("widgets")) && await page.evaluate(loaded("stamp")));
    });

    await t.step("client:interaction mounts on the first click on its placeholder", async () => {
      assertEquals(await page.evaluate(exists("panel")), false);
      await page.evaluate(`window.scrollTo(0, 0)`);
      // Wait for the scroll back from the 3000px spacer to commit so the placeholder button is
      // back inside the viewport before reading its coordinates and clicking it.
      await pollFor(
        page,
        `(() => { const el = document.querySelector('[data-testid="open"]'); if (!el) return false; ` +
          `const r = el.getBoundingClientRect(); ` +
          `return window.scrollY === 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight; })()`,
      );
      await page.evaluate(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
      );
      // A real (trusted) click at a human pace: pointerdown, mousedown, focus, then — once the
      // component's chunk has loaded — pointerup, mouseup, click. The mount waits for
      // the release, so the click lands on the placeholder and is replayed.
      const open = await page.$('[data-testid="open"]');
      assert(open);
      const box = JSON.parse(
        await page.evaluate(
          `JSON.stringify(document.querySelector('[data-testid="open"]').getBoundingClientRect())`,
        ) as string,
      ) as { x: number; y: number; width: number; height: number };
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      // The press loads the chunk; once it has run, the mount still waits for the release.
      await pollFor(page, loaded("panel"));
      assertEquals(await page.evaluate(exists("panel")), false, "held: not mounted mid-press");
      await page.mouse.up();
      await pollFor(page, exists("panel"));
      assertEquals(await page.evaluate(exists("open")), false, "the placeholder is gone");
    });

    await t.step("the click that mounted it is replayed on the mounted component", async () => {
      await pollFor(
        page,
        `document.querySelector('[data-testid="panel-btn"]').textContent === 'clicked 1'`,
      );
      assertEquals(
        await page.evaluate(`document.activeElement?.dataset?.testid ?? null`),
        "panel-btn",
        "the focus moved to the element in the placeholder's position",
      );
    });

    await t.step("no console errors", () => {
      assertEquals(errors, []);
    });
  } finally {
    await browser.close();
    await server.close();
  }
});
