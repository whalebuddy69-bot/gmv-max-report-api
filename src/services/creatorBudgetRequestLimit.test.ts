import { describe, expect, it } from "vitest";
import { EXTRA_CREATOR_BUDGET_SCOPE_IDS } from "./creatorBudgetScope";
import { createCreatorBudgetRequestLimit } from "./creatorBudgetRequestLimit";

const viewers = new Set([27, 42]);
const summary = "?view=summary", detail = "?view=detect-live";
const autos = ["/auto/status", ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => `/${id}/auto/status`)];
const caps = ["/status", ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => `/cap/${id}`)];

describe("Creator budget read lanes", () => {
  it("gives ten scopes across three tabs independent summary and cap capacity", () => {
    const allow = createCreatorBudgetRequestLimit();
    for (let tab = 0; tab < 3; tab++) for (const [i, path] of autos.entries()) {
      expect(allow(27, viewers, "GET", path, summary, 100)).toBe(true);
      expect(allow(27, viewers, "GET", caps[i], "", 100)).toBe(true);
    }
    for (const path of autos) expect(allow(27, viewers, "GET", path, detail, 100)).toBe(true);
    expect(allow(27, viewers, "GET", "/myushop4/recovery/status", "", 100)).toBe(true);
    expect(allow(27, viewers, "GET", "/line-health", "", 100)).toBe(true);
    expect(allow(27, viewers, "POST", "/myushop4/auto/arm", "", 100)).toBe(true);
  });

  it("caps detailed GETs across legacy and detect-live aliases, with same-viewer total and per-scope limits", () => {
    const allow = createCreatorBudgetRequestLimit(), path = "/myushop4/auto/status";
    for (const search of [detail, "", detail]) expect(allow(27, viewers, "GET", path, search, 100)).toBe(true);
    expect(allow(27, viewers, "GET", path, detail, 100)).toBe(false);
    expect(allow(27, viewers, "GET", path, summary, 100)).toBe(true);
    expect(allow(42, viewers, "GET", path, detail, 100)).toBe(true);
    const others = autos.filter(x => x !== path);
    for (let i = 0; i < 17; i++) expect(allow(27, viewers, "GET", others[i % others.length], detail, 100)).toBe(true);
    expect(allow(27, viewers, "GET", others[8], detail, 100)).toBe(false);
    expect(allow(27, viewers, "GET", others[8], summary, 100)).toBe(true);
    expect(allow(27, viewers, "GET", path, detail, 60_100)).toBe(true);
  });

  it("shares the cap scope budget across equivalent cap read endpoints", () => {
    const allow = createCreatorBudgetRequestLimit();
    for (let i = 0; i < 6; i++) expect(allow(27, viewers, "GET", i % 2 ? "/cap/ashopbytheta" : "/ashopbytheta/status", "", 100)).toBe(true);
    expect(allow(27, viewers, "GET", "/cap/ashopbytheta", "", 100)).toBe(false);
    expect(allow(27, viewers, "GET", "/ashopbytheta/auto/status", detail, 100)).toBe(true);
    expect(allow(27, viewers, "GET", "/cap/srihiw", "", 100)).toBe(true);
  });

  it("bounds unsupported variants without letting them steal status capacity or widen POST quota", () => {
    const allow = createCreatorBudgetRequestLimit();
    for (let i = 0; i < 12; i++) expect(allow(27, viewers, "GET", `/fake${i}/auto/status`, summary, 100)).toBe(true);
    for (const [method, path, search] of [
      ["GET", "/%73rihiw/auto/status", detail], ["GET", "/srihiw/Auto/status", detail],
      ["GET", "/srihiw/auto/status/", summary], ["HEAD", "/srihiw/auto/status", ""],
      ["GET", "/srihiw/auto/status", "?view=summary&view=summary"], ["GET", "/cap", ""],
    ]) expect(allow(27, viewers, method, path, search, 100)).toBe(false);
    expect(allow(27, viewers, "GET", "/srihiw/auto/status", summary, 100)).toBe(true);
    for (let i = 0; i < 12; i++) expect(allow(27, viewers, "POST", "/prepare", "", 100)).toBe(true);
    expect(allow(27, viewers, "POST", "/srihiw/auto/arm", "", 100)).toBe(false);
    expect(allow(27, viewers, "GET", "/srihiw/auto/status", detail, 100)).toBe(true);
    expect(allow(1337, viewers, "GET", "/srihiw/auto/status", detail, 100)).toBe(false);
  });
});
