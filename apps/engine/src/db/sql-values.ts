const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

export function serializeValue(value: unknown): unknown {
    if (typeof value === 'bigint') return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString()
    if (value instanceof Uint8Array) return `<blob ${value.length} bytes>`
    if (value instanceof ArrayBuffer) return `<blob ${value.byteLength} bytes>`
    return value
}

export function serializeRow(columns: string[], row: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const col of columns) out[col] = serializeValue(row[col])
    return out
}

export function lowerAscii(name: string): string {
    return name.replace(/[A-Z]/g, letter => letter.toLowerCase())
}

export function quoteIdent(name: string): string {
    return `"${name.replace(/"/g, '""')}"`
}
