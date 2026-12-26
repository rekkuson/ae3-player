import assert from "node:assert/strict";
import { test } from "node:test";

import { plainText, rubyParts } from "../src/ruby.ts";

test("ruby: readings are split from their words, in either width", () => {
    const source = "が{開発｜かいはつ}した\n{万能|ばんのう}メカ";
    assert.deepEqual(rubyParts(source), [
        { text: "が", reading: null }, { text: "開発", reading: "かいはつ" },
        { text: "した\n", reading: null }, { text: "万能", reading: "ばんのう" },
        { text: "メカ", reading: null },
    ]);
    assert.equal(plainText(source), "が開発した\n万能メカ");
    assert.equal(plainText("｛驚｜おどろ｝いた"), "驚いた");
});

test("ruby: other text is unchanged", () => {
    for (const source of ["", "All-purpose mech", "{a} | {b"]) {
        assert.equal(plainText(source), source);
        assert.equal(rubyParts(source).map(part => part.text).join(""), source);
    }
});
