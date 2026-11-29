// denext/testing's in-memory DOM: `className`, `querySelector` / `querySelectorAll` over a CSS
// selector subset, `focus()` / `blur()` with `ownerDocument.activeElement`, and a click on a submit
// button submitting its form (a `submit` at the form with the button as `submitter`, skipped when
// the click was prevented) — as a browser does, so a component test can drive them.

import { assert, assertEquals, assertThrows } from "@std/assert";
import { useEffect, useRef, useState } from "denext";
import { h } from "denext/jsx-runtime";
import { fireEvent, render, userEvent } from "denext/testing";
import { DomDocument, type DomEl, fireEventOn } from "../src/testing/dom.ts";

// ---- className -------------------------------------------------------------------------------

Deno.test("className reads and writes the class attribute", async () => {
  const screen = await render(h("p", { className: "lead big" }, "x"));
  const p = screen.getByText("x");
  assertEquals(p.className, "lead big");
  (p as DomEl).className = "small";
  assertEquals(p.getAttribute("class"), "small");
  assertEquals((await render(h("i", null, "y"))).getByText("y").className, "");
});

// ---- querySelector / querySelectorAll ------------------------------------------------------

function tree(): DomEl {
  const doc = new DomDocument();
  const root = doc.createElement("div");
  root.innerHTML = `<form id="f" class="card wide">
      <label for="e">Email</label><input id="e" name="email" type="email" data-x="a-b">
      <input name="agree" type="checkbox" checked>
      <button type="submit" class="primary" disabled>Go</button>
      <p class="note">one</p><p class="note last">two</p><span></span>
    </form><svg><linearGradient id="g"/></svg>`;
  return root;
}

Deno.test("querySelector: type, id, class, attribute and compound selectors", () => {
  const root = tree();
  assertEquals(root.querySelector("form")?.getAttribute("id"), "f");
  assertEquals(root.querySelector("#e")?.getAttribute("name"), "email");
  assertEquals(root.querySelector(".card.wide")?.tagName, "FORM");
  assertEquals(root.querySelector("FORM.card")?.tagName, "FORM", "HTML types are case-blind");
  assertEquals(root.querySelector("input[type=email]")?.getAttribute("id"), "e");
  assertEquals(root.querySelector('[name="agree"]')?.getAttribute("type"), "checkbox");
  assertEquals(root.querySelector("[type='EMAIL' i]")?.getAttribute("id"), "e");
  assertEquals(root.querySelector("[data-x|=a]")?.getAttribute("id"), "e");
  assertEquals(root.querySelector("[class~=last]")?.textContent, "two");
  assertEquals(root.querySelector("[name^=agr]")?.getAttribute("type"), "checkbox");
  assertEquals(root.querySelector("[name$=ail]")?.getAttribute("id"), "e");
  assertEquals(root.querySelector("[name*=gre]")?.getAttribute("type"), "checkbox");
  assertEquals(root.querySelector("[name^='']"), null, "an empty prefix matches nothing");
  assertEquals(root.querySelector("linearGradient")?.getAttribute("id"), "g");
  assertEquals(root.querySelector("lineargradient"), null, "SVG types are case-sensitive");
  assertEquals(root.querySelector("#nope"), null);
  assertEquals(root.querySelector("*")?.tagName, "FORM");
});

Deno.test("querySelectorAll: combinators, lists, pseudo-classes, document order, self excluded", () => {
  const root = tree();
  const texts = (sel: string) => root.querySelectorAll(sel).map((el) => el.textContent);
  assertEquals(texts("form p"), ["one", "two"]);
  assertEquals(texts("form > p.note"), ["one", "two"]);
  assertEquals(texts("div > p"), [], "> is the direct parent only");
  assertEquals(texts("p + p"), ["two"]);
  assertEquals(texts("label ~ p"), ["one", "two"]);
  assertEquals(texts("button + p"), ["one"]);
  assertEquals(texts("p:not(.last)"), ["one"]);
  assertEquals(root.querySelectorAll("button, #e").map((el) => el.tagName), ["INPUT", "BUTTON"]);
  assertEquals(root.querySelectorAll(":checked").map((el) => el.getAttribute("name")), ["agree"]);
  assertEquals(root.querySelectorAll("button:disabled").length, 1);
  assertEquals(root.querySelectorAll("input:enabled").length, 2);
  assertEquals(root.querySelectorAll("span:empty").length, 1);
  assertEquals(root.querySelector("form > :first-child")?.tagName, "LABEL");
  assertEquals(root.querySelector("form > :last-child")?.tagName, "SPAN");
  assertEquals(root.querySelector("svg > :only-child")?.localName, "linearGradient");
  const form = root.querySelector("form")!;
  assertEquals(form.querySelector("form"), null, "the element itself is not a descendant");
  assertEquals(form.querySelector("div form"), null);
  assertEquals(form.querySelector("div p")?.textContent, "one", "ancestors take part in matching");
});

Deno.test("querySelector: a selector outside the subset is a SyntaxError DOMException", () => {
  const root = tree();
  for (const bad of ["", "p:hover", "p >", "[name", "p,,a", ".", "#", "a b)", "[a='x"]) {
    const err = assertThrows(() => root.querySelector(bad), DOMException);
    assertEquals((err as DOMException).name, "SyntaxError", bad);
  }
});

Deno.test("querySelector reaches a rendered component's markup (and an option's :checked)", async () => {
  const screen = await render(
    h(
      "section",
      null,
      h(
        "select",
        { value: "b", onChange: () => {} },
        h("option", { value: "a" }),
        h("option", {
          value: "b",
        }),
      ),
      h("ul", null, h("li", { className: "on" }, "1"), h("li", null, "2")),
    ),
  );
  assertEquals(screen.container.querySelector("li.on")?.textContent, "1");
  assertEquals(screen.container.querySelectorAll("section li").length, 2);
  assertEquals(screen.container.querySelector("option:checked")?.getAttribute("value"), "b");
});

// ---- focus() / blur() / activeElement ---------------------------------------------------

Deno.test("focus(): moves activeElement and fires blur/focusout then focus/focusin", async () => {
  const log: string[] = [];
  const field = (name: string) =>
    h("input", {
      "aria-label": name,
      onFocus: () => log.push(`focus:${name}`),
      onBlur: () => log.push(`blur:${name}`),
    });
  const screen = await render(h("div", null, field("a"), field("b")));
  const [a, b] = screen.getAllByRole("textbox");
  assertEquals(a.ownerDocument?.activeElement, null);
  await screen.act(() => a.focus());
  assertEquals(a.ownerDocument?.activeElement, a);
  await screen.act(() => a.focus());
  assertEquals(log, ["focus:a"], "focusing the focused element fires nothing");
  await screen.act(() => b.focus());
  assertEquals(a.ownerDocument?.activeElement, b);
  assertEquals(log, ["focus:a", "blur:a", "focus:b"]);
  await screen.act(() => a.blur());
  assertEquals(log.length, 3, "blur() of an unfocused element does nothing");
  await screen.act(() => b.blur());
  assertEquals(b.ownerDocument?.activeElement, null);
  assertEquals(log.at(-1), "blur:b");
});

Deno.test("focus(): only focusable elements take focus", async () => {
  const screen = await render(
    h(
      "div",
      null,
      h("p", null, "text"),
      h("p", { tabIndex: 0 }, "tabbable"),
      h("a", null, "no href"),
      h("a", { href: "/x" }, "link"),
      h("button", { disabled: true }, "off"),
      h("input", { type: "hidden", "data-testid": "hidden" }),
      h("div", { contentEditable: true }, "editable"),
    ),
  );
  const doc = screen.container.ownerDocument!;
  const tries: Array<[string, boolean]> = [
    ["text", false],
    ["tabbable", true],
    ["no href", false],
    ["link", true],
    ["off", false],
    ["editable", true],
  ];
  for (const [text, takes] of tries) {
    const el = screen.getByText(text);
    await screen.act(() => el.focus());
    assertEquals(doc.activeElement === el, takes, text);
  }
  const hidden = screen.getByTestId("hidden");
  await screen.act(() => hidden.focus());
  assert(doc.activeElement !== hidden);
});

Deno.test("focus(): a component focusing a ref in an effect is the activeElement", async () => {
  function AutoFocus() {
    const ref = useRef<{ focus(): void } | null>(null);
    useEffect(() => ref.current?.focus(), []);
    return h("input", { ref, "aria-label": "q" });
  }
  const screen = await render(h(AutoFocus, null));
  assertEquals(screen.container.ownerDocument?.activeElement, screen.getByRole("textbox"));
});

Deno.test("userEvent.click focuses a focusable element (blurring the previous one)", async () => {
  const log: string[] = [];
  const screen = await render(
    h(
      "div",
      null,
      h("input", { "aria-label": "a", onBlur: () => log.push("blur:a") }),
      h("button", { type: "button", onFocus: () => log.push("focus:btn") }, "b"),
      h("span", { onFocus: () => log.push("focus:span") }, "s"),
    ),
  );
  const input = screen.getByRole("textbox");
  await userEvent.click(input);
  assertEquals(input.ownerDocument?.activeElement, input);
  await userEvent.click(screen.getByRole("button"));
  assertEquals(log, ["blur:a", "focus:btn"]);
  // A non-focusable element keeps the focus events it always got, and focus stays put.
  await userEvent.click(screen.getByText("s"));
  assertEquals(log.at(-1), "focus:span");
  assertEquals(input.ownerDocument?.activeElement, screen.getByRole("button"));
});

// ---- a click on a submit button submits its form ------------------------------------------

/** A form whose submits are logged with their submitter's text. */
function LoggedForm(
  { log, children, id }: { log: string[]; children?: unknown; id?: string },
) {
  return h(
    "form",
    {
      id,
      onSubmit: (e: { preventDefault(): void; nativeEvent?: { submitter?: DomEl } }) => {
        e.preventDefault();
        const submitter = e.nativeEvent?.submitter ??
          (e as unknown as { submitter?: DomEl }).submitter;
        log.push(`submit:${submitter?.textContent || submitter?.getAttribute("value")}`);
      },
    },
    children as never,
  );
}

Deno.test("click on a submit button fires submit at its form with the submitter", async () => {
  const log: string[] = [];
  const screen = await render(
    h(
      LoggedForm,
      { log },
      h("input", { "aria-label": "q" }),
      h("button", null, "default"),
      h("button", { type: "submit" }, "save"),
      h("button", { type: "button" }, "plain"),
      h("button", { type: "reset" }, "reset"),
      h("button", { type: "submit", disabled: true }, "off"),
      h("input", { type: "submit", value: "send" }),
    ),
  );
  await fireEvent.click(screen.getByRole("button", { name: "default" }));
  await userEvent.click(screen.getByRole("button", { name: "save" }));
  await fireEvent.click(screen.getByRole("button", { name: "plain" }));
  await fireEvent.click(screen.getByRole("button", { name: "reset" }));
  await fireEvent.click(screen.getByRole("button", { name: "off" }));
  await fireEvent.click(screen.container.querySelector("input[type=submit]")!);
  await fireEvent.click(screen.getByRole("textbox"));
  assertEquals(log, ["submit:default", "submit:save", "submit:send"]);
});

Deno.test("click on a submit button: a prevented click submits nothing; a click inside one submits", async () => {
  const log: string[] = [];
  const screen = await render(
    h(
      LoggedForm,
      { log },
      h("button", { onClick: (e: { preventDefault(): void }) => e.preventDefault() }, "guarded"),
      h("button", null, h("b", null, "inner")),
    ),
  );
  await fireEvent.click(screen.getByRole("button", { name: "guarded" }));
  assertEquals(log, [], "the click's default action was prevented");
  await fireEvent.click(screen.getByText("inner"));
  assertEquals(log, ["submit:inner"]);
});

Deno.test("click on a submit button outside its form submits the form its `form` attribute names", async () => {
  const log: string[] = [];
  const outside: string[] = [];
  const screen = await render(
    h(
      "div",
      null,
      h(LoggedForm, { log, id: "checkout" }, h("input", { "aria-label": "q" })),
      h(LoggedForm, { log: outside }, h("button", { form: "checkout" }, "pay")),
      h("button", { form: "missing" }, "lost"),
      h("button", null, "formless"),
    ),
  );
  await fireEvent.click(screen.getByRole("button", { name: "pay" }));
  await fireEvent.click(screen.getByRole("button", { name: "lost" }));
  await fireEvent.click(screen.getByRole("button", { name: "formless" }));
  assertEquals(log, ["submit:pay"]);
  assertEquals(outside, [], "the form attribute wins over the enclosing form");
});

Deno.test("click on a submit button drives a form's state like a browser (a counter form)", async () => {
  function Counter() {
    const [n, setN] = useState(0);
    return h(
      "form",
      {
        onSubmit: (e: { preventDefault(): void }) => {
          e.preventDefault();
          setN((x) => x + 1);
        },
      },
      h("output", null, String(n)),
      h("button", null, "add"),
    );
  }
  const screen = await render(h(Counter, null));
  await userEvent.click(screen.getByRole("button"));
  await userEvent.click(screen.getByRole("button"));
  assertEquals(screen.container.querySelector("output")?.textContent, "2");
});

Deno.test("fireEventOn returns the event, defaultPrevented included", () => {
  const doc = new DomDocument();
  const el = doc.createElement("a");
  el.addEventListener("click", (e) => e.preventDefault());
  assertEquals(fireEventOn(el, "click").defaultPrevented, true);
  assertEquals(fireEventOn(el, "keydown").defaultPrevented, false);
});

Deno.test("fireEventOn: a denext handler's preventDefault() outlives the delegated dispatch", async () => {
  const seen: boolean[] = [];
  const screen = await render(
    h("a", {
      href: "/x",
      onClick: (e: { preventDefault(): void; isDefaultPrevented(): boolean }) => {
        e.preventDefault();
        seen.push(e.isDefaultPrevented());
      },
    }, "go"),
  );
  let event: { defaultPrevented: boolean } | undefined;
  await screen.act(() => {
    event = fireEventOn(screen.getByText("go") as DomEl, "click");
  });
  assertEquals(seen, [true], "prevented inside the handler");
  assertEquals(event?.defaultPrevented, true, "and still prevented once the dispatch is over");
});
