// Standalone smoke tests for `@denext/runtime` — zero `@denext/denext` imports.

import { assert, assertEquals, assertThrows } from "@std/assert";
import { brotliCompressSync } from "node:zlib";
import { encodeBase64 } from "@std/encoding/base64";
import {
  applyContextProvider,
  areEqualOf,
  base64ToBytes,
  bytesToBase64,
  Children,
  cloneElement,
  componentDisplayName,
  ContextScope,
  createContext,
  createRef,
  createRuntimeRoot,
  defaultClerk,
  depsChanged,
  devFamily,
  type Dispatcher,
  enterScope,
  forwardRef,
  FRAGMENT,
  Fragment,
  h,
  HK_ID,
  HK_INSERTION,
  HK_REDUCER,
  HK_STORE,
  installDevFamilies,
  invokeComponent,
  isBrandedElement,
  isComponentType,
  isDismissal,
  isValidElement,
  jsx,
  jsxDEV,
  jsxs,
  memo,
  MEMO_CACHE_SENTINEL,
  nextId,
  opfsSupported,
  prefixFromId,
  PROVIDER,
  REACT_ELEMENT_TYPE,
  REACT_FORWARD_REF_TYPE,
  REACT_MEMO_TYPE,
  registerRootFactory,
  releaseDispatcher,
  rendering,
  resolveComponentType,
  rootScope,
  type RuntimeClientHookHost,
  type RuntimeContextFiber,
  type RuntimeHookCell,
  type RuntimeQueuedEffect,
  scopePrefix,
  setDispatcher,
  shallowEqualProps,
  splitPath,
  useCallback,
  useContext,
  useDebugValue,
  useEffect,
  useErrorBoundary,
  useId,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type VNode,
} from "../mod.ts";
import { fillTemplate, lazyPack, packedObject, packedRecords, unpackText } from "../packed-text.ts";

Deno.test("@denext/runtime: JSX runtime produces React-branded VNodes", () => {
  const el = h(
    "div",
    { id: "a" },
    jsx("span", { children: "hi" }),
    jsxs("p", { children: ["x", "y"] }),
  );
  assertEquals(el.$$typeof, REACT_ELEMENT_TYPE);
  assert(isValidElement(el));
  assert(isBrandedElement(el));
  assert(!isValidElement({ type: "div", props: {}, key: null }));
  assertEquals(Fragment as unknown, FRAGMENT);

  const devEl = jsxDEV("span", { children: "dev" }, "k1");
  assertEquals(devEl.key, "k1");
  assertEquals(devEl.type, "span");
});

Deno.test("@denext/runtime: tree-id derives deterministic scoped ids", () => {
  const root = rootScope();
  const c0 = enterScope(root);
  const c1 = enterScope(root);
  const c1_0 = enterScope(c1);
  assertEquals(scopePrefix(c0), "0");
  assertEquals(scopePrefix(c1_0), "1-0");
  const id0 = nextId(c1_0);
  const id1 = nextId(c1_0);
  assertEquals(id0, "_d1-0_0_");
  assertEquals(id1, "_d1-0_1_");
  assertEquals(prefixFromId(id0), "1-0");
});

Deno.test("@denext/runtime: hooks dispatcher and standalone client hooks work without core reconciler", () => {
  const cells: RuntimeHookCell[] = [];
  let idx = 0;
  const scope = enterScope(rootScope());
  const insertions: Array<() => void> = [];
  const passives: RuntimeQueuedEffect[] = [];
  const updates: unknown[] = [];

  const host: RuntimeClientHookHost = {
    cell(_kind) {
      if (idx >= cells.length) cells.push({});
      return cells[idx++];
    },
    fiber() {
      return { idScope: scope };
    },
    stateCell(cell) {
      if (!cell.inited) cell.inited = true;
      return cell;
    },
    commitCell(cell, action) {
      cell.value = typeof action === "function"
        ? (action as (s: unknown) => unknown)(cell.value)
        : action;
      updates.push(cell.value);
    },
    insertion(_cell, effect) {
      insertions.push(() => void effect());
    },
    hydrating: () => false,
    parking: () => false,
    storeUpdate: () => {},
    passive(_fiber, entry) {
      passives.push(entry);
    },
    useState<S>(initial: S | (() => S)) {
      const v = typeof initial === "function" ? (initial as () => S)() : initial;
      return [v, () => {}];
    },
    useEffect() {},
    useMemo: (f) => f(),
    useRef: (v) => ({ current: v }),
    useContext: (c) => c._defaultValue,
    useLayoutEffect() {},
  };

  const TestCtx = createContext("ctx-default");

  function RenderProbe() {
    assertEquals(useState(42)[0], 42);
    assertEquals(useMemo(() => 7, []), 7);
    const fn = () => 1;
    assertEquals(useCallback(fn, []), fn);
    assertEquals(useRef("ok").current, "ok");
    assertEquals(useContext(TestCtx), "ctx-default");
    useEffect(() => {}, []);
    useLayoutEffect(() => {}, []);
    useDebugValue("dbg");
    assertEquals(typeof useErrorBoundary().reset, "function");

    // Client-host fallback hooks:
    assertEquals(useId(), "_d0_0_");
    const [count, dispatch] = useReducer((s: number, a: number) => s + a, 10);
    assertEquals(count, 10);
    dispatch(5);
    assertEquals(updates, [15]);

    let ranInsertion = false;
    useInsertionEffect(() => {
      ranInsertion = true;
    }, []);
    assertEquals(insertions.length, 1);
    insertions[0]();
    assert(ranInsertion);

    let snap = "initial";
    const val = useSyncExternalStore(() => () => {}, () => snap);
    assertEquals(val, "initial");
    assertEquals(passives.length, 1);
    passives[0].run();
    passives[0].cleanup();
    snap = "next";
    assertEquals(snap, "next");
  }

  assertEquals(rendering(), false);
  const prev = setDispatcher(host as Dispatcher);
  try {
    assertEquals(rendering(), true);
    RenderProbe();
  } finally {
    releaseDispatcher(host);
    setDispatcher(prev);
  }
  assertEquals(rendering(), false);
  assertEquals(depsChanged([1], [1]), false);
  assertEquals(depsChanged([1], [2]), true);
  assertEquals(typeof MEMO_CACHE_SENTINEL, "symbol");
  assertEquals([HK_ID, HK_INSERTION, HK_REDUCER, HK_STORE], [6, 11, 2, 7]);
});

Deno.test("@denext/runtime: context, ContextScope, applyContextProvider, memo, forwardRef, Children", () => {
  const Ctx = createContext("default");
  const providerVNode = Ctx({ value: "provided", children: "hi" }) as VNode;
  const marker = providerVNode.props[PROVIDER as unknown as string] as {
    id: symbol;
    value: unknown;
    apply: typeof applyContextProvider;
  };
  assertEquals(marker.id, Ctx._id);
  assertEquals(marker.value, "provided");
  assertEquals(marker.apply, applyContextProvider);

  const base = new Map<symbol, unknown>();
  const consumerFiber: RuntimeContextFiber = {
    tag: "component",
    vnode: { props: {} },
    child: null,
    sibling: null,
    return: null,
    alternate: null,
    lanes: 0,
    childLanes: 0,
    inherited: base,
    contexts: base,
    readContexts: new Set([Ctx._id]),
  };
  const providerFiber: RuntimeContextFiber = {
    tag: "fragment",
    vnode: providerVNode,
    child: consumerFiber,
    sibling: null,
    return: null,
    alternate: {
      tag: "fragment",
      vnode: providerVNode,
      child: null,
      sibling: null,
      return: null,
      alternate: null,
      lanes: 0,
      childLanes: 0,
      inherited: base,
      contexts: base,
    },
    lanes: 0,
    childLanes: 0,
    inherited: base,
    contexts: base,
  };
  consumerFiber.return = providerFiber;

  const exposed = marker.apply(providerFiber, Ctx._id, "provided", 1);
  assert(exposed instanceof ContextScope);
  assertEquals(exposed.has(Ctx._id), true);
  assertEquals(exposed.get(Ctx._id), "provided");
  assertEquals(consumerFiber.lanes, 1);

  // memo & forwardRef & Children
  function Inner(props: { label: string }) {
    return h("span", null, props.label);
  }
  const MemoInner = memo(Inner);
  assertEquals((MemoInner as unknown as { $$typeof: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert(isComponentType(MemoInner));
  assertEquals(componentDisplayName(MemoInner), "Memo(Inner)");
  assertEquals(areEqualOf(MemoInner)({ a: 1 }, { a: 1 }), true);
  assertEquals(shallowEqualProps({ a: 1 }, { a: 2 }), false);

  const Fwd = forwardRef<unknown, { x: number }>((props, ref) => h("i", { x: props.x, ref }));
  assertEquals((Fwd as unknown as { $$typeof: symbol }).$$typeof, REACT_FORWARD_REF_TYPE);
  const resolved = resolveComponentType(Fwd);
  assertEquals(resolved.forwardsRef, true);
  const ref = createRef();
  const rendered = invokeComponent(resolved, { x: 3, ref }) as VNode;
  assertEquals(rendered.props.x, 3);
  assertEquals(rendered.props.ref, ref);

  const cloned = cloneElement(rendered, { key: "k", y: 4 }, "child");
  assertEquals(cloned.key, "k");
  assertEquals(cloned.props.y, 4);
  assertEquals(Children.count(["a", [null, "b"]]), 3);
  assertEquals(Children.toArray([h("span", { key: "x" })]).length, 1);
});

Deno.test("@denext/runtime: root-seam registers and invokes root factory", () => {
  const prev = (globalThis as { __denextRootFactory?: unknown }).__denextRootFactory;
  try {
    delete (globalThis as { __denextRootFactory?: unknown }).__denextRootFactory;
    assertThrows(
      () => createRuntimeRoot({} as Element),
      Error,
      "no root factory is registered",
    );

    const calls: VNode[] = [];
    registerRootFactory((_container) => ({
      render(vnode) {
        calls.push(vnode);
      },
      unmount() {},
    }));
    const root = createRuntimeRoot({} as Element);
    const el = h("div", null, "ok");
    root.render(el);
    assertEquals(calls, [el]);
  } finally {
    if (prev === undefined) {
      delete (globalThis as { __denextRootFactory?: unknown }).__denextRootFactory;
    } else {
      (globalThis as { __denextRootFactory?: unknown }).__denextRootFactory = prev;
    }
  }
});

Deno.test("@denext/runtime: shared helpers (devFamily, base64, opfs-paths, clerk-native, packed-text)", () => {
  const registered: Array<[unknown, string]> = [];
  const fn = () => null;
  installDevFamilies((t, id) => registered.push([t, id]));
  assertEquals(devFamily(fn, "test#Fn"), fn);
  assertEquals(registered, [[fn, "test#Fn"]]);

  const bytes = new Uint8Array([1, 2, 3, 255]);
  assertEquals(Array.from(base64ToBytes(bytesToBase64(bytes))), [1, 2, 3, 255]);
  assertEquals(isDismissal({ message: "User cancelled" }), true);
  assertEquals(isDismissal({ code: "ERR_CANCELED" }, ["ERR_CANCELED"]), true);
  assertEquals(isDismissal({ message: "other" }), false);

  assertEquals(splitPath("/a//b / c/"), ["a", "b", "c"]);
  assertEquals(typeof opfsSupported(), "boolean");
  assertEquals(defaultClerk(), undefined);

  // packed-text subpath
  const raw = JSON.stringify({ grp: { rec: { a: "hello {{=name}}" } } });
  const packed = encodeBase64(new Uint8Array(brotliCompressSync(new TextEncoder().encode(raw))));
  assertEquals(unpackText(packed), raw);
  const records = packedRecords({ grp: { rec: ["a"] } }, packed);
  assertEquals(fillTemplate(records.grp.rec.a, { name: "world" }), "hello world");

  const objPack = lazyPack(
    encodeBase64(
      new Uint8Array(
        brotliCompressSync(new TextEncoder().encode(JSON.stringify({ x: { k: 42 } }))),
      ),
    ),
  );
  const obj = packedObject<{ k: number }>(objPack, "x", ["k"]);
  assertEquals(obj.k, 42);
});
