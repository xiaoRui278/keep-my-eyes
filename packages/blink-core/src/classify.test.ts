import { describe, expect, it } from "vitest";
import { classifyBlink } from "./classify";
import { DEFAULT_BLINK_CONFIG } from "./types";

describe("classifyBlink 边界", () => {
  const cfg = DEFAULT_BLINK_CONFIG; // covRatio .75, minMs 100

  it("覆盖率 74% / 时长达标 → incomplete", () => {
    expect(classifyBlink(0.74, 150, cfg)).toBe("incomplete");
  });
  it("覆盖率 75%（边界取等）→ complete", () => {
    expect(classifyBlink(0.75, 150, cfg)).toBe("complete");
  });
  it("覆盖率达标 / 时长 99ms → incomplete", () => {
    expect(classifyBlink(0.9, 99, cfg)).toBe("incomplete");
  });
  it("覆盖率达标 / 时长 100ms（边界取等）→ complete", () => {
    expect(classifyBlink(0.9, 100, cfg)).toBe("complete");
  });
  it("两项均不达标 → incomplete", () => {
    expect(classifyBlink(0.3, 50, cfg)).toBe("incomplete");
  });
});
