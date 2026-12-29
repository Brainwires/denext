/**
 * Hook kinds — a per-cell tag consumed by the dev Fast Refresh signature guard and by
 * render-phase re-renders. Distinct constant per hook so a same-count reorder across an edit
 * is detected, not just a changed count.
 *
 * @module
 */

/** useState. */
export const HK_STATE = 1;
/** useReducer. */
export const HK_REDUCER = 2;
/** useEffect. */
export const HK_EFFECT = 3;
/** useMemo / useCallback. */
export const HK_MEMO = 4;
/** useRef. */
export const HK_REF = 5;
/** useId. */
export const HK_ID = 6;
/** useSyncExternalStore. */
export const HK_STORE = 7;
/** useMemoCache. */
export const HK_MEMOCACHE = 8;
/** useDeferredValue. */
export const HK_DEFERRED = 9;
/** useLayoutEffect. */
export const HK_LAYOUT = 10;
/** useInsertionEffect. */
export const HK_INSERTION = 11;
