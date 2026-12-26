import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import {
    catalogCount, catalogLocales, EXTRAS_COLLECTIONS, extrasDetails, extrasFileNames, ExtrasStore,
    type ExtrasCollection, type ExtrasItem,
} from "../src/extras.ts";
import type { OpfsCache, Vfi, VfiEntry } from "../src/vendor/extract/index.ts";

const encoder = new TextEncoder();

function makeTim2(red: number): Uint8Array {
    const tim2 = new Uint8Array(0x44);
    const view = new DataView(tim2.buffer);
    tim2.set(encoder.encode("TIM2"));
    tim2[4] = 4;
    view.setUint16(6, 1, true);
    view.setUint32(0x10, 0x34, true);
    view.setUint32(0x18, 4, true);
    view.setUint16(0x1c, 0x30, true);
    tim2[0x21] = 1;
    tim2[0x23] = 3;
    view.setUint16(0x24, 1, true);
    view.setUint16(0x26, 1, true);
    tim2.set([red, 0x20, 0x30, 0x80], 0x40);
    return tim2;
}

/** Uncompressed effect texture list: name, decimal size, aligned TIM2 data. */
function makeEft(textures: readonly [string, Uint8Array][]): Uint8Array {
    const out: number[] = [];
    for (const [name, data] of textures) {
        out.push(...encoder.encode(`${name}\0${data.length}\0`));
        while (out.length % 16) out.push(0);
        out.push(...data);
    }
    return Uint8Array.from([...out, 0]);
}

function makeVfi(files: Record<string, Uint8Array>): { vfi: Vfi; reads: string[] } {
    const reads: string[] = [];
    const entries = Object.entries(files).map(([path, data], entryOff) =>
        ({ path, name: path.split("/").at(-1), size: data.length, entryOff }));
    return {
        reads,
        vfi: {
            entries,
            async read(entry: VfiEntry): Promise<Uint8Array> {
                reads.push(entry.path);
                return files[entry.path]!;
            },
        } as unknown as Vfi,
    };
}

function makeCache(key = "disc"): { cache: OpfsCache; files: Map<string, Uint8Array> } {
    const files = new Map<string, Uint8Array>();
    return {
        files,
        cache: {
            key,
            async read(name: string) { return files.get(name) ?? null; },
            async write(name: string, data: Uint8Array) { files.set(name, data.slice()); },
        } as unknown as OpfsCache,
    };
}

function collection(id: string): ExtrasCollection {
    return EXTRAS_COLLECTIONS.find(candidate => candidate.id === id)!;
}

const files = {
    "debug/us/stage/a/area.eft": makeEft([["smoke", makeTim2(1)], ["spark", makeTim2(2)]]),
    "debug/us/stage/b/area.eft": makeEft([["smoke", makeTim2(1)], ["spark", makeTim2(3)]]),
};

test("extras: identical files are listed once with every source", async () => {
    const store = new ExtrasStore(null, makeVfi(files).vfi, "disc");
    const catalog = await store.open(collection("effect-textures"));
    assert.deepEqual(catalog!.items.map(item => [item.name, item.sources.length]),
                     [["smoke", 2], ["spark", 1], ["spark", 1]]);
    assert.deepEqual(store.read(catalog!.items[2]!), makeTim2(3));
    assert.equal(catalog!.items[0]!.width, 1);
});

test("extras: a cached collection opens without the ISO", async () => {
    const { cache } = makeCache();
    await new ExtrasStore(cache, makeVfi(files).vfi, "disc").open(collection("effect-textures"));
    const resumed = new ExtrasStore(cache, null, "disc");
    assert.equal(await resumed.count(collection("effect-textures")), 3);
    assert.equal(await resumed.count(collection("shop-gallery")), null);
    const catalog = await resumed.open(collection("effect-textures"));
    assert.deepEqual(resumed.read(catalog!.items[0]!), makeTim2(1));
    assert.equal(await resumed.open(collection("shop-gallery")), null);
});

test("extras: a damaged cache is rebuilt from the ISO and refused without it", async () => {
    const { cache, files: cached } = makeCache();
    const { vfi, reads } = makeVfi(files);
    await new ExtrasStore(cache, vfi, "disc").open(collection("effect-textures"));
    cached.get("extras/effect-textures.bin")![0]! ^= 0xff;
    assert.equal(await new ExtrasStore(cache, null, "disc").open(collection("effect-textures")), null);
    const before = reads.length;
    const store = new ExtrasStore(cache, vfi, "disc");
    const catalog = await store.open(collection("effect-textures"));
    assert.equal(reads.length, before + 2);
    assert.deepEqual(store.read(catalog!.items[0]!), makeTim2(1));
});

test("extras: overlapping opens leave the last collection readable", async () => {
    const store = new ExtrasStore(null, makeVfi(files).vfi, "disc");
    const [first, , last] = await Promise.all([
        store.open(collection("effect-textures")),
        store.open(collection("theater")),
        store.open(collection("effect-textures")),
    ]);
    assert.notEqual(first, last);
    assert.deepEqual(store.read(last!.items[0]!), makeTim2(1));
    assert.throws(() => store.read(first!.items[0]!), /not in the open collection/);
});

test("extras: export names are unique and path-safe", () => {
    const items = ["a", "A", "../b c", "a"].map(name => ({ name }) as ExtrasItem);
    assert.deepEqual(extrasFileNames(items, "png"),
                     ["a.png", "A_2.png", ".._b_c.png", "a_3.png"]);
});

test("extras: details come from the source header", async () => {
    const store = new ExtrasStore(null, makeVfi(files).vfi, "disc");
    const item = (await store.open(collection("effect-textures")))!.items[0]!;
    /* The fixture is a direct-color picture, so no palette row is shown. */
    assert.deepEqual(extrasDetails(item, store.read(item)), [
        ["Format", "TIM2"], ["Pictures", "1"], ["Dimensions", "1 × 1"],
        ["Pixel format", "RGBA32"], ["Mipmap levels", "1"], ["Source bytes", "68 (0x44)"],
    ]);
});

/** A 1x1 picture with a one-color palette, or that palette alone. */
function makeIndexed(magic: "TIM2" | "CLT2", red: number): Uint8Array {
    const pixels = magic === "TIM2" ? 4 : 0;
    const out = new Uint8Array(0x44 + pixels);
    const view = new DataView(out.buffer);
    out.set(encoder.encode(magic));
    out[4] = 4;
    view.setUint16(6, 1, true);
    view.setUint32(0x10, 0x34 + pixels, true);
    view.setUint32(0x14, 4, true);
    view.setUint32(0x18, pixels, true);
    view.setUint16(0x1c, 0x30, true);
    view.setUint16(0x1e, 1, true);
    out.set([1, 3, 5], 0x21);
    view.setUint16(0x24, 1, true);
    view.setUint16(0x26, 1, true);
    out.set([red, 0, 0, 0x80], 0x40 + pixels);
    return out;
}

function makePck(members: readonly [string, string, Uint8Array][]): Uint8Array {
    const strings = members.map(([name, attrs]) => encoder.encode(`${name}\0${attrs}\0`));
    const table = 12 + strings.reduce((sum, text) => sum + text.length, 0);
    const out = new Uint8Array(members.reduce((sum, member) => sum + member[2].length,
                                              table + members.length * 16));
    const view = new DataView(out.buffer);
    out.set(encoder.encode("PCK\0"));
    view.setUint32(4, table, true);
    view.setUint32(8, members.length, true);
    let text = 12;
    let data = table + members.length * 16;
    for (const [index, [name, , bytes]] of members.entries()) {
        [text, text + name.length + 1, data, bytes.length].forEach((value, field) =>
            view.setUint32(table + index * 16 + field * 4, value, true));
        out.set(strings[index]!, text);
        out.set(bytes, data);
        text += strings[index]!.length;
        data += bytes.length;
    }
    return out;
}

test("extras: palettes keep the texture they recolor, and resume from the cache", async () => {
    const base = makeIndexed("TIM2", 1);
    const palette = makeIndexed("CLT2", 200);
    const pck = makePck([["face", "tm2", base], ["face_red", "cl2 pictname=face", palette],
                         ["hat_red", "cl2 pictname=hat", palette]]);
    const { cache } = makeCache();
    const { vfi } = makeVfi({ "debug/us/a.pck": pck, "debug/us/b.pck": pck });
    await new ExtrasStore(cache, vfi, "disc").open(collection("alternate-colors"));
    const store = new ExtrasStore(cache, null, "disc");
    const items = (await store.open(collection("alternate-colors")))!.items;
    assert.deepEqual(items.map(item => [item.name, item.sources.length, item.width]),
                     [["face_red", 2, 1]]);
    assert.deepEqual(store.read(items[0]!), palette);
    assert.deepEqual(store.readBase(items[0]!), base);
    assert.deepEqual(extrasDetails(items[0]!, palette, base), [
        ["Format", "CLT2"], ["Recolors", "face"], ["Dimensions", "1 × 1"],
        ["Pixel format", "IDTEX8"], ["Palette", "1 colors, RGBA32"],
        ["Source bytes", "68 (0x44)"],
    ]);
});

test("extras: every page of a font shares one stored copy", async () => {
    const page = deflateRawSync(Uint8Array.of(0xfe));
    const font = new Uint8Array(0x90 + 4 + page.length);
    const view = new DataView(font.buffer);
    font.set(encoder.encode("round"));
    font.set(encoder.encode("jis"), 0x20);
    [8, 1, 2].forEach((value, field) => view.setUint32(0x40 + field * 4, value, true));
    for (const entry of [0x80, 0x88]) view.setUint32(entry + 4, 4 + page.length, true);
    view.setUint32(0x90, 1, true);
    font.set(page, 0x94);
    const store = new ExtrasStore(null, makeVfi({ "debug/us/round.apefnt": font }).vfi, "disc");
    const catalog = (await store.open(collection("fonts")))!;
    assert.deepEqual(catalog.items.map(item => [item.name, item.page, item.offset]),
                     [["round_00", 0, 0], ["round_01", 1, 0]]);
    assert.equal(catalog.payload!.bytes, font.length);
    assert.deepEqual(extrasDetails(catalog.items[1]!, font)[3], ["Page", "2 of 2"]);
});

test("extras: languages are offered only when a localized collection has several", async () => {
    const catalog = (await new ExtrasStore(null, makeVfi(files).vfi, "disc")
        .open(collection("effect-textures")))!;
    const from = (...paths: string[]) => ({
        ...catalog, items: paths.map(path => ({ ...catalog.items[0]!, sources: [path] })),
    });
    const pal = from("debug/de/a.bin", "debug/it/a.bin", "debug/uk/a.bin");
    assert.deepEqual(catalogLocales(collection("shop-gallery"), pal), ["uk", "de", "it"]);
    assert.deepEqual(catalogLocales(collection("shop-gallery"), from("debug/us/a.bin")), []);
    assert.deepEqual(catalogLocales(collection("effect-textures"), pal), []);
    assert.equal(catalogCount(collection("shop-gallery"), pal), 1);
    assert.equal(catalogCount(collection("effect-textures"), pal), 3);
});
