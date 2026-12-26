import assert from "node:assert/strict";
import { test } from "node:test";

import {
    EXTRAS_COLLECTIONS, extrasDetails, extrasFileNames, ExtrasStore,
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
