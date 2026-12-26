/* Models in the monkey book and the real-time cutscenes.
 *
 * These containers are not PCKs. Each monkey is one packfile slot holding several
 * models that the game shows together (body, head, clothes, props), so a slot is
 * listed as one model with `parts`. A cutscene's models are separate objects. */

import {
    inspectI3dModel,
    readNestedAssets,
    type ModelAsset,
    type NestedAsset,
    type PckMember,
    type Vfi,
    type VfiEntry,
} from "./vendor/extract/index.ts";

export interface ModelEntry extends ModelAsset {
    /** Members shown together as one model; the first is `memberIndex`. */
    parts?: number[];
}

export interface ModelPackage {
    data: Uint8Array;
    members: PckMember[];
}

/* mpack_lite.dat repeats models, textures and animations from mpack_book.dat. */
const MONKEY_BOOK = /(?:^|\/)monkeybook\/mpack_book\.dat$/i;
const CUTSCENE = /(?:^|\/)demo\/[^/]+\.rdi$/i;
const GROUP_KEY = /^([0-9a-f]{8})-g([0-9]+)$/;
const PACKAGE_MAGIC = 0x47334541;       /* "AE3G" */

/** Container part of an asset id: a VFI entry, or a group inside one. */
export function modelContainerKey(id: string): string {
    return id.slice(0, id.lastIndexOf("-"));
}

export function isModelGroupKey(key: string): boolean {
    return GROUP_KEY.test(key);
}

function packageFrom(assets: readonly NestedAsset[]): ModelPackage {
    const data = new Uint8Array(assets.reduce((sum, asset) => sum + asset.bytes.length, 0));
    let offset = 0;
    const members = assets.map((asset, index): PckMember => {
        data.set(asset.bytes, offset);
        const member = {
            index, name: asset.name, attrs: asset.type, offset, size: asset.bytes.length,
        };
        offset += asset.bytes.length;
        return member;
    });
    return { data, members };
}

function boneNames(asset: NestedAsset, path: string): string[] {
    try {
        return inspectI3dModel(asset.bytes, `${path}:${asset.name}`).boneNames;
    } catch (error) {
        /* Stay listed: selecting the model reports the decode error. */
        console.warn(`${path}: ${asset.name} cannot be decoded`, error);
        return [];
    }
}

function groupEntries(entry: VfiEntry, group: number, assets: readonly NestedAsset[],
                      assembled: boolean): ModelEntry[] {
    const key = `${entry.entryOff.toString(16).padStart(8, "0")}-g${group}`;
    const sourcePath = assembled ? `${entry.path} [${group}]` : entry.path;
    const catalog = (index: number, kind: "model" | "animation"): ModelEntry => {
        const asset = assets[index]!;
        return {
            id: `${key}-${index}`, kind, sourcePath,
            memberIndex: index, memberName: asset.name,
            fileName: `${asset.name}.${asset.type}`, attrs: asset.type,
            byteLength: asset.bytes.length,
        };
    };
    const indexes = (type: string): number[] =>
        assets.flatMap((asset, index) => asset.type === type ? [index] : []);
    const models = indexes("i3d");
    const out = indexes("i3m").map(index => catalog(index, "animation"));
    if (!assembled) {
        for (const index of models)
            out.push({
                ...catalog(index, "model"), boneNames: boneNames(assets[index]!, sourcePath),
            });
    } else if (models.length > 0) {
        /* Every part is named after its monkey, as in sb300_ape_nrm_head_b. */
        const name = /^[^_]+/.exec(assets[models[0]!]!.name)?.[0] ?? `slot_${group}`;
        out.push({
            ...catalog(models[0]!, "model"),
            fileName: `${name}.i3d`,
            byteLength: models.reduce((sum, index) => sum + assets[index]!.bytes.length, 0),
            boneNames: [...new Set(models.flatMap(index =>
                boneNames(assets[index]!, sourcePath)))],
            parts: models,
        });
    }
    return out;
}

async function scanContainer(vfi: Vfi, entry: VfiEntry): Promise<ModelEntry[]> {
    const out: ModelEntry[] = [];
    let slot = 0;
    let assets: NestedAsset[] = [];
    for await (const asset of readNestedAssets(vfi, entry)) {
        if (asset.slot !== null && asset.slot !== slot) {
            out.push(...groupEntries(entry, slot, assets, true));
            slot = asset.slot;
            assets = [];
        }
        assets.push(asset);
    }
    out.push(...groupEntries(entry, slot, assets, MONKEY_BOOK.test(entry.path)));
    return out;
}

export async function scanModelGroups(
    vfi: Vfi, progress: (done: number, total: number, path: string) => void = () => {},
): Promise<ModelEntry[]> {
    const entries = vfi.entries.filter(entry =>
        MONKEY_BOOK.test(entry.path) || CUTSCENE.test(entry.path));
    const out: ModelEntry[] = [];
    for (const [index, entry] of entries.entries()) {
        progress(index, entries.length, entry.path);
        try {
            out.push(...await scanContainer(vfi, entry));
        } catch (error) {
            /* A failed read of the ISO ends the scan; an unknown layout does not. */
            if (error instanceof DOMException) throw error;
            console.warn(`${entry.path} was left out of the 3D catalog`, error);
        }
    }
    progress(entries.length, entries.length, "done");
    return out;
}

export async function readModelGroup(vfi: Vfi, key: string): Promise<ModelPackage> {
    const match = GROUP_KEY.exec(key);
    const entry = match && vfi.entries.find(candidate =>
        candidate.entryOff === Number.parseInt(match[1]!, 16));
    if (!entry) throw new Error("the model container is missing from the attached disc");
    const assets: NestedAsset[] = [];
    for await (const asset of readNestedAssets(vfi, entry, [Number(match![2])]))
        assets.push(asset);
    return packageFrom(assets);
}

/** Cache form of a group: magic, JSON length, member table, member data. */
export function packModelGroup(group: ModelPackage): Uint8Array {
    const table = new TextEncoder().encode(JSON.stringify(group.members));
    const out = new Uint8Array(8 + table.length + group.data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, PACKAGE_MAGIC, true);
    view.setUint32(4, table.length, true);
    out.set(table, 8);
    out.set(group.data, 8 + table.length);
    return out;
}

/** Null when the cached bytes are damaged or incomplete. */
export function unpackModelGroup(raw: Uint8Array): ModelPackage | null {
    if (raw.length < 8) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const dataStart = 8 + view.getUint32(4, true);
    if (view.getUint32(0, true) !== PACKAGE_MAGIC || dataStart > raw.length) return null;
    let members: PckMember[];
    try {
        members = JSON.parse(new TextDecoder().decode(raw.subarray(8, dataStart)));
    } catch {
        return null;
    }
    const data = raw.subarray(dataStart);
    let offset = 0;
    for (const member of members) {
        if (member.offset !== offset) return null;
        offset += member.size;
    }
    return offset === data.length ? { data, members } : null;
}
