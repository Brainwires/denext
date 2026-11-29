// A `ReactNode` value is a JSX child wherever denext JSX takes children: on an intrinsic
// element, a `<>` / `<Fragment>`, `<Suspense>` (children and `fallback`) and a component whose
// props use denext's own `VNodeChildren`. React's `ReactNode` includes `Iterable<ReactNode>` and
// `Promise<ReactNode>`, which `VNodeChildren` used to refuse (TS2322 on `<Fragment>{node}`). The
// widening stops at what React accepts: a plain object, a function and a symbol are still errors
// (each `@ts-expect-error` below fails the check if it goes unused). Checked with `deno check`
// against the checkout's own types, through the `denext` and the compat `react` specifiers.

import { assertEquals } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { quietDeno } from "./helpers/quiet-deno.ts";

const ROOT = new URL("../", import.meta.url);
const at = (p: string) => new URL(p, ROOT).href;

const ACCEPTED = `import type { ReactNode as DenextNode, VNodeChildren } from "denext";
import type { ReactNode } from "react";
import { Fragment, Suspense } from "denext";

declare const node: ReactNode;
declare const own: DenextNode;
declare const list: Iterable<ReactNode>;

function Card(props: { title: VNodeChildren; children?: VNodeChildren }) {
  return <section><h2>{props.title}</h2>{props.children}</section>;
}

export const intrinsic = <div>{node}</div>;
export const mixed = <span>a{node}b{own}</span>;
export const shorthand = <>{node}</>;
export const fragment = <Fragment key="k">{node}</Fragment>;
export const suspense = <Suspense fallback={node}>{node}</Suspense>;
export const component = <Card title={node}>{own}</Card>;
export const iterable = <Fragment>{list}</Fragment>;
export const array = <Card title={[node, "x", 1]}>{[node, own]}</Card>;
export const children: VNodeChildren = node;
`;

const REFUSED = `import { Fragment, Suspense, type VNodeChildren } from "denext";

function Card(props: { children?: VNodeChildren }) {
  return <section>{props.children}</section>;
}

// @ts-expect-error a plain object is not a child
export const object = <Fragment>{{ a: 1 }}</Fragment>;
// @ts-expect-error a function is not a child
export const fn = <Suspense>{() => 1}</Suspense>;
// @ts-expect-error a symbol is not a child
export const symbol = <Card>{Symbol("x")}</Card>;
`;

async function check(app: string): Promise<{ code: number; out: string }> {
  const dir = await Deno.makeTempDir({ prefix: "denext_reactnode_children_" });
  try {
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({
        compilerOptions: {
          jsx: "react-jsx",
          jsxImportSource: "denext",
          lib: ["deno.window", "dom", "dom.iterable"],
          strict: true,
        },
        imports: {
          "denext": at("mod.ts"),
          "denext/jsx-runtime": at("src/jsx/jsx-runtime.ts"),
          "react": at("src/compat/react.ts"),
        },
      }),
    );
    await Deno.writeTextFile(join(dir, "app.tsx"), app);
    const { code, stdout, stderr } = await quietDeno(
      ["check", "--config", join(dir, "deno.json"), toFileUrl(join(dir, "app.tsx")).href],
      { cwd: dir },
    );
    return { code, out: stdout + stderr };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a ReactNode value type-checks as a child of every element that takes children", async () => {
  const { code, out } = await check(ACCEPTED);
  assertEquals(code, 0, out);
});

Deno.test("children still refuse what React refuses: objects, functions, symbols", async () => {
  const { code, out } = await check(REFUSED);
  assertEquals(code, 0, out); // an unused @ts-expect-error would fail the check
});
