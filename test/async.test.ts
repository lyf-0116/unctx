import { describe, it, expect, vi } from "vitest";
import { createContext, withAsyncContext } from "../src/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};

describe("callAsync", () => {
  it("call and use", async () => {
    const context = createContext();
    expect(context.tryUse()).toBe(null);

    const result = await Promise.all([
      context.callAsync("A", async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
        return context.use();
      }),
      context.callAsync("B", async () => {
        expect(context.use()).toBe("B");
        await sleep(1);
        expect(context.use()).toBe("B");
        return context.use();
      }),
      context.callAsync("C", async () => {
        await sleep(5);
        expect(context.use()).toBe("C");
        return context.use();
      }),
    ]);

    expect(result).toEqual(["A", "B", "C"]);
  });

  it("non transformed should unset context", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync("A", async () => {
      expect(context.tryUse()).toBe("A");
      await sleep(1);
      expect(context.tryUse()).toBe(null);
    });
  });

  it("withAsyncContext", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext + try/catch", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform

    const promise = async () => {
      await sleep(1);
      throw new Error("error");
    };
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        try {
          await promise();
        } catch {
          // ignore
        }
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext (not transformed)", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const _withAsyncContext = withAsyncContext;

    const _warn = console.warn;

    console.warn = vi.fn();
    await _callAsync(
      "A",
      _withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.tryUse()).toBe(null);
      }),
    );

    expect(console.warn).toHaveBeenCalledOnce();

    console.warn = _warn;
  });

  it("expression-bodied arrow restores context and returns value", async () => {
    const context = createContext();
    const result = await context.callAsync(
      "A",
      async () => (await sleep(1).then(() => "x")) + context.use(),
    );
    expect(result).toBe("xA");
  });

  it("withAsyncContext + expression-bodied arrow", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const result = await _callAsync(
      "A",
      withAsyncContext(
        async () => (await sleep(1).then(() => "x")) + context.use(),
      ),
    );
    expect(result).toBe("xA");
  });

  it("await but no async fn", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await noop();
      expect(context.use()).toBe("A");
      await Promise.resolve();
      expect(context.use()).toBe("A");
      return context.use();
    });
  });
});

describe("layered restoration through the transform", () => {
  it("restores the request layer after every await despite shared __temp/__restore", async () => {
    const context = createContext<{ user?: string }>();

    const result = await context.callAsync(
      { user: "initial" },
      withAsyncContext(async () => {
        expect(context.use()).toEqual({ user: "initial" });
        await sleep(1);
        context.set({ user: "alice" });
        expect(context.use()).toEqual({ user: "alice" });
        await sleep(1);
        expect(context.use()).toEqual({ user: "alice" });
        await sleep(1);
        return context.use();
      }),
    );

    expect(result).toEqual({ user: "alice" });
    expect(context.tryUse()).toBe(null);
  });

  it("isolates concurrent transformed renders that set their own values", async () => {
    const context = createContext<{ user: string; locale: string }>();

    const render = (user: string, locale: string, delay: number) =>
      context.callAsync(
        { user: "base", locale: "en" },
        withAsyncContext(async () => {
          await sleep(delay);
          context.set({ user, locale });
          await sleep(delay);
          expect(context.use()).toEqual({ user, locale });
          await sleep(1);
          return context.use();
        }),
      );

    const [pageA, pageB] = await Promise.all([
      render("alice", "zh-CN", 6),
      render("bob", "fr-FR", 1),
    ]);

    expect(pageA).toEqual({ user: "alice", locale: "zh-CN" });
    expect(pageB).toEqual({ user: "bob", locale: "fr-FR" });
    expect(context.tryUse()).toBe(null);
  });

  it("keeps the outer transformed scope around a nested callAsync", async () => {
    const context = createContext<string>();

    await context.callAsync(
      "outer",
      withAsyncContext(async () => {
        await sleep(1);
        expect(context.use()).toBe("outer");
        await context.callAsync("inner", async () => {
          await sleep(1);
          expect(context.use()).toBe("inner");
        });
        expect(context.use()).toBe("outer");
      }),
    );

    expect(context.tryUse()).toBe(null);
  });

  it("does not leak a completed transformed layer into the next top-level call", async () => {
    const context = createContext<string>();
    // Rename so this second call site is not picked up by the transform.
    const _callAsync = context.callAsync;

    await context.callAsync(
      "A",
      withAsyncContext(async () => {
        await sleep(1);
        return context.use();
      }),
    );
    expect(context.tryUse()).toBe(null);

    const next = await _callAsync("B", async () => {
      await sleep(1);
      return context.tryUse();
    });
    // This second call is not transformed at its call site (the callback has
    // no withAsyncContext wrapper), so after its first await the pointer is
    // recycled to the outer (null) layer.
    expect(next).toBe(null);
    expect(context.tryUse()).toBe(null);

    await context.call("C", () => {
      expect(context.use()).toBe("C");
    });
    expect(context.tryUse()).toBe(null);
  });
});
