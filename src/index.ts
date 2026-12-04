import type { AsyncLocalStorage } from "node:async_hooks";

export interface UseContext<T> {
  /**
   * Get the current context. Throws if no context is set.
   */
  use: () => T;
  /**
   * Get the current context. Returns `null` when no context is set.
   */
  tryUse: () => T | null;
  /**
   * Set the context as Singleton Pattern.
   */
  set: (instance?: T, replace?: boolean) => void;
  /**
   * Clear current context.
   */
  unset: () => void;
  /**
   * Exclude a synchronous function with the provided context.
   */
  call: <R>(instance: T, callback: () => R) => R;
  /**
   * Exclude an asynchronous function with the provided context.
   * Requires installing the transform plugin to work properly.
   */
  callAsync: <R>(instance: T, callback: () => R | Promise<R>) => Promise<R>;
}

type OnAsyncRestore = () => void;
type OnAsyncLeave = () => void | OnAsyncRestore;

export interface ContextOptions {
  /**
   * Enable native async context support using `AsyncLocalStorage`.
   */
  asyncContext?: boolean;
  /**
   * Custom `AsyncLocalStorage` implementation.
   *
   * Defaults to `globalThis.AsyncLocalStorage` or the one from `node:async_hooks` if available.
   */
  AsyncLocalStorage?: typeof AsyncLocalStorage;
}

function _getAsyncLocalStorage(): typeof AsyncLocalStorage | undefined {
  return (
    (globalThis as any).AsyncLocalStorage ||
    globalThis.process?.getBuiltinModule?.("node:async_hooks")
      ?.AsyncLocalStorage
  );
}

// Some runtimes (e.g. Cloudflare workerd) don't expose `WeakRef`. Fall back to a
// strong reference: the instance is no longer GC'd early, but behavior is correct.
// https://github.com/unjs/unctx/issues/149
const _WeakRef: typeof WeakRef =
  globalThis.WeakRef ||
  (class StrongRef<T extends object> {
    #value: T;
    constructor(value: T) {
      this.#value = value;
    }
    deref() {
      return this.#value;
    }
  } as unknown as typeof WeakRef);

export function createContext<T = any>(
  opts: ContextOptions = {},
): UseContext<T> {
  // Binding used by the singleton pattern (`set`/`unset`) when no request
  // scope is active. Scoped runs (`call`/`callAsync`) never write here, so
  // concurrent requests can never overwrite each other's slot.
  let singletonInstance: T | undefined;

  // Async context support
  let als: AsyncLocalStorage<any> | undefined;
  if (opts.asyncContext) {
    const _AsyncLocalStorage: typeof AsyncLocalStorage<any> | undefined =
      opts.AsyncLocalStorage || _getAsyncLocalStorage();
    if (_AsyncLocalStorage) {
      als = new _AsyncLocalStorage();
    } else {
      console.warn("[unctx] `AsyncLocalStorage` is not provided.");
    }
  }

  /**
   * One layer of the scope chain. A `call`/`callAsync` run (or a `set`
   * performed inside one) binds its value to the current layer. Lookups walk
   * `parent` upwards, so a nested scope can read bindings placed by an outer
   * scope instead of replacing the whole store. When the run exits the layer
   * is dropped and every binding it added becomes unreachable (request
   * objects can be collected).
   */
  interface ContextLayer {
    bound: T | { __unctx_weak: WeakRef<object> } | undefined;
    parent: ContextLayer | null;
  }

  // Active layer pointer for runtimes without AsyncLocalStorage. The build
  // transform restores this pointer after every awaited point through
  // `executeAsync` and the async handlers below.
  let activeLayer: ContextLayer | null = null;

  // Wrap object bindings in a WeakRef before storing them in a layer that may
  // be pinned by a long-lived async resource (e.g. a timer created inside the
  // run). The layer chain stays tiny; the instance itself can still be GC'd.
  // Primitives can't be WeakRef targets, so they are stored as-is.
  // https://github.com/unjs/unctx/issues/100
  const _wrapBinding = (instance: T | undefined): ContextLayer["bound"] =>
    als &&
    instance !== null &&
    instance !== undefined &&
    typeof instance === "object"
      ? { __unctx_weak: new _WeakRef(instance as object) }
      : (instance as T | undefined);
  const _unwrapBinding = (bound: ContextLayer["bound"]): T | undefined =>
    bound && typeof bound === "object" && "__unctx_weak" in bound
      ? (bound.__unctx_weak.deref() as T | undefined)
      : (bound as T | undefined);

  const _alsLayer = (): ContextLayer | undefined =>
    als ? (als.getStore() as ContextLayer | undefined) : undefined;

  const _topLayer = (): ContextLayer | null => _alsLayer() ?? activeLayer;

  const _findInChain = (
    layer: ContextLayer | null | undefined,
  ): T | undefined => {
    for (
      let current: ContextLayer | null | undefined = layer;
      current;
      current = current.parent
    ) {
      const value = _unwrapBinding(current.bound);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  };

  // Single source of truth: the ALS layer chain when native async context is
  // available, the explicit stack pointer for the transform-only fallback, and
  // finally the singleton slot for the `set`/`unset` pattern.
  const _getCurrentInstance = (): T | undefined => {
    const alsLayer = _alsLayer();
    if (alsLayer !== undefined) {
      const fromAls = _findInChain(alsLayer);
      if (fromAls !== undefined) {
        return fromAls;
      }
    }
    if (activeLayer) {
      const fromStack = _findInChain(activeLayer);
      if (fromStack !== undefined) {
        return fromStack;
      }
    }
    return singletonInstance;
  };

  const checkConflict = (instance: T | undefined) => {
    const current = _getCurrentInstance();
    if (current && current !== instance) {
      throw new Error("Context conflict");
    }
  };

  return {
    use: () => {
      const _instance = _getCurrentInstance();
      if (_instance === undefined) {
        throw new Error("Context is not available");
      }
      return _instance;
    },
    tryUse: () => {
      return _getCurrentInstance() ?? null;
    },
    set: (instance: T | undefined, replace?: boolean) => {
      const layer = _topLayer();
      if (layer) {
        // Land on the current request/scope layer. The write is visible to
        // `use()` immediately and to nested lookups; it is discarded together
        // with the layer when the owning run exits.
        layer.bound = _wrapBinding(instance);
        return;
      }
      if (!replace) {
        checkConflict(instance);
      }
      singletonInstance = instance;
    },
    unset: () => {
      const layer = _topLayer();
      if (layer) {
        // Remove this layer's binding so lookup falls back to the parent.
        layer.bound = undefined;
        return;
      }
      singletonInstance = undefined;
    },
    call: (instance: T, callback) => {
      // The conflict guard belongs to the shared-slot (transform-less) mode,
      // where two synchronous `call` runs would clobber one slot. With
      // AsyncLocalStorage each run gets its own layer and nested runs form a
      // chain, so nesting is safe and the layered lookup is the intended model.
      if (!als) {
        checkConflict(instance);
      }
      const parent = _topLayer();
      const layer: ContextLayer = { bound: _wrapBinding(instance), parent };
      const previousLayer = activeLayer;
      try {
        if (als) {
          return als.run(layer, callback);
        }
        activeLayer = layer;
        return callback();
      } finally {
        if (!als) {
          // Pop this layer and restore the outer scope. Bindings added at
          // this layer (including via `set`) are no longer reachable.
          activeLayer = previousLayer;
        }
      }
    },
    async callAsync<R>(
      instance: T,
      callback: () => R | Promise<R>,
    ): Promise<R> {
      const parentLayer = _topLayer();
      const layer: ContextLayer = {
        bound: _wrapBinding(instance),
        parent: parentLayer,
      };

      // The transform injects `[__temp, __restore] = executeAsync(...)` at
      // every await and calls `__restore()` after resuming. These closures
      // re-pin this call's layer for the post-await continuation. They are
      // frame-specific, so the shared `__temp`/`__restore` variables reused
      // across awaits can never restore the wrong (last) layer.
      const onRestore: OnAsyncRestore = () => {
        if (!als) {
          activeLayer = layer;
        }
      };
      const onLeave: OnAsyncLeave = () => {
        if (als) {
          return undefined;
        }
        return activeLayer === layer ? onRestore : undefined;
      };
      asyncHandlers.add(onLeave);
      try {
        let result: R | Promise<R>;
        if (als) {
          result = als.run(layer, callback);
        } else {
          const previousLayer = activeLayer;
          activeLayer = layer;
          try {
            result = callback();
          } finally {
            // The async callback has run synchronously up to its first await
            // (or completed). Restore the outer pointer now: an
            // un-transformed continuation therefore sees no context after the
            // first await (the documented transform-less behavior), while a
            // nested `callAsync` keeps the outer layer alive.
            activeLayer = previousLayer;
          }
        }
        return await result;
      } finally {
        asyncHandlers.delete(onLeave);
        if (!als) {
          // Recycling point: hand the pointer back to the layer that was
          // active before this request started. A top-level call restores
          // `null`, so `tryUse()` returns `null` instead of a stale half
          // store after the render finishes.
          activeLayer = parentLayer;
        }
      }
    },
  };
}

export interface ContextNamespace {
  get: <T>(key: string, opts?: ContextOptions) => UseContext<T>;
}

export function createNamespace<T = any>(defaultOpts: ContextOptions = {}) {
  const contexts: Record<string, UseContext<T>> = {};

  return {
    get(key: string, opts: ContextOptions = {}) {
      if (!contexts[key]) {
        contexts[key] = createContext({ ...defaultOpts, ...opts });
      }
      return contexts[key] as UseContext<T>;
    },
  };
}

/* eslint-disable */
const _globalThis = (
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof self !== "undefined"
      ? self
      : typeof global !== "undefined"
        ? global
        : typeof window !== "undefined"
          ? window
          : {}
) as typeof globalThis;
/* eslint-enable */

const globalKey = "__unctx__";

export const defaultNamespace: ContextNamespace =
  (_globalThis as any)[globalKey] ||
  ((_globalThis as any)[globalKey] = createNamespace());

export const getContext: <T>(
  key: string,
  opts?: ContextOptions,
) => UseContext<T> = <T>(key: string, opts: ContextOptions = {}) =>
  defaultNamespace.get<T>(key, opts);

export const useContext: <T>(key: string, opts?: ContextOptions) => () => T = <
  T,
>(
  key: string,
  opts: ContextOptions = {},
) => getContext<T>(key, opts).use;

const asyncHandlersKey = "__unctx_async_handlers__";
const asyncHandlers: Set<OnAsyncLeave> =
  (_globalThis as any)[asyncHandlersKey] ||
  ((_globalThis as any)[asyncHandlersKey] = new Set());

type AsyncFunction<T> = () => Promise<T>;

export function executeAsync<T>(
  function_: AsyncFunction<T>,
): [Promise<T>, () => void] {
  const restores: OnAsyncRestore[] = [];
  for (const leaveHandler of asyncHandlers) {
    const restore = leaveHandler();
    if (restore) {
      restores.push(restore);
    }
  }
  const restore = () => {
    for (const restore of restores) {
      restore();
    }
  };
  let awaitable = function_();
  if (awaitable && typeof awaitable === "object" && "catch" in awaitable) {
    awaitable = awaitable.catch((error) => {
      restore();
      throw error;
    });
  }
  return [awaitable, restore];
}

export function withAsyncContext<T = any>(
  function_: AsyncFunction<T>,
  transformed?: boolean,
): AsyncFunction<T> {
  if (!transformed) {
    console.warn(
      "[unctx] `withAsyncContext` needs transformation for async context support in",
      function_,
      "\n",
      function_.toString(),
    );
  }
  return function_;
}
