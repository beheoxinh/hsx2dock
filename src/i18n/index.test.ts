import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMESPACES,
  getLanguage,
  setLanguage,
  t,
  translateStatus,
  type TranslationKey,
} from "./core.ts";

function extractPlaceholders(s: string): string[] {
  const matches = [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
  return [...new Set(matches)].sort();
}

test("all 12 locale namespaces have exact en/vi key parity and non-empty values", () => {
  const nsNames = Object.keys(NAMESPACES) as (keyof typeof NAMESPACES)[];
  assert.equal(nsNames.length, 12);

  for (const ns of nsNames) {
    const { en, vi } = NAMESPACES[ns];
    const enKeys = Object.keys(en).sort();
    const viKeys = Object.keys(vi).sort();

    assert.deepEqual(
      viKeys,
      enKeys,
      `Namespace "${ns}" has mismatched en/vi keys`
    );

    for (const k of enKeys) {
      const enVal = (en as Record<string, string>)[k];
      const viVal = (vi as Record<string, string>)[k];
      // Intentionally empty prefix/suffix slots (e.g. before/after an inline <code> element)
      const allowEmpty =
        `${ns}.${k}` === "compose.dialog.expose.domainHintBefore" ||
        `${ns}.${k}` === "kubernetes.shell.subtitleSuffix";
      if (!allowEmpty) {
        assert.ok(
          typeof enVal === "string" && enVal.trim().length > 0,
          `Empty en value for ${ns}.${k}`
        );
        assert.ok(
          typeof viVal === "string" && viVal.trim().length > 0,
          `Empty vi value for ${ns}.${k}`
        );
      }
    }
  }
});

test("all en/vi translation pairs have identical {{placeholder}} tokens", () => {
  for (const [ns, bundle] of Object.entries(NAMESPACES)) {
    const enMap = bundle.en as Record<string, string>;
    const viMap = bundle.vi as Record<string, string>;
    for (const key of Object.keys(enMap)) {
      const enVars = extractPlaceholders(enMap[key]);
      const viVars = extractPlaceholders(viMap[key]);
      assert.deepEqual(
        viVars,
        enVars,
        `Placeholder mismatch in ${ns}.${key}: en=[${enVars.join(",")}] vi=[${viVars.join(",")}]`
      );
    }
  }
});

test("setLanguage switches t() and translateStatus() between en and vi", () => {
  const prev = getLanguage();
  try {
    setLanguage("en");
    assert.equal(getLanguage(), "en");
    assert.equal(t("common.nav.settings.label"), "Settings");
    assert.equal(
      t("common.sidebar.builder.runningMany", { count: 3 }),
      "3 builds running"
    );
    assert.equal(translateStatus("running"), "Running");
    assert.equal(translateStatus("NotInstalled"), "Not installed");

    setLanguage("vi");
    assert.equal(getLanguage(), "vi");
    assert.equal(t("common.nav.settings.label"), "Cài đặt");
    assert.equal(
      t("common.sidebar.builder.runningMany", { count: 3 }),
      "3 tiến trình build đang chạy"
    );
    assert.equal(translateStatus("running"), "Đang chạy");
    assert.equal(translateStatus("NotInstalled"), "Chưa cài đặt");
    assert.equal(translateStatus("0/3 Running"), "0/3 Running");
    assert.equal(
      t("common.errorBoundary.failedToLoad", { label: "Test" } as Record<string, string>),
      "Không thể tải Test"
    );
  } finally {
    setLanguage(prev);
  }
});

test("every key in NAMESPACES resolves via t() without falling back to raw key", () => {
  const prev = getLanguage();
  try {
    for (const lang of ["en", "vi"] as const) {
      setLanguage(lang);
      for (const [ns, bundle] of Object.entries(NAMESPACES)) {
        for (const subKey of Object.keys(bundle.en)) {
          const fullKey = `${ns}.${subKey}` as TranslationKey;
          const out = t(fullKey);
          assert.notEqual(out, fullKey, `Key ${fullKey} failed to resolve in ${lang}`);
        }
      }
    }
  } finally {
    setLanguage(prev);
  }
});
