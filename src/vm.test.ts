import { describe, expect, it } from "vitest";
import { defaultMemory } from "./vm.js";

describe("defaultMemory", () => {
  it("gives a static app the least memory", () => {
    expect(defaultMemory({ framework: "astro", serve: "static" })).toBe(
      "256mb",
    );
    // serve falls back to the framework when unset (older configs).
    expect(defaultMemory({ framework: "vite" })).toBe("256mb");
  });

  it("gives a Next SSR server headroom (it OOMs at 512mb)", () => {
    expect(defaultMemory({ framework: "next", serve: "server" })).toBe(
      "1024mb",
    );
    expect(defaultMemory({ framework: "next" })).toBe("1024mb");
  });

  it("gives other servers the middle default", () => {
    expect(defaultMemory({ framework: "node-server", serve: "server" })).toBe(
      "512mb",
    );
    expect(defaultMemory({ framework: "react-router", serve: "server" })).toBe(
      "512mb",
    );
  });
});
