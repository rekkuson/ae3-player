import assert from "node:assert/strict";
import { test } from "node:test";

import {
    modelContainerKey, packModelGroup, readModelGroup, scanModelGroups, unpackModelGroup,
} from "../src/model-groups.ts";
import { ModelStore } from "../src/models.ts";
import type { OpfsCache, Vfi } from "../src/vendor/extract/index.ts";

const encoder = new TextEncoder();

/** Uncompressed monkeybook with 16-byte aligned members. */
function makeBook(slots: readonly (readonly [string, string, string])[][]): Uint8Array {
    const size = 0x200;
    const out = new Uint8Array(0x40 + slots.length * size);
    const view = new DataView(out.buffer);
    out.set(encoder.encode("monkeybook"));
    view.setUint32(0x10, slots.length, true);
    view.setUint32(0x14, size, true);
    slots.forEach((members, slot) => {
        let offset = 0x40 + slot * size;
        for (const [kind, name, data] of members) {
            out.set(encoder.encode(kind), offset);
            view.setUint32(offset + 4, data.length, true);
            out.set(encoder.encode(name), offset + 0x10);
            out.set(encoder.encode(data), offset + 0x30);
            offset += (0x30 + data.length + 15) & ~15;
        }
        out.set(encoder.encode("end\0"), offset);
    });
    return out;
}

const PATH = "debug/us/etc/monkeybook/mpack_book.dat";

function makeVfi(data: Uint8Array): Vfi {
    const entry = { path: PATH, name: "mpack_book.dat", size: data.length, entryOff: 0x20, sector: 0 };
    return {
        entries: [entry],
        src: {
            size: data.length,
            async read(offset: number, length: number) { return data.slice(offset, offset + length); },
        },
        byteOffset: () => 0,
        async read() { return data; },
    } as unknown as Vfi;
}

const BOOK = makeBook([
    [["pts", "sb000_body", "body"]],
    [["pts", "sb001_body", "body"], ["tm2", "skin", "pixels"], ["pts", "sb001_hat", "hat"],
     ["anm", "sb001_book", "keys"]],
]);

test("model groups: a monkey is one model made of every part in its slot", async t => {
    t.mock.method(console, "warn", () => {});     /* the fixture models are not real I3D */
    const entries = await scanModelGroups(makeVfi(BOOK));
    assert.deepEqual(entries.map(entry => [entry.id, entry.kind, entry.fileName, entry.parts]), [
        ["00000020-g0-0", "model", "sb000.i3d", [0]],
        ["00000020-g1-3", "animation", "sb001_book.i3m", undefined],
        ["00000020-g1-0", "model", "sb001.i3d", [0, 2]],
    ]);
    assert.equal(entries[2]!.sourcePath, `${PATH} [1]`);
    assert.equal(entries[2]!.byteLength, 7);
});

test("model groups: a group reads one slot and survives caching", async () => {
    const group = await readModelGroup(makeVfi(BOOK), "00000020-g1");
    assert.deepEqual(group.members.map(member => member.name),
                     ["sb001_body", "skin", "sb001_hat", "sb001_book"]);
    const raw = packModelGroup(group);
    const restored = unpackModelGroup(raw)!;
    assert.deepEqual(restored.members, group.members);
    assert.deepEqual([...restored.data], [...group.data]);
    assert.equal(unpackModelGroup(raw.subarray(0, raw.length - 1)), null);
    assert.equal(unpackModelGroup(encoder.encode("not a group")), null);
});

test("model groups: a cached catalog and group load without the ISO", async t => {
    t.mock.method(console, "warn", () => {});
    const files = new Map<string, Uint8Array>();
    const cache = {
        async read(name: string) { return files.get(name) ?? null; },
        async write(name: string, data: Uint8Array) { files.set(name, data.slice()); },
        async remove(name: string) { files.delete(name); },
    } as unknown as OpfsCache;
    const store = new ModelStore(cache, makeVfi(BOOK), "disc");
    const hat = (await store.extract()).assets.find(asset => asset.fileName === "sb001.i3d")!;
    await store.package(hat);
    const resumed = new ModelStore(cache, null, "disc");
    const catalog = await resumed.cached();
    assert.equal(catalog!.assets.length, 3);
    assert.equal(new TextDecoder().decode((await resumed.read(hat))!), "body");
});

test("model groups: container keys keep whole-file and grouped ids apart", () => {
    assert.equal(modelContainerKey("00000020-direct"), "00000020");
    assert.equal(modelContainerKey("00000020-g12-3"), "00000020-g12");
});

test("model groups: an unknown layout is skipped, but a failed ISO read is not", async t => {
    const warn = t.mock.method(console, "warn", () => {});
    assert.deepEqual(await scanModelGroups(makeVfi(BOOK.subarray(0, BOOK.length - 1))), []);
    assert.equal(warn.mock.callCount(), 1);
    const vfi = makeVfi(BOOK);
    vfi.src.read = async () => { throw new DOMException("gone", "NotReadableError"); };
    await assert.rejects(scanModelGroups(vfi), /gone/);
});
