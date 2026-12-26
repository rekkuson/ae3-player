/* Japanese game text marks a reading as {kanji|kana}, in ASCII or full-width characters. */
const READING = /[{｛]([^{}｛｝|｜]+)[|｜]([^{}｛｝|｜]+)[}｝]/g;

export interface RubyPart {
    text: string;
    reading: string | null;
}

export function rubyParts(source: string): RubyPart[] {
    const parts: RubyPart[] = [];
    let end = 0;
    for (const match of source.matchAll(READING)) {
        if (match.index > end)
            parts.push({ text: source.slice(end, match.index), reading: null });
        parts.push({ text: match[1]!, reading: match[2]! });
        end = match.index + match[0].length;
    }
    if (end < source.length) parts.push({ text: source.slice(end), reading: null });
    return parts;
}

/** The text without its readings. */
export function plainText(source: string): string {
    return source.replace(READING, "$1");
}

/** Text nodes, with each reading shown above its word. */
export function rubyNodes(source: string): Node[] {
    return rubyParts(source).map(({ text, reading }) => {
        if (reading === null) return document.createTextNode(text);
        const ruby = document.createElement("ruby");
        const annotation = document.createElement("rt");
        annotation.textContent = reading;
        ruby.append(text, annotation);
        return ruby;
    });
}
