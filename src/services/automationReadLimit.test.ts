import { describe, expect, it } from "vitest";
import { createAutomationReadLimit } from "./automationReadLimit";

const allowed = new Set([4, 7]);
describe("Automation viewer read lanes", () => {
  it("allows all 22 supported Creators to load and refresh both lists and performance without starving discovery or overview", () => {
    const allow = createAutomationReadLimit();
    for (let refresh = 0; refresh < 3; refresh++) {
      expect(allow(4, allowed, "GET", "/overview", refresh * 1000)).toBe(true);
      expect(allow(4, allowed, "GET", "/live-discovery", refresh * 1000)).toBe(true);
      for (let n = 0; n < 22; n++) {
        expect(allow(4, allowed, "GET", `/campaigns/creator_${n}`, refresh * 1000)).toBe(true);
        expect(allow(4, allowed, "GET", `/performance/creator_${n}`, refresh * 1000)).toBe(true);
      }
    }
    expect(allow(4, allowed, "GET", "/campaigns/another", 3000)).toBe(false);
    expect(allow(4, allowed, "GET", "/performance/another", 3000)).toBe(false);
    expect(allow(4, allowed, "GET", "/overview", 3000)).toBe(true);
    expect(allow(4, allowed, "GET", "/live-discovery", 3000)).toBe(true);
    expect(allow(4, allowed, "GET", "/campaigns/another", 60_000)).toBe(true);
  });

  it("blocks a single expensive scope independently, including the primary legacy alias", () => {
    const allow = createAutomationReadLimit();
    for (const path of ["/performance", "/performance/punpan_020", "/performance/", "/performance/punpan_020/"]) {
      expect(allow(4, allowed, "GET", path, 100)).toBe(true);
    }
    expect(allow(4, allowed, "GET", "/performance", 200)).toBe(false);
    expect(allow(4, allowed, "GET", "/PERFORMANCE/%70unpan_020", 200)).toBe(false);
    expect(allow(4, allowed, "GET", "/performance/srihiw", 200)).toBe(true);
    expect(allow(7, allowed, "GET", "/performance", 200)).toBe(true);
  });

  it("does not obtain expanded read capacity for writes or arbitrary paths", () => {
    const allow = createAutomationReadLimit();
    for (let n = 0; n < 12; n++) expect(allow(4, allowed, "POST", "/live-discovery/enroll", 100)).toBe(true);
    expect(allow(4, allowed, "POST", "/live-discovery/refresh", 200)).toBe(false);
    expect(allow(4, allowed, "GET", "/campaigns/x/extra", 200)).toBe(false);
    expect(allow(4, allowed, "GET", "/live-discovery", 200)).toBe(true);
  });
});
