import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { createContext } from "../src/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("request-scoped layers (AsyncLocalStorage)", () => {
  it("makes `set` inside `call` readable through `use`", () => {
    const context = createContext<{ user: string }>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    context.call({ user: "initial" }, () => {
      context.set({ user: "alice" });
      expect(context.use()).toEqual({ user: "alice" });
    });

    expect(context.tryUse()).toBe(null);
  });

  it("keeps `set` values visible across awaits and recycles afterwards", async () => {
    const context = createContext<{ user: string }>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    await context.callAsync({ user: "initial" }, async () => {
      await sleep(1);
      context.set({ user: "bob" });
      expect(context.use()).toEqual({ user: "bob" });
      await sleep(1);
      expect(context.use()).toEqual({ user: "bob" });
      return context.use();
    });

    expect(context.tryUse()).toBe(null);
  });

  it("isolates concurrent requests so page A never renders page B's state", async () => {
    const context = createContext<{ user: string; locale: string }>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    const render = (id: string, user: string, locale: string, delay: number) =>
      context.callAsync({ user: `base-${id}`, locale: "en" }, async () => {
        context.set({ user, locale });
        await sleep(delay);
        expect(context.use()).toEqual({ user, locale });
        await sleep(delay);
        expect(context.use()).toEqual({ user, locale });
        return context.use();
      });

    const [pageA, pageB] = await Promise.all([
      render("A", "alice", "zh-CN", 8),
      render("B", "bob", "fr-FR", 1),
    ]);

    expect(pageA).toEqual({ user: "alice", locale: "zh-CN" });
    expect(pageB).toEqual({ user: "bob", locale: "fr-FR" });
    expect(context.tryUse()).toBe(null);
  });

  it("lets nested layers look up outer bindings and discards layer writes on exit", () => {
    const context = createContext<{ user?: string; scope?: string }>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    context.call({ scope: "outer" }, () => {
      context.set({ user: "alice" });
      expect(context.use()).toEqual({ user: "alice" });

      context.call({ scope: "inner" }, () => {
        expect(context.use()).toEqual({ scope: "inner" });
        context.unset();
        // The inner layer no longer binds a value, so lookup walks up to the
        // outer layer's `set` value.
        expect(context.use()).toEqual({ user: "alice" });
      });

      // Inner layer was popped; the outer write is still visible.
      expect(context.use()).toEqual({ user: "alice" });
    });

    expect(context.tryUse()).toBe(null);
  });

  it("restores the outer layer after a nested `call` with the same instance", () => {
    const context = createContext<string>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    context.call("A", () => {
      context.call("A", () => {
        expect(context.use()).toBe("A");
      });
      expect(context.use()).toBe("A");
    });

    expect(context.tryUse()).toBe(null);
  });

  it("recycles the layer when the callback rejects", async () => {
    const context = createContext<string>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    await expect(
      context.callAsync("A", async () => {
        await sleep(1);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(context.tryUse()).toBe(null);
    expect(await context.callAsync("B", async () => context.use())).toBe("B");
    expect(context.tryUse()).toBe(null);
  });

  it("keeps the singleton `set`/`unset` pattern working alongside scopes", () => {
    const context = createContext<string>({
      asyncContext: true,
      AsyncLocalStorage,
    });

    context.set("root");
    expect(context.use()).toBe("root");
    context.unset();
    expect(context.tryUse()).toBe(null);

    context.set("root", true);
    context.set("replaced", true);
    expect(context.use()).toBe("replaced");
    context.unset();
    expect(context.tryUse()).toBe(null);
  });

  it("serves many concurrent SSR renders without cross-request leakage", async () => {
    const context = createContext<{ id: number; user: string; locale: string }>(
      {
        asyncContext: true,
        AsyncLocalStorage,
      },
    );

    const requests = Array.from({ length: 24 }, (_, index) => ({
      id: index,
      user: `user-${index}`,
      locale: index % 2 === 0 ? "zh-CN" : "en-US",
      delay: (index % 5) + 1,
    }));

    const results = await Promise.all(
      requests.map((request) =>
        context.callAsync({ id: -1, user: "base", locale: "??" }, async () => {
          context.set({
            id: request.id,
            user: request.user,
            locale: request.locale,
          });
          await sleep(request.delay);
          expect(context.use()).toEqual({
            id: request.id,
            user: request.user,
            locale: request.locale,
          });
          await sleep(request.delay);
          return context.use();
        }),
      ),
    );

    expect(results).toEqual(
      requests.map(({ id, user, locale }) => ({ id, user, locale })),
    );
    expect(context.tryUse()).toBe(null);
  });
});

describe("request-scoped layers (transform-less fallback)", () => {
  it("does not let a fire-and-forget nested callAsync clear the outer context", async () => {
    const context = createContext<{ name: string }>();
    const app = { name: "app" };

    const seen = await context.callAsync(app, () => {
      context.callAsync(app, () => 1);
      return context.tryUse();
    });

    expect(seen).toBe(app);
    expect(context.tryUse()).toBe(null);
  });

  it("restores the previous layer after a nested `call` exits", () => {
    const context = createContext<string>();

    context.call("A", () => {
      context.call("A", () => {
        expect(context.use()).toBe("A");
      });
      expect(context.use()).toBe("A");
    });

    expect(context.tryUse()).toBe(null);
  });

  it("keeps transform-less continuations without context after the first await", async () => {
    const context = createContext<string>();
    const _callAsync = context.callAsync;

    const result = await Promise.all([
      _callAsync("A", async () => {
        expect(context.tryUse()).toBe("A");
        await sleep(1);
        // Without the transform there is no restore after the await, matching
        // the documented pre-transform behavior.
        expect(context.tryUse()).toBe(null);
        return "A";
      }),
      _callAsync("B", async () => {
        await sleep(2);
        return "B";
      }),
    ]);

    expect(result).toEqual(["A", "B"]);
    expect(context.tryUse()).toBe(null);
  });
});
