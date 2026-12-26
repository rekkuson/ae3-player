/* Pictures and audio from containers that the other libraries do not scan.
 *
 * Each collection is read from the disc the first time it is opened. Picture
 * collections are cached as one payload file plus an index. Cutscene audio is
 * larger, so only the index is cached up front and each WAV when it is played. */

import {
    BlobSource,
    decodeTim2,
    demuxCutscene,
    inspectIpc,
    inspectTim2,
    locateCutscenes,
    locateShopGalleries,
    openDisc,
    OpfsCache,
    parseFmvHeader,
    parseFmvSubtitles,
    readNestedAssets,
    readShopGallery,
    type FmvHeader,
    type SubtitleCue,
    type Vfi,
    type VfiEntry,
} from "./vendor/extract/index.ts";
import {
    contentFingerprintMatches, fingerprintBytes, isContentFingerprint,
    type ContentFingerprint,
} from "./content-identity.ts";
import { IMAGE_TYPE_LABELS } from "./images.ts";
import { assertAttachedDiscIdentity, assertCacheSourceIdentity } from "./disc-identity.ts";

export type ExtrasType = "tm2" | "ipc" | "audio";

export interface ExtrasItem {
    /** Source name. Not unique within a collection. */
    name: string;
    type: ExtrasType;
    title: string | null;
    caption: string | null;
    /** Pixel size; zero for audio. */
    width: number;
    height: number;
    /** Range in the collection payload; for audio, the source stream's size. */
    offset: number;
    size: number;
    /** Every place on the disc that holds this exact file. */
    sources: string[];
    cues: SubtitleCue[];
    /** Source stream header; null for pictures. */
    stream: FmvHeader | null;
}

export interface ExtrasCatalog {
    v: 2;
    sourceKey: string;
    collection: string;
    /** Null when the items are not stored in a payload file. */
    payload: ContentFingerprint | null;
    items: ExtrasItem[];
}

const STREAM_HEADER_SIZE = 0x800;

export type ExtrasProgress = (done: number, total: number) => void;

interface FoundItem extends Omit<ExtrasItem, "width" | "height" | "offset" | "size" | "sources" | "stream"> {
    source: string;
    bytes: Uint8Array;
}

export interface ExtrasCollection {
    id: string;
    label: string;
    description: string;
    locate(vfi: Vfi): VfiEntry[];
    /** Absent for audio, which is read one stream at a time. */
    read?(vfi: Vfi, entry: VfiEntry): AsyncIterable<FoundItem>;
}

function matching(pattern: RegExp): (vfi: Vfi) => VfiEntry[] {
    return vfi => vfi.entries.filter(entry => pattern.test(`/${entry.path}`));
}

async function* nestedPictures(vfi: Vfi, entry: VfiEntry,
                               type?: "tm2" | "ipc"): AsyncGenerator<FoundItem> {
    for await (const asset of readNestedAssets(vfi, entry)) {
        if (asset.type !== "tm2" && asset.type !== "ipc") continue;
        if (type && asset.type !== type) continue;
        yield {
            name: asset.name,
            type: asset.type,
            title: null,
            caption: null,
            source: asset.slot === null ? entry.path : `${entry.path} [${asset.slot}]`,
            bytes: asset.bytes,
            cues: [],
        };
    }
}

async function* galleryPictures(vfi: Vfi, entry: VfiEntry): AsyncGenerator<FoundItem> {
    for (const picture of await readShopGallery(vfi, entry))
        yield {
            name: picture.name,
            type: "tm2",
            title: picture.title,
            caption: picture.caption,
            source: `${entry.path} [${picture.slot}]`,
            bytes: picture.bytes,
            cues: [],
        };
}

export const EXTRAS_COLLECTIONS: readonly ExtrasCollection[] = [
    {
        id: "shop-gallery", label: "Shop gallery",
        description: "Pictures sold in the shop, with their titles and captions",
        locate: locateShopGalleries, read: galleryPictures,
    }, {
        id: "monkey-stages", label: "Monkey stage pictures",
        description: "Stage title pictures from the monkey book",
        locate: matching(/\/monkeybook\/viewer\/stage_tm2\.bin$/i), read: nestedPictures,
    }, {
        id: "monkey-backgrounds", label: "Monkey book backgrounds",
        description: "The still behind each monkey in the monkey book",
        locate: matching(/\/monkeybook\/mpack_book\.dat$/i),
        read: (vfi, entry) => nestedPictures(vfi, entry, "ipc"),
    }, {
        id: "monkey-textures", label: "Monkey book textures",
        description: "Textures of the monkey book models",
        locate: matching(/\/monkeybook\/mpack_book\.dat$/i),
        read: (vfi, entry) => nestedPictures(vfi, entry, "tm2"),
    }, {
        id: "theater", label: "Theater screens and floors",
        description: "Studio pictures for the movie editor",
        locate: matching(/\/cinema\/static\/str\/studio_sel\.bin$/i), read: nestedPictures,
    }, {
        id: "cutscene-textures", label: "Cutscene textures",
        description: "Textures stored with the real-time cutscenes",
        locate: matching(/\/demo\/[^/]+\.rdi$/i), read: nestedPictures,
    }, {
        id: "effect-textures", label: "Effect textures",
        description: "Particle and effect textures",
        locate: matching(/\.eft(?:\.sz)?$/i), read: nestedPictures,
    }, {
        id: "cutscene-audio", label: "Cutscene audio",
        description: "Voice and music from the real-time cutscenes, with captions",
        locate: vfi => locateCutscenes(vfi).map(scene => scene.stream),
    },
];

function hasIntegers(value: Record<string, unknown>, fields: readonly string[]): boolean {
    return fields.every(field =>
        Number.isSafeInteger(value[field]) && (value[field] as number) >= 0);
}

function isCue(value: unknown): value is SubtitleCue {
    if (value === null || typeof value !== "object") return false;
    const cue = value as Partial<SubtitleCue>;
    return typeof cue.start === "number" && typeof cue.end === "number"
        && typeof cue.text === "string";
}

const STREAM_FIELDS = [
    "fields", "groups", "sampleRate", "channels", "interleave", "audioBlock",
    "preload", "audioBytes",
] as const;

function isStream(value: unknown): value is FmvHeader {
    if (value === null || typeof value !== "object") return false;
    const header = value as Record<string, unknown>;
    return hasIntegers(header, STREAM_FIELDS) && typeof header.fieldRate === "number";
}

function isItem(value: unknown, payloadBytes: number | null): value is ExtrasItem {
    if (value === null || typeof value !== "object") return false;
    const item = value as Partial<ExtrasItem>;
    return typeof item.name === "string"
        && (payloadBytes === null ? item.type === "audio"
            : item.type === "tm2" || item.type === "ipc")
        && (item.title === null || typeof item.title === "string")
        && (item.caption === null || typeof item.caption === "string")
        && hasIntegers(item as Record<string, unknown>, ["width", "height", "offset", "size"])
        && (payloadBytes === null || item.offset! + item.size! <= payloadBytes)
        && Array.isArray(item.sources) && item.sources.length > 0
        && item.sources.every(source => typeof source === "string")
        && Array.isArray(item.cues) && item.cues.every(isCue)
        && (payloadBytes === null ? isStream(item.stream) : item.stream === null);
}

function isCatalog(value: unknown, sourceKey: string,
                   collection: ExtrasCollection): value is ExtrasCatalog {
    if (value === null || typeof value !== "object") return false;
    const catalog = value as Partial<ExtrasCatalog>;
    if (catalog.v !== 2 || catalog.sourceKey !== sourceKey
            || catalog.collection !== collection.id || !Array.isArray(catalog.items))
        return false;
    if (collection.read ? !isContentFingerprint(catalog.payload) : catalog.payload !== null)
        return false;
    const payloadBytes = catalog.payload?.bytes ?? null;
    return catalog.items.every(item => isItem(item, payloadBytes));
}

function pictureSize(item: FoundItem): { width: number; height: number } {
    return item.type === "ipc" ? inspectIpc(item.bytes, item.name)
        : inspectTim2(item.bytes, item.name)[0]!;
}

/** Read a picture collection, keeping one copy of each identical file. */
async function readPictures(vfi: Vfi, collection: ExtrasCollection, progress: ExtrasProgress):
        Promise<{ items: ExtrasItem[]; payload: Uint8Array }> {
    const entries = collection.locate(vfi);
    const items = new Map<string, ExtrasItem>();
    const chunks: Uint8Array[] = [];
    let offset = 0;
    for (const [index, entry] of entries.entries()) {
        progress(index, entries.length);
        for await (const found of collection.read!(vfi, entry)) {
            const { source, bytes, ...info } = found;
            const { sha256 } = await fingerprintBytes(bytes);
            const key = JSON.stringify([info.name, info.title, info.caption, sha256]);
            const known = items.get(key);
            if (known) {
                known.sources.push(source);
                continue;
            }
            const { width, height } = pictureSize(found);
            items.set(key, {
                ...info, width, height, offset, size: bytes.length, sources: [source],
                stream: null,
            });
            chunks.push(bytes.slice());
            offset += bytes.length;
        }
    }
    const payload = new Uint8Array(offset);
    let write = 0;
    for (const chunk of chunks) {
        payload.set(chunk, write);
        write += chunk.length;
    }
    progress(entries.length, entries.length);
    return { items: [...items.values()], payload };
}

async function readCutscenes(vfi: Vfi): Promise<ExtrasItem[]> {
    const items: ExtrasItem[] = [];
    for (const { name, stream, subtitleBin, subtitleSbt } of locateCutscenes(vfi))
        items.push({
            name, type: "audio", title: null, caption: null, width: 0, height: 0,
            offset: 0, size: stream.size, sources: [stream.path],
            cues: subtitleBin && subtitleSbt
                ? parseFmvSubtitles(await vfi.read(subtitleBin),
                                    await vfi.read(subtitleSbt), name)
                : [],
            stream: parseFmvHeader(
                await vfi.src.read(vfi.byteOffset(stream), STREAM_HEADER_SIZE), name),
        });
    return items;
}

export class ExtrasStore {
    private cache: OpfsCache | null;
    private vfi: Vfi | null;
    private readonly cacheKey: string;
    private opening: Promise<unknown> = Promise.resolve();
    private current: { catalog: ExtrasCatalog; payload: Uint8Array | null } | null = null;

    constructor(cache: OpfsCache | null, vfi: Vfi | null, cacheKey: string) {
        assertCacheSourceIdentity(cache, cacheKey);
        this.cache = cache;
        this.vfi = vfi;
        this.cacheKey = cacheKey;
    }

    hasIso(): boolean { return this.vfi !== null; }

    async attachIso(file: File): Promise<void> {
        const disc = await openDisc(new BlobSource(file));
        assertAttachedDiscIdentity(this.cacheKey, disc.cacheKey);
        this.vfi = disc.vfi;
    }

    private cacheFailed(error: unknown): void {
        console.warn("OPFS extras cache failed; using the attached ISO", error);
        this.cache = null;
    }

    private async cached(collection: ExtrasCollection): Promise<boolean> {
        if (!this.cache) return false;
        try {
            const raw = await this.cache.read(`extras/${collection.id}.json`);
            if (!raw) return false;
            const catalog: unknown = JSON.parse(new TextDecoder().decode(raw));
            if (!isCatalog(catalog, this.cacheKey, collection)) return false;
            let payload: Uint8Array | null = null;
            if (catalog.payload) {
                payload = await this.cache.read(`extras/${collection.id}.bin`);
                if (!payload || !contentFingerprintMatches(
                    catalog.payload, await fingerprintBytes(payload))) return false;
            }
            this.current = { catalog, payload };
            return true;
        } catch (error) {
            /* A damaged index is rebuilt below; without the ISO the caller asks for it. */
            console.warn(`Cached ${collection.id} is unreadable`, error);
            return false;
        }
    }

    /** Null means the collection is not cached and no ISO is attached.
     *  Calls run in order, so the last collection requested stays open. */
    open(collection: ExtrasCollection,
         progress?: ExtrasProgress): Promise<ExtrasCatalog | null> {
        const opened = this.opening.then(() => this.load(collection, progress));
        this.opening = opened.catch(() => {});
        return opened;
    }

    private async load(collection: ExtrasCollection,
                       progress: ExtrasProgress = () => {}): Promise<ExtrasCatalog | null> {
        if (this.current?.catalog.collection === collection.id) return this.current.catalog;
        if (await this.cached(collection)) return this.current!.catalog;
        if (!this.vfi) return null;

        const { items, payload } = collection.read
            ? await readPictures(this.vfi, collection, progress)
            : { items: await readCutscenes(this.vfi), payload: null };
        const catalog: ExtrasCatalog = {
            v: 2,
            sourceKey: this.cacheKey,
            collection: collection.id,
            payload: payload && await fingerprintBytes(payload),
            items,
        };
        if (this.cache) {
            try {
                if (payload) await this.cache.write(`extras/${collection.id}.bin`, payload);
                await this.cache.write(`extras/${collection.id}.json`,
                                       new TextEncoder().encode(JSON.stringify(catalog)));
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        this.current = { catalog, payload };
        return catalog;
    }

    /** Original bytes of a picture in the open collection. */
    read(item: ExtrasItem): Uint8Array {
        const payload = this.current?.payload;
        if (!payload || !this.current!.catalog.items.includes(item))
            throw new Error("the picture is not in the open collection");
        return payload.subarray(item.offset, item.offset + item.size);
    }

    decodeTim2(item: ExtrasItem): ImageData {
        const image = decodeTim2(this.read(item), 0, item.name);
        return new ImageData(new Uint8ClampedArray(image.rgba), image.width, image.height);
    }

    /** Decoded cutscene audio; null when it needs the ISO. */
    async readWav(item: ExtrasItem): Promise<Uint8Array | null> {
        const name = `extras/cutscene-audio/${item.sources[0]}.wav`;
        if (this.cache) {
            try {
                const cached = await this.cache.read(name);
                if (cached?.length) return cached;
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        const entry = this.vfi?.entries.find(candidate => candidate.path === item.sources[0]);
        if (!this.vfi || !entry) return null;
        const { wav } = demuxCutscene(await this.vfi.read(entry), item.name);
        if (this.cache) {
            try {
                await this.cache.write(name, wav);
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        return wav;
    }
}

function hex(value: number, width: number): string {
    return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function byteCount(value: number): string {
    return `${value.toLocaleString("en-US")} (${hex(value, 0)})`;
}

function typeLabel(type: number): string {
    return IMAGE_TYPE_LABELS[type] ?? `type ${type}`;
}

/** Values stored in the item's own header. `bytes` is the picture's original file. */
export function extrasDetails(item: ExtrasItem, bytes: Uint8Array | null): [string, string][] {
    if (item.stream) {
        const header = item.stream;
        return [
            ["Codec", "PS-ADPCM"],
            ["Channels", String(header.channels)],
            ["Sample rate", `${header.sampleRate} Hz`],
            ["Interleave", byteCount(header.interleave)],
            ["Audio block", byteCount(header.audioBlock)],
            ["Preload", byteCount(header.preload)],
            ["Compressed audio", byteCount(header.audioBytes)],
            ["Fields", `${header.fields} at ${header.fieldRate} Hz`],
            ["Groups", String(header.groups)],
            ["Captions", String(item.cues.length)],
            [".str size", byteCount(item.size)],
        ];
    }
    if (!bytes) return [];
    if (item.type === "ipc") {
        const ipc = inspectIpc(bytes, item.name);
        return [
            ["Format", "IPC"],
            ["Dimensions", `${ipc.width} × ${ipc.height}`],
            ["Version", hex(ipc.version, 4)],
            ["Format code", hex(ipc.format, 4)],
            ["IPU control", hex(ipc.control, 4)],
            ["Decode command", hex(ipc.decodeCommand, 2)],
            ["DMA qwords", String(ipc.qwordCount)],
            ["Frame data", byteCount(ipc.frameDataSize)],
            ["Qword padding", byteCount(ipc.paddingSize)],
            ["Source bytes", byteCount(item.size)],
        ];
    }
    const pictures = inspectTim2(bytes, item.name);
    const picture = pictures[0]!;
    return [
        ["Format", "TIM2"],
        ["Pictures", String(pictures.length)],
        ["Dimensions", `${picture.width} × ${picture.height}`],
        ["Pixel format", typeLabel(picture.imageType)],
        ...(picture.colorCount > 0 ? [
            ["Palette", `${picture.colorCount} colors, ${typeLabel(picture.clutType & 0x3f)}`],
        ] as [string, string][] : []),
        ["Mipmap levels", String(picture.mipmapCount)],
        ["Source bytes", byteCount(item.size)],
    ];
}

/** Unique, path-safe export names in item order. */
export function extrasFileNames(items: readonly ExtrasItem[], extension: string): string[] {
    const used = new Set<string>();
    return items.map(item => {
        const stem = item.name.replace(/[^\w.-]+/g, "_") || "item";
        let name = `${stem}.${extension}`;
        for (let copy = 2; used.has(name.toLowerCase()); copy++)
            name = `${stem}_${copy}.${extension}`;
        used.add(name.toLowerCase());
        return name;
    });
}
